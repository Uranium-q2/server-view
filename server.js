require('dotenv').config();

const express = require('express');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { execFile } = require('child_process');
const cookieParser = require('cookie-parser');
const si = require('systeminformation');

const auth = require('./lib/auth');

const IS_LINUX = process.platform === 'linux';

function run(cmd, args, timeout = 3000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

function readFileSafe(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// systeminformation drops nvidia-smi's utilization fields whenever the GPU
// is idle (0% load, the normal state for a server GPU): its graphics.js
// does `if (nvidia.utilizationGpu) controller.utilizationGpu = ...`, and 0
// is falsy, so the field is simply never set on the controller object. Read
// it directly from nvidia-smi ourselves instead of trusting that field.
async function readNvidiaUtilization() {
  const out = await run('nvidia-smi', ['--query-gpu=utilization.gpu,utilization.memory', '--format=csv,noheader,nounits'], 2000);
  if (!out) return null;
  const [gpu, mem] = out.trim().split(',').map((v) => parseFloat(v.trim()));
  if (Number.isNaN(gpu)) return null;
  return { utilizationGpu: gpu, utilizationMemory: Number.isNaN(mem) ? null : mem };
}

// ---------- Cached helpers ----------

// Hardware facts that never change while the server runs (CPU model,
// cache sizes, RAM slots, disk model...) - read once, not every poll.
let staticInfoPromise = null;
function getStaticInfo() {
  if (!staticInfoPromise) {
    staticInfoPromise = Promise.all([
      si.cpu(),
      si.osInfo(),
      si.memLayout().catch(() => []),
      si.diskLayout().catch(() => [])
    ]).then(([cpu, os, memLayout, diskLayout]) => ({ cpu, os, memLayout, diskLayout }));
  }
  return staticInfoPromise;
}

// Things that change rarely (IP addresses, graphics controllers): refresh
// at most every 30s.
function cachedFor(ms, fn) {
  let value = null;
  let at = 0;
  let pending = null;
  return () => {
    if (value && Date.now() - at < ms) return Promise.resolve(value);
    if (!pending) {
      pending = fn()
        .then((v) => { value = v; at = Date.now(); return v; })
        .finally(() => { pending = null; });
    }
    return value ? Promise.resolve(value) : pending;
  };
}

const getInterfaces = cachedFor(30000, () => si.networkInterfaces().catch(() => []));
// Temperature/load/VRAM must be live, so graphics is read every poll.
const getGraphics = () => si.graphics().catch(() => null);

// Reading every process is the most expensive call by far; share one
// result between all browser tabs/clients for ~1.5s.
const getProcesses = cachedFor(1500, () => si.processes().catch(() => null));

// ---------- Disk active time (Linux /proc/diskstats) ----------
// Field 13 (io_ticks) is milliseconds the device spent doing I/O - its
// delta over wall time is exactly Task Manager's "Active time".

const WHOLE_DISK_RE = /^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;
let lastDiskSample = null;

function baseDevice(fsName) {
  const m = /^\/dev\/(.+)$/.exec(fsName || '');
  if (!m) return null;
  const dev = m[1];
  if (/^nvme\d+n\d+p\d+$/.test(dev) || /^mmcblk\d+p\d+$/.test(dev)) return dev.replace(/p\d+$/, '');
  if (/^(sd|vd|xvd|hd)[a-z]+\d+$/.test(dev)) return dev.replace(/\d+$/, '');
  return dev;
}

function readDiskstats() {
  const raw = readFileSafe('/proc/diskstats');
  if (!raw) return null;
  const out = {};
  raw.split('\n').forEach((line) => {
    const f = line.trim().split(/\s+/);
    if (f.length < 14) return;
    out[f[2]] = {
      readSectors: Number(f[5]),
      writeSectors: Number(f[9]),
      ioTicks: Number(f[12]),
      readMs: Number(f[6]),
      writeMs: Number(f[10]),
      reads: Number(f[3]),
      writes: Number(f[7])
    };
  });
  return out;
}

function diskActivity(preferredDevice) {
  const stats = readDiskstats();
  if (!stats) return null;
  const now = Date.now();
  let device = preferredDevice && stats[preferredDevice] ? preferredDevice : null;
  if (!device) {
    // Running in Docker the root mount is "overlay" - fall back to the
    // whole disk that has done the most I/O since boot.
    device = Object.keys(stats)
      .filter((d) => WHOLE_DISK_RE.test(d))
      .sort((a, b) => stats[b].ioTicks - stats[a].ioTicks)[0];
  }
  if (!device) return null;
  const cur = { t: now, device, ...stats[device] };
  const prev = lastDiskSample && lastDiskSample.device === device ? lastDiskSample : null;
  lastDiskSample = cur;
  if (!prev || now - prev.t <= 0) return { device, activeTime: 0, readSec: 0, writeSec: 0, avgResponseMs: 0 };
  const dt = (now - prev.t) / 1000;
  const ops = (cur.reads - prev.reads) + (cur.writes - prev.writes);
  return {
    device,
    activeTime: Math.min(100, Math.max(0, ((cur.ioTicks - prev.ioTicks) / (now - prev.t)) * 100)),
    readSec: Math.max(0, ((cur.readSectors - prev.readSectors) * 512) / dt),
    writeSec: Math.max(0, ((cur.writeSectors - prev.writeSectors) * 512) / dt),
    avgResponseMs: ops > 0 ? ((cur.readMs - prev.readMs) + (cur.writeMs - prev.writeMs)) / ops : 0
  };
}

// Threads and handles, the Linux way: /proc/loadavg's 4th field is
// "running/total" scheduling entities (threads), /proc/sys/fs/file-nr's first
// field is allocated file handles.
function readThreadsAndHandles() {
  if (!IS_LINUX) return { threads: null, handles: null };
  const loadavg = readFileSafe('/proc/loadavg');
  const fileNr = readFileSafe('/proc/sys/fs/file-nr');
  const threads = loadavg ? Number((loadavg.split(/\s+/)[3] || '').split('/')[1]) || null : null;
  const handles = fileNr ? Number(fileNr.split(/\s+/)[0]) || null : null;
  return { threads, handles };
}

const VIRTUAL_IFACE_RE = /^(lo|docker|veth|br-|virbr|vmnet|vboxnet|tun|tap|wg|zt|tailscale|cni|flannel|cali|kube)/i;

const app = express();
const PORT = process.env.PORT || 8642;

app.use(express.json());
app.use(cookieParser());

// ---------- Auth (Discord OAuth2) ----------

app.get('/auth/config', (req, res) => {
  res.json({ configured: auth.isConfigured() });
});

app.get('/auth/discord', (req, res) => {
  if (!auth.isConfigured()) {
    return res.status(500).send('Server is missing Discord OAuth settings in .env (see .env.example).');
  }
  const returnTo = typeof req.query.returnTo === 'string' ? req.query.returnTo : '/';
  res.redirect(auth.buildAuthorizeUrl(returnTo));
});

app.get('/auth/discord/callback', async (req, res) => {
  const returnTo = typeof req.query.state === 'string' ? req.query.state : '/';

  if (req.query.error) {
    return res.redirect(`/login.html?error=${encodeURIComponent('Discord sign-in was cancelled or denied.')}`);
  }

  try {
    const user = await auth.exchangeCodeForUser(req.query.code);
    if (!auth.isAllowedUser(user.id)) {
      return res.redirect(`/login.html?error=${encodeURIComponent(`Access denied for ${user.username} (id ${user.id}).`)}`);
    }
    const cookieValue = auth.createSessionCookie(user);
    res.cookie(auth.COOKIE_NAME, cookieValue, {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });
    res.redirect(returnTo);
  } catch (err) {
    console.error('Discord auth failed:', err);
    res.redirect(`/login.html?error=${encodeURIComponent('Discord sign-in failed. Please try again.')}`);
  }
});

app.post('/auth/logout', (req, res) => {
  res.clearCookie(auth.COOKIE_NAME);
  res.json({ ok: true });
});

app.get('/auth/me', (req, res) => {
  const session = auth.getSessionFromRequest(req);
  if (!session) return res.status(401).json({ error: 'Not authenticated' });
  res.json({ id: session.id, username: session.username, avatar: session.avatar });
});

// Everything below this line requires a valid session.
app.use(auth.requireAuth);

// Canonical URL is "/" (served transparently via express.static's default
// index.html); redirect the old explicit path to it instead of serving it.
app.get('/index.html', (req, res) => res.redirect('/'));

app.use(express.static(path.join(__dirname, 'public')));

// ---------- System stats (Performance tab + header totals) ----------

app.get('/api/stats', async (req, res) => {
  try {
    const [info, cpuLoad, cpuTemp, cpuSpeed, mem, fsSize, time, netStats, ifaces, graphics, processes] = await Promise.all([
      getStaticInfo(),
      si.currentLoad(),
      si.cpuTemperature(),
      si.cpuCurrentSpeed(),
      si.mem(),
      si.fsSize(),
      si.time(),
      si.networkStats('*').catch(() => []),
      getInterfaces(),
      getGraphics(),
      getProcesses()
    ]);
    const { cpu: cpuInfo, os: osInfo, memLayout, diskLayout } = info;

    const candidateDisks = fsSize.filter((d) => d.size > 0);
    // Only the single disk the OS itself is installed on - not every
    // overlay/bind-mount fstab entry (Docker overlayfs, /proc, /sys bind
    // mounts, etc. all report size > 0 and would otherwise flood the list).
    const mainDisk =
      candidateDisks.find((d) => d.mount === '/' || /^[A-Z]:\\?$/i.test(d.mount)) ||
      candidateDisks.slice().sort((a, b) => b.size - a.size)[0];

    let disks = [];
    if (mainDisk) {
      const activity = IS_LINUX ? diskActivity(baseDevice(mainDisk.fs)) : null;
      let fsIo = null;
      if (!activity) fsIo = await si.fsStats().catch(() => null);
      const physical =
        (activity && diskLayout.find((d) => (d.device || '').endsWith('/' + activity.device))) ||
        (diskLayout.length === 1 ? diskLayout[0] : null);
      disks = [{
        mount: mainDisk.mount,
        device: activity ? activity.device : null,
        used: mainDisk.used,
        size: mainDisk.size,
        usePercent: Math.round(mainDisk.use * 10) / 10,
        activeTime: activity ? Math.round(activity.activeTime * 10) / 10 : null,
        readSec: activity ? activity.readSec : (fsIo && fsIo.rx_sec) || 0,
        writeSec: activity ? activity.writeSec : (fsIo && fsIo.wx_sec) || 0,
        avgResponseMs: activity ? Math.round(activity.avgResponseMs * 10) / 10 : null,
        model: physical ? physical.name || physical.model || null : null,
        type: physical ? physical.type || null : null,
        physicalSize: physical ? physical.size : null
      }];
    }

    // Prefer a controller that actually reports live metrics (the real GPU)
    // over virtual/meta display adapters, which also have a vendor/model
    // but never report temperature or load.
    const gpuController = graphics && graphics.controllers
      ? graphics.controllers.find((c) => typeof c.temperatureGpu === 'number') ||
        graphics.controllers.find((c) => typeof c.memoryTotal === 'number') ||
        graphics.controllers.find((c) => c.vendor && !/meta/i.test(c.vendor)) ||
        null
      : null;

    let gpu = null;
    if (gpuController) {
      const live = gpuController;
      const nvidiaUtil = /nvidia/i.test(gpuController.vendor || '') ? await readNvidiaUtilization() : null;
      gpu = {
        vendor: live.vendor || 'Unknown',
        model: live.model || 'GPU',
        tempC: typeof live.temperatureGpu === 'number' ? live.temperatureGpu : null,
        loadPercent: nvidiaUtil
          ? nvidiaUtil.utilizationGpu
          : typeof live.utilizationGpu === 'number' ? live.utilizationGpu : null,
        memUsedMB: typeof live.memoryUsed === 'number' ? live.memoryUsed : null,
        memTotalMB: typeof live.memoryTotal === 'number' ? live.memoryTotal : (live.vram || null),
        fanPercent: typeof live.fanSpeed === 'number' ? live.fanSpeed : null,
        driverVersion: live.driverVersion || null,
        powerDraw: typeof live.powerDraw === 'number' ? live.powerDraw : null
      };
    }

    // One Task Manager "Ethernet"/"Wi-Fi" entry per real, connected adapter.
    const statsByIface = Object.fromEntries(netStats.map((n) => [n.iface, n]));
    let adapters = ifaces.filter((i) =>
      !i.internal && !i.virtual && !VIRTUAL_IFACE_RE.test(i.iface) &&
      (i.operstate === 'up' || statsByIface[i.iface]) && statsByIface[i.iface]
    );
    if (!adapters.length && netStats[0]) {
      adapters = [ifaces.find((i) => i.iface === netStats[0].iface) || { iface: netStats[0].iface }];
    }
    const network = adapters.map((i) => {
      const n = statsByIface[i.iface] || {};
      return {
        iface: i.iface,
        name: i.ifaceName || i.iface,
        type: i.type === 'wireless' ? 'Wi-Fi' : 'Ethernet',
        ipv4: i.ip4 || null,
        ipv6: i.ip6 || null,
        speedMbps: typeof i.speed === 'number' && i.speed > 0 ? i.speed : null,
        rxSec: n.rx_sec || 0,
        txSec: n.tx_sec || 0
      };
    });

    const { threads, handles } = readThreadsAndHandles();
    const usedSlots = memLayout.filter((m) => m.size > 0);

    res.json({
      hostname: osInfo.hostname,
      platform: `${osInfo.distro} ${osInfo.release}`,
      kernel: osInfo.kernel,
      uptime: time.uptime,
      cpu: {
        manufacturer: cpuInfo.manufacturer,
        brand: cpuInfo.brand,
        sockets: cpuInfo.processors || 1,
        cores: cpuInfo.physicalCores,
        threads: cpuInfo.cores,
        virtualization: cpuInfo.virtualization,
        cache: cpuInfo.cache || {},
        loadPercent: Math.round(cpuLoad.currentLoad * 10) / 10,
        perCore: cpuLoad.cpus.map((c) => Math.round(c.load * 10) / 10),
        tempMain: cpuTemp.main,
        tempMax: cpuTemp.max,
        speedGHz: cpuSpeed.avg,
        baseSpeedGHz: cpuInfo.speed ? parseFloat(cpuInfo.speed) : null,
        processCount: processes ? processes.all : null,
        threadCount: threads,
        handleCount: handles
      },
      mem: {
        total: mem.total,
        used: mem.active,
        free: mem.free,
        available: mem.available,
        cached: mem.buffcache,
        usePercent: Math.round((mem.active / mem.total) * 1000) / 10,
        swapTotal: mem.swaptotal,
        swapUsed: mem.swapused,
        slotsUsed: usedSlots.length || null,
        slotsTotal: memLayout.length || null,
        speedMHz: usedSlots[0] && usedSlots[0].clockSpeed ? usedSlots[0].clockSpeed : null,
        formFactor: usedSlots[0] ? usedSlots[0].formFactor || null : null,
        memType: usedSlots[0] ? usedSlots[0].type || null : null
      },
      disks,
      gpu,
      network
    });
  } catch (err) {
    console.error('Failed to read system stats:', err);
    res.status(500).json({ error: 'Failed to read system stats', details: String(err) });
  }
});

// ---------- Processes (Processes / Details / Users tabs) ----------

app.get('/api/processes', async (req, res) => {
  try {
    const [processes, mem] = await Promise.all([getProcesses(), si.mem()]);
    if (!processes) return res.json({ summary: null, list: [] });
    const list = processes.list
      .filter((p) => p.pid !== 0)
      .map((p) => ({
        pid: p.pid,
        ppid: p.parentPid,
        name: p.name,
        cpu: Math.round((p.cpu || 0) * 10) / 10,
        memBytes: (p.memRss || 0) * 1024,
        user: p.user || '',
        state: p.state || '',
        priority: p.priority,
        started: p.started || '',
        command: [p.command, p.params].filter(Boolean).join(' ').slice(0, 300)
      }));
    res.json({
      summary: { all: processes.all, running: processes.running, sleeping: processes.sleeping, blocked: processes.blocked },
      memTotal: mem.total,
      list
    });
  } catch (err) {
    console.error('Failed to read processes:', err);
    res.status(500).json({ error: 'Failed to read processes', details: String(err) });
  }
});

// ---------- Users ----------

app.get('/api/users', async (req, res) => {
  const sessions = await si.users().catch(() => []);
  res.json({
    sessions: sessions.map((u) => ({ user: u.user, tty: u.tty, ip: u.ip, date: u.date, time: u.time }))
  });
});

// ---------- Services (systemd, read-only) ----------

const getServices = cachedFor(5000, async () => {
  if (IS_LINUX) {
    const units = await run('systemctl', ['list-units', '--type=service', '--all', '--plain', '--no-legend', '--no-pager']);
    if (units === null) return { available: false, list: [] };
    const list = units.split('\n').map((line) => {
      const m = /^\s*(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line);
      if (!m || !m[1].endsWith('.service')) return null;
      return { name: m[1].replace(/\.service$/, ''), load: m[2], active: m[3], sub: m[4], description: m[5] };
    }).filter(Boolean);
    // MainPID for every running unit in a single systemctl call.
    const running = list.filter((s) => s.active === 'active' && s.sub === 'running');
    if (running.length) {
      const show = await run('systemctl', ['show', '--property=Id,MainPID', ...running.map((s) => s.name + '.service')]);
      if (show) {
        const pids = {};
        show.split(/\n\n+/).forEach((block) => {
          const id = /Id=(.+)/.exec(block);
          const pid = /MainPID=(\d+)/.exec(block);
          if (id && pid) pids[id[1].replace(/\.service$/, '')] = Number(pid[1]);
        });
        list.forEach((s) => { if (pids[s.name]) s.pid = pids[s.name]; });
      }
    }
    return { available: true, list };
  }
  const svc = await si.services('*').catch(() => []);
  return {
    available: svc.length > 0,
    list: svc.map((s) => ({
      name: s.name,
      description: s.name,
      active: s.running ? 'active' : 'inactive',
      sub: s.running ? 'running' : 'dead',
      pid: s.pids && Number(s.pids[0]) ? Number(s.pids[0]) : null
    }))
  };
});

app.get('/api/services', async (req, res) => {
  try {
    res.json(await getServices());
  } catch (err) {
    res.json({ available: false, list: [], error: String(err) });
  }
});

const server = http.createServer(app);

server.listen(PORT, () => {
  console.log(`Web Task Manager running at http://localhost:${PORT}`);
});
