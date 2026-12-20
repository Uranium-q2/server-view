'use strict';

// =====================================================================
// Web Task Manager - a read-only, Windows 11 Task Manager look-alike
// for watching a (Linux) server from the browser.
// =====================================================================

const POINTS = 60; // samples per live graph, like Task Manager's 60 seconds
const UPTIME_SAMPLE_MS = 60000; // long-term uptime history: one sample a minute
const UPTIME_MAX_POINTS = 10000; // ~1 week at 1-minute resolution
const UPTIME_STORAGE_KEY = 'sv_uptime_history';
const SETTINGS_KEY = 'tm_settings';

const SPEEDS = { high: 1000, normal: 2000, low: 4000, paused: 0 };

// ---------- Settings ----------

const defaultSettings = {
  speed: 'normal',
  startPage: 'processes',
  theme: 'dark',
  railCollapsed: false,
  groupByName: true,
  sort: {
    processes: { key: 'cpu', dir: 'desc' },
    details: { key: 'cpu', dir: 'desc' },
    users: { key: 'cpu', dir: 'desc' },
    services: { key: 'name', dir: 'asc' }
  }
};

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {};
    return { ...defaultSettings, ...saved, sort: { ...defaultSettings.sort, ...(saved.sort || {}) } };
  } catch {
    return { ...defaultSettings };
  }
}

const settings = loadSettings();

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ }
}

// ---------- Formatting ----------

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtBytes(bytes, digits = 1) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : digits)} ${units[i]}`;
}

function fmtMB(bytes) {
  return `${(bytes / 1048576).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;
}

function fmtRate(bytesPerSec) {
  return `${fmtBytes(bytesPerSec)}/s`;
}

// Task Manager shows network speeds in bits per second.
function fmtBits(bytesPerSec) {
  const bits = (bytesPerSec || 0) * 8;
  if (bits < 1000) return `${Math.round(bits)} bps`;
  const units = ['Kbps', 'Mbps', 'Gbps'];
  let v = bits / 1000;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function fmtUptime(seconds) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const sec = Math.floor(seconds % 60);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d}:${pad(h)}:${pad(m)}:${pad(sec)}`;
}

function fmtDuration(seconds) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h || d) parts.push(`${h}h`);
  parts.push(`${m}m`);
  return parts.join(' ');
}

function fmtPct(v, digits = 0) {
  return v == null || Number.isNaN(v) ? 'n/a' : `${Number(v).toFixed(digits)}%`;
}

function windowLabel() {
  const secs = (POINTS * (SPEEDS[settings.speed] || SPEEDS.normal)) / 1000;
  return secs < 120 ? `${secs} seconds` : `${Math.round(secs / 60)} minutes`;
}

// Rounds a graph ceiling up to 1/2/5 x 10^n, like Task Manager's axis labels.
function niceMax(v, min) {
  const x = Math.max(v, min || 1);
  const p = Math.pow(10, Math.floor(Math.log10(x)));
  const m = x / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}

function hashColor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return `hsl(${h % 360}, 45%, 42%)`;
}

// ---------- Theme / palette ----------

function effectiveTheme() {
  if (settings.theme === 'system') {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return settings.theme;
}

function applyTheme() {
  document.documentElement.dataset.theme = effectiveTheme();
}

// Task Manager's per-resource colours (lighter variants in dark mode).
function palette() {
  return effectiveTheme() === 'light'
    ? { cpu: '#117dbb', memory: '#8b12ae', disk: '#4da60c', net: '#a74f01', gpu: '#117dbb', uptime: '#5b5bd6' }
    : { cpu: '#3fa8f0', memory: '#bc63dc', disk: '#72c140', net: '#e0892e', gpu: '#3fa8f0', uptime: '#8f8ff0' };
}

function rgba(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

// ---------- Graph drawing (plain canvas, Task Manager style) ----------

let tickCount = 0;

function drawGraph(canvas, { color, series, max, grid = true, fitAll = false }) {
  if (!canvas) return;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const step = w / (POINTS - 1);

  if (grid) {
    ctx.strokeStyle = rgba(color, effectiveTheme() === 'light' ? 0.18 : 0.22);
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i < 10; i++) {
      const y = Math.round((h * i) / 10) + 0.5;
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    // Vertical lines scroll left with the data, one column per 3 samples.
    const colW = step * 3;
    const shift = fitAll ? 0 : (tickCount % 3) * step;
    for (let x = colW - shift; x < w; x += colW) {
      const xx = Math.round(x) + 0.5;
      ctx.moveTo(xx, 0);
      ctx.lineTo(xx, h);
    }
    ctx.stroke();
  }

  const top = max > 0 ? max : 1;
  series.forEach((s) => {
    const data = s.data;
    if (!data || !data.length) return;
    const n = fitAll ? Math.max(2, data.length) : POINTS;
    const dx = w / (n - 1);
    const xAt = (i) => w - (data.length - 1 - i) * dx;
    const yAt = (v) => h - Math.min(1, Math.max(0, v / top)) * (h - 1) - 0.5;

    // Split into runs of non-null values so gaps stay gaps.
    const runs = [];
    let run = [];
    data.forEach((v, i) => {
      if (v == null || Number.isNaN(v)) {
        if (run.length) runs.push(run);
        run = [];
      } else {
        run.push([xAt(i), yAt(v)]);
      }
    });
    if (run.length) runs.push(run);

    runs.forEach((pts) => {
      if (s.fill !== false) {
        ctx.beginPath();
        ctx.moveTo(pts[0][0], h);
        pts.forEach(([x, y]) => ctx.lineTo(x, y));
        ctx.lineTo(pts[pts.length - 1][0], h);
        ctx.closePath();
        ctx.fillStyle = rgba(s.color || color, effectiveTheme() === 'light' ? 0.1 : 0.16);
        ctx.fill();
      }
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.strokeStyle = s.color || color;
      ctx.lineWidth = 1;
      ctx.setLineDash(s.dashed ? [4, 3] : []);
      ctx.stroke();
      ctx.setLineDash([]);
    });
  });
}

// ---------- History buffers ----------

const hist = {
  cpu: [],
  perCore: [],
  mem: [],
  disks: {}, // mount -> { active: [], read: [], write: [], use: [] }
  net: {}, // iface -> { rx: [], tx: [] }
  gpuLoad: [],
  gpuMem: []
};

function push(arr, v) {
  arr.push(v);
  if (arr.length > POINTS) arr.shift();
}

function loadUptimeHistory() {
  try {
    return JSON.parse(localStorage.getItem(UPTIME_STORAGE_KEY)) || [];
  } catch {
    return [];
  }
}

let uptimeHistory = loadUptimeHistory();
let lastUptimeSampleAt = 0;

function recordUptimeSample(uptimeSeconds) {
  const now = Date.now();
  if (now - lastUptimeSampleAt < UPTIME_SAMPLE_MS) return;
  lastUptimeSampleAt = now;
  uptimeHistory.push({ t: now, h: uptimeSeconds / 3600 });
  if (uptimeHistory.length > UPTIME_MAX_POINTS) uptimeHistory.shift();
  try { localStorage.setItem(UPTIME_STORAGE_KEY, JSON.stringify(uptimeHistory)); } catch { /* ignore */ }
}

// ---------- App state ----------

const state = {
  page: settings.startPage,
  perfKey: 'cpu',
  cpuView: 'overall', // 'overall' | 'logical'
  stats: null,
  procs: null,
  services: null,
  sessions: [],
  search: '',
  expanded: new Set(),
  selected: null, // row id on the current page
  user: null
};

const $ = (id) => document.getElementById(id);
const pageBody = $('pageBody');

// =====================================================================
// Context menu
// =====================================================================

const ctxMenu = $('ctxMenu');

function openMenu(x, y, items) {
  ctxMenu.innerHTML = items.map((it, i) => {
    if (it === '-') return '<div class="ctx-sep"></div>';
    if (it.label && it.header) return `<div class="ctx-label">${esc(it.label)}</div>`;
    return `<div class="ctx-item${it.disabled ? ' disabled' : ''}" data-i="${i}"><span class="check">${it.checked ? '&#10003;' : ''}</span>${esc(it.label)}</div>`;
  }).join('');
  ctxMenu.hidden = false;
  const r = ctxMenu.getBoundingClientRect();
  ctxMenu.style.left = `${Math.min(x, window.innerWidth - r.width - 4)}px`;
  ctxMenu.style.top = `${Math.min(y, window.innerHeight - r.height - 4)}px`;
  ctxMenu.onclick = (e) => {
    const el = e.target.closest('.ctx-item');
    if (!el || el.classList.contains('disabled')) return;
    const it = items[Number(el.dataset.i)];
    closeMenu();
    if (it.action) it.action();
  };
}

function closeMenu() {
  ctxMenu.hidden = true;
}

document.addEventListener('mousedown', (e) => {
  if (!ctxMenu.hidden && !ctxMenu.contains(e.target)) closeMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
window.addEventListener('blur', closeMenu);

function copyText(text) {
  if (navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
}

// =====================================================================
// Navigation
// =====================================================================

const PAGE_TITLES = {
  processes: 'Processes',
  performance: 'Performance',
  users: 'Users',
  details: 'Details',
  services: 'Services',
  settings: 'Settings'
};

function goTo(page) {
  state.page = page;
  state.selected = null;
  document.querySelectorAll('.rail-item[data-page]').forEach((el) => el.classList.toggle('active', el.dataset.page === page));
  $('pageTitle').textContent = PAGE_TITLES[page];
  perfListSig = null;
  perfDetailSig = null;
  buildPage();
  renderPage();
  schedule(0);
}

document.querySelectorAll('.rail-item[data-page]').forEach((el) => {
  el.addEventListener('click', () => goTo(el.dataset.page));
});

$('railToggle').addEventListener('click', () => {
  settings.railCollapsed = !settings.railCollapsed;
  $('app').classList.toggle('rail-collapsed', settings.railCollapsed);
  saveSettings();
  setTimeout(redrawGraphs, 160);
});

$('searchInput').addEventListener('input', (e) => {
  state.search = e.target.value.trim().toLowerCase();
  renderPage();
});

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    $('searchInput').focus();
  }
});

function matches(...fields) {
  if (!state.search) return true;
  return fields.some((f) => f != null && String(f).toLowerCase().includes(state.search));
}

// =====================================================================
// Command bar
// =====================================================================

const ICONS = {
  group: '<svg viewBox="0 0 16 16"><path d="M2 3.5h12M4.5 8h9.5M4.5 12.5h9.5" stroke="currentColor" stroke-linecap="round"/><path d="M2 6.5v6" stroke="currentColor" stroke-linecap="round"/></svg>',
  expand: '<svg viewBox="0 0 16 16"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  collapse: '<svg viewBox="0 0 16 16"><path d="M4 10l4-4 4 4" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  pause: '<svg viewBox="0 0 16 16"><path d="M5.5 3.5v9M10.5 3.5v9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  play: '<svg viewBox="0 0 16 16"><path d="M5 3.5v9l7-4.5z" fill="none" stroke="currentColor" stroke-linejoin="round"/></svg>',
  copy: '<svg viewBox="0 0 16 16"><rect x="5" y="5" width="8.5" height="8.5" rx="1.5" fill="none" stroke="currentColor"/><path d="M3 10.5V3.8C3 3.3 3.3 3 3.8 3h6.7" fill="none" stroke="currentColor" stroke-linecap="round"/></svg>',
  chev: '<svg viewBox="0 0 10 10"><path d="M3.5 1.5L7 5 3.5 8.5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
};

function renderCmdbar() {
  const bar = $('cmdbar');
  const paused = settings.speed === 'paused';
  const pauseBtn = `<button class="cmd-btn" id="cmdPause" title="${paused ? 'Resume updates' : 'Pause updates'}">${paused ? ICONS.play : ICONS.pause}<span>${paused ? 'Resume' : 'Pause'}</span></button>`;

  if (state.page === 'processes') {
    bar.innerHTML = `
      <button class="cmd-btn${settings.groupByName ? ' checked' : ''}" id="cmdGroup">${ICONS.group}<span>Group by name</span></button>
      <button class="cmd-btn" id="cmdExpand">${ICONS.expand}<span>Expand all</span></button>
      <button class="cmd-btn" id="cmdCollapse">${ICONS.collapse}<span>Collapse all</span></button>
      <span class="cmd-sep"></span>${pauseBtn}`;
    $('cmdGroup').onclick = () => { settings.groupByName = !settings.groupByName; saveSettings(); renderCmdbar(); renderPage(); };
    $('cmdExpand').onclick = () => {
      if (state.procs) state.procs.list.forEach((p) => state.expanded.add(p.name));
      renderPage();
    };
    $('cmdCollapse').onclick = () => { state.expanded.clear(); renderPage(); };
  } else if (state.page === 'performance') {
    bar.innerHTML = `<button class="cmd-btn" id="cmdCopy">${ICONS.copy}<span>Copy</span></button><span class="cmd-sep"></span>${pauseBtn}`;
    $('cmdCopy').onclick = () => copyText(perfSummaryText());
  } else if (state.page === 'settings') {
    bar.innerHTML = '';
  } else {
    bar.innerHTML = pauseBtn;
  }
  const p = $('cmdPause');
  if (p) {
    p.onclick = () => {
      if (paused) {
        settings.speed = settings.lastSpeed || 'normal';
      } else {
        settings.lastSpeed = settings.speed;
        settings.speed = 'paused';
      }
      saveSettings();
      renderCmdbar();
      schedule(0);
    };
  }
}

// =====================================================================
// Generic sortable table
// =====================================================================

function sortState(page) {
  return settings.sort[page];
}

function compare(a, b, key, dir) {
  let va = a[key];
  let vb = b[key];
  let r;
  if (typeof va === 'number' || typeof vb === 'number') r = (va || 0) - (vb || 0);
  else r = String(va || '').localeCompare(String(vb || ''), undefined, { numeric: true, sensitivity: 'base' });
  return dir === 'asc' ? r : -r;
}

function theadHtml(page, cols) {
  const s = sortState(page);
  return `<tr>${cols.map((c) => {
    const arrow = s.key === c.key ? (s.dir === 'asc' ? '&#9650;' : '&#9660;') : '';
    const total = c.total != null ? `<span class="th-total">${esc(c.total)}</span>` : '';
    return `<th data-key="${c.key}" class="${c.num ? 'num' : ''}"><span class="sort-arrow">${arrow}</span>${total}${esc(c.label)}</th>`;
  }).join('')}</tr>`;
}

function buildTable(page, cols) {
  pageBody.innerHTML = `
    <table class="tm-table">
      <colgroup>${cols.map((c) => `<col style="width:${c.width}">`).join('')}</colgroup>
      <thead id="thead"></thead>
      <tbody id="tbody"></tbody>
    </table>
    <div id="tableExtra"></div>`;
  $('thead').addEventListener('click', (e) => {
    const th = e.target.closest('th');
    if (!th) return;
    const s = sortState(page);
    const col = cols.find((c) => c.key === th.dataset.key);
    if (s.key === th.dataset.key) s.dir = s.dir === 'asc' ? 'desc' : 'asc';
    else { s.key = th.dataset.key; s.dir = col && col.num ? 'desc' : 'asc'; }
    saveSettings();
    renderPage();
  });
}

// Heat-map cell background, Task Manager style (pale yellow -> orange).
function heat(fraction) {
  const f = Math.min(1, Math.max(0, fraction || 0));
  const style = getComputedStyle(document.documentElement);
  const base = style.getPropertyValue('--heat-rgb').trim();
  const hot = style.getPropertyValue('--heat-hot-rgb').trim();
  const rgb = f > 0.6 ? hot : base;
  const a = effectiveTheme() === 'light' ? 0.12 + f * 0.6 : 0.07 + f * 0.45;
  return `background-color: rgba(${rgb}, ${a.toFixed(3)})`;
}

function procIcon(name) {
  const letter = (name || '?').replace(/^[^a-zA-Z0-9]+/, '').charAt(0).toUpperCase() || '?';
  return `<span class="proc-icon" style="background:${hashColor(name || '')}">${esc(letter)}</span>`;
}

function procStatusShort(state) {
  if (state === 'stopped') return '<span class="status-warn">Suspended</span>';
  if (state === 'zombie') return '<span class="status-warn">Zombie</span>';
  if (state === 'blocked') return '<span class="status-warn">Waiting (I/O)</span>';
  return '';
}

function capitalize(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

function cpuFrac(cpu) {
  return (cpu || 0) / 50;
}

function memFrac(bytes) {
  const total = (state.procs && state.procs.memTotal) || (state.stats && state.stats.mem.total) || 1;
  return (bytes / total) / 0.15;
}

function bindRowEvents(onMenu) {
  const tbody = $('tbody');
  tbody.onclick = (e) => {
    const chev = e.target.closest('.chev');
    const tr = e.target.closest('tr[data-id]');
    if (chev && tr) {
      const g = tr.dataset.group;
      if (state.expanded.has(g)) state.expanded.delete(g); else state.expanded.add(g);
      renderPage();
      return;
    }
    if (tr) {
      state.selected = tr.dataset.id;
      tbody.querySelectorAll('tr.selected').forEach((r) => r.classList.remove('selected'));
      tr.classList.add('selected');
    }
  };
  tbody.ondblclick = (e) => {
    const tr = e.target.closest('tr[data-group]');
    if (!tr) return;
    const g = tr.dataset.group;
    if (state.expanded.has(g)) state.expanded.delete(g); else state.expanded.add(g);
    renderPage();
  };
  tbody.oncontextmenu = (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr || !onMenu) return;
    e.preventDefault();
    state.selected = tr.dataset.id;
    tbody.querySelectorAll('tr.selected').forEach((r) => r.classList.remove('selected'));
    tr.classList.add('selected');
    openMenu(e.clientX, e.clientY, onMenu(tr));
  };
}

function findProc(pid) {
  return state.procs ? state.procs.list.find((p) => String(p.pid) === String(pid)) : null;
}

function procMenu(tr) {
  const pid = tr.dataset.pid;
  const p = pid ? findProc(pid) : null;
  const group = tr.dataset.group;
  const items = [];
  if (group && tr.dataset.count > 1) {
    items.push({ label: state.expanded.has(group) ? 'Collapse' : 'Expand', action: () => { if (state.expanded.has(group)) state.expanded.delete(group); else state.expanded.add(group); renderPage(); } });
    items.push('-');
  }
  items.push({ label: 'Go to details', disabled: !p, action: () => { goTo('details'); state.selected = `p${p.pid}`; renderPage(); scrollSelectedIntoView(); } });
  items.push('-');
  items.push({ label: 'Copy name', action: () => copyText(p ? p.name : group) });
  items.push({ label: 'Copy PID', disabled: !p, action: () => copyText(String(p.pid)) });
  items.push({ label: 'Copy command line', disabled: !p || !p.command, action: () => copyText(p.command) });
  return items;
}

function scrollSelectedIntoView() {
  const row = pageBody.querySelector('tr.selected');
  if (row) row.scrollIntoView({ block: 'center' });
}

// =====================================================================
// Processes page
// =====================================================================

const PROC_COLS = [
  { key: 'name', label: 'Name', width: '42%' },
  { key: 'status', label: 'Status', width: '13%' },
  { key: 'user', label: 'User', width: '15%' },
  { key: 'cpu', label: 'CPU', num: true, width: '13%' },
  { key: 'mem', label: 'Memory', num: true, width: '17%' }
];

function processRows() {
  const list = state.procs ? state.procs.list : [];
  const s = sortState('processes');
  const filtered = list.filter((p) => matches(p.name, p.pid, p.user, p.command));

  const toRow = (p) => ({ ...p, mem: p.memBytes, status: p.state === 'stopped' || p.state === 'zombie' || p.state === 'blocked' ? p.state : '' });

  let units;
  if (settings.groupByName) {
    const groups = new Map();
    filtered.forEach((p) => {
      let g = groups.get(p.name);
      if (!g) {
        g = { name: p.name, procs: [], cpu: 0, mem: 0, user: p.user, status: '' };
        groups.set(p.name, g);
      }
      g.procs.push(toRow(p));
      g.cpu += p.cpu;
      g.mem += p.memBytes;
      if (g.user !== p.user) g.user = 'Multiple';
      if (!g.status && toRow(p).status) g.status = toRow(p).status;
    });
    units = [...groups.values()];
    units.forEach((g) => g.procs.sort((a, b) => compare(a, b, s.key, s.dir)));
  } else {
    units = filtered.map((p) => ({ name: p.name, procs: [toRow(p)], ...toRow(p) }));
  }
  units.sort((a, b) => compare(a, b, s.key, s.dir));

  const isSystem = (u) => u.user === 'root' || u.user === 'SYSTEM' || u.user === '0';
  return {
    user: units.filter((u) => !isSystem(u)),
    system: units.filter(isSystem)
  };
}

function processUnitHtml(u) {
  const count = u.procs.length;
  const isGroup = settings.groupByName && count > 1;
  const open = isGroup && state.expanded.has(u.name);
  const single = count === 1 ? u.procs[0] : null;
  const id = single ? `p${single.pid}` : `g${u.name}`;
  const rowAttrs = `data-id="${esc(id)}" data-group="${esc(u.name)}" data-count="${count}"${single ? ` data-pid="${single.pid}"` : ''}`;
  const title = single ? `PID ${single.pid}\n${single.command || ''}` : `${count} processes`;
  let html = `<tr ${rowAttrs} class="${state.selected === id ? 'selected' : ''}" title="${esc(title)}">
    <td><div class="name-cell">
      <span class="chev${open ? ' open' : ''}" style="${isGroup ? '' : 'visibility:hidden'}">${ICONS.chev}</span>
      ${procIcon(u.name)}
      <span class="label">${esc(u.name)}${isGroup ? ` (${count})` : ''}</span>
    </div></td>
    <td>${procStatusShort(u.status)}</td>
    <td>${esc(u.user)}</td>
    <td class="num heat" style="${heat(cpuFrac(u.cpu))}">${u.cpu.toFixed(1)}%</td>
    <td class="num heat" style="${heat(memFrac(u.mem))}">${fmtMB(u.mem)}</td>
  </tr>`;
  if (open) {
    html += u.procs.map((p) => {
      const pid = `p${p.pid}`;
      return `<tr data-id="${pid}" data-pid="${p.pid}" class="child-row${state.selected === pid ? ' selected' : ''}" title="${esc(p.command || '')}">
        <td><div class="name-cell"><span class="label">${esc(p.name)} <span class="muted">· PID ${p.pid}</span></span></div></td>
        <td>${procStatusShort(p.status)}</td>
        <td>${esc(p.user)}</td>
        <td class="num heat" style="${heat(cpuFrac(p.cpu))}">${p.cpu.toFixed(1)}%</td>
        <td class="num heat" style="${heat(memFrac(p.memBytes))}">${fmtMB(p.memBytes)}</td>
      </tr>`;
    }).join('');
  }
  return html;
}

function renderProcesses() {
  const s = state.stats;
  const cols = PROC_COLS.map((c) => {
    if (c.key === 'cpu') return { ...c, total: s ? `${Math.round(s.cpu.loadPercent)}%` : '' };
    if (c.key === 'mem') return { ...c, total: s ? `${Math.round(s.mem.usePercent)}%` : '' };
    return { ...c, total: c.num ? '' : null };
  });
  $('thead').innerHTML = theadHtml('processes', cols);
  if (!state.procs) {
    $('tbody').innerHTML = `<tr><td colspan="5" class="muted">Loading…</td></tr>`;
    return;
  }
  const { user, system } = processRows();
  const section = (label, units) => units.length
    ? `<tr class="group-header"><td colspan="5">${label} (${units.reduce((n, u) => n + u.procs.length, 0)})</td></tr>${units.map(processUnitHtml).join('')}`
    : '';
  $('tbody').innerHTML = section('User processes', user) + section('System processes', system) ||
    `<tr><td colspan="5" class="muted" style="text-align:center;height:60px">No results for "${esc(state.search)}"</td></tr>`;
}

// =====================================================================
// Details page
// =====================================================================

const DETAIL_COLS = [
  { key: 'name', label: 'Name', width: '18%' },
  { key: 'pid', label: 'PID', num: true, width: '7%' },
  { key: 'status', label: 'Status', width: '9%' },
  { key: 'user', label: 'User name', width: '11%' },
  { key: 'cpu', label: 'CPU', num: true, width: '7%' },
  { key: 'mem', label: 'Memory', num: true, width: '11%' },
  { key: 'priority', label: 'Priority', num: true, width: '7%' },
  { key: 'command', label: 'Command line', width: '30%' }
];

function renderDetails() {
  $('thead').innerHTML = theadHtml('details', DETAIL_COLS);
  if (!state.procs) {
    $('tbody').innerHTML = `<tr><td colspan="8" class="muted">Loading…</td></tr>`;
    return;
  }
  const s = sortState('details');
  const rows = state.procs.list
    .filter((p) => matches(p.name, p.pid, p.user, p.command))
    .map((p) => ({ ...p, mem: p.memBytes, status: capitalize(p.state) }))
    .sort((a, b) => compare(a, b, s.key, s.dir));
  $('tbody').innerHTML = rows.map((p) => {
    const id = `p${p.pid}`;
    return `<tr data-id="${id}" data-pid="${p.pid}" class="${state.selected === id ? 'selected' : ''}">
      <td><div class="name-cell">${procIcon(p.name)}<span class="label">${esc(p.name)}</span></div></td>
      <td class="num">${p.pid}</td>
      <td>${p.state === 'zombie' || p.state === 'stopped' || p.state === 'blocked' ? `<span class="status-warn">${esc(p.status)}</span>` : esc(p.status)}</td>
      <td>${esc(p.user)}</td>
      <td class="num">${p.cpu.toFixed(1)}</td>
      <td class="num">${fmtMB(p.memBytes)}</td>
      <td class="num">${p.priority != null ? p.priority : ''}</td>
      <td title="${esc(p.command)}">${esc(p.command)}</td>
    </tr>`;
  }).join('') || `<tr><td colspan="8" class="muted" style="text-align:center;height:60px">No results</td></tr>`;
}

// =====================================================================
// Users page
// =====================================================================

const USER_COLS = [
  { key: 'name', label: 'User', width: '36%' },
  { key: 'status', label: 'Status', width: '22%' },
  { key: 'count', label: 'Processes', num: true, width: '12%' },
  { key: 'cpu', label: 'CPU', num: true, width: '13%' },
  { key: 'mem', label: 'Memory', num: true, width: '17%' }
];

function renderUsers() {
  const s = state.stats;
  const cols = USER_COLS.map((c) => {
    if (c.key === 'cpu') return { ...c, total: s ? `${Math.round(s.cpu.loadPercent)}%` : '' };
    if (c.key === 'mem') return { ...c, total: s ? `${Math.round(s.mem.usePercent)}%` : '' };
    return { ...c, total: c.num ? '' : null };
  });
  $('thead').innerHTML = theadHtml('users', cols);
  if (!state.procs) {
    $('tbody').innerHTML = `<tr><td colspan="5" class="muted">Loading…</td></tr>`;
    return;
  }
  const loggedIn = new Map();
  state.sessions.forEach((x) => {
    const arr = loggedIn.get(x.user) || [];
    arr.push(x);
    loggedIn.set(x.user, arr);
  });
  const byUser = new Map();
  state.procs.list.forEach((p) => {
    const key = p.user || '(unknown)';
    let u = byUser.get(key);
    if (!u) { u = { name: key, procs: [], cpu: 0, mem: 0 }; byUser.set(key, u); }
    u.procs.push(p);
    u.cpu += p.cpu;
    u.mem += p.memBytes;
  });
  loggedIn.forEach((_, name) => { if (!byUser.has(name)) byUser.set(name, { name, procs: [], cpu: 0, mem: 0 }); });

  const so = sortState('users');
  const users = [...byUser.values()]
    .map((u) => {
      const sess = loggedIn.get(u.name);
      return {
        ...u,
        count: u.procs.length,
        status: sess ? `Signed in (${sess.length} session${sess.length > 1 ? 's' : ''})` : '',
        sessions: sess || []
      };
    })
    .filter((u) => matches(u.name, ...u.procs.map((p) => p.name)))
    .sort((a, b) => compare(a, b, so.key, so.dir));

  $('tbody').innerHTML = users.map((u) => {
    const id = `u${u.name}`;
    const open = state.expanded.has(`user:${u.name}`);
    let html = `<tr data-id="${esc(id)}" data-group="user:${esc(u.name)}" data-count="${u.count}" class="${state.selected === id ? 'selected' : ''}">
      <td><div class="name-cell">
        <span class="chev${open ? ' open' : ''}" style="${u.count ? '' : 'visibility:hidden'}">${ICONS.chev}</span>
        <span class="proc-icon" style="background:${hashColor(u.name)}">${esc(u.name.charAt(0).toUpperCase())}</span>
        <span class="label">${esc(u.name)}</span>
      </div></td>
      <td title="${esc(u.sessions.map((x) => `${x.tty}${x.ip ? ' from ' + x.ip : ''} since ${x.date} ${x.time}`).join('\n'))}">${esc(u.status)}</td>
      <td class="num">${u.count}</td>
      <td class="num heat" style="${heat(cpuFrac(u.cpu))}">${u.cpu.toFixed(1)}%</td>
      <td class="num heat" style="${heat(memFrac(u.mem))}">${fmtMB(u.mem)}</td>
    </tr>`;
    if (open) {
      html += u.procs.slice().sort((a, b) => b.cpu - a.cpu || b.memBytes - a.memBytes).map((p) => `
        <tr data-id="p${p.pid}" data-pid="${p.pid}" class="child-row${state.selected === `p${p.pid}` ? ' selected' : ''}" title="${esc(p.command)}">
          <td><div class="name-cell">${procIcon(p.name)}<span class="label">${esc(p.name)} <span class="muted">· PID ${p.pid}</span></span></div></td>
          <td></td><td></td>
          <td class="num heat" style="${heat(cpuFrac(p.cpu))}">${p.cpu.toFixed(1)}%</td>
          <td class="num heat" style="${heat(memFrac(p.memBytes))}">${fmtMB(p.memBytes)}</td>
        </tr>`).join('');
    }
    return html;
  }).join('') || `<tr><td colspan="5" class="muted" style="text-align:center;height:60px">No results</td></tr>`;

  const extra = $('tableExtra');
  if (extra) {
    extra.innerHTML = state.sessions.length ? '' : `<div class="empty-state" style="padding:24px">No interactive login sessions reported (<code>who</code>). Users above are grouped from running processes.</div>`;
  }
}

// =====================================================================
// Services page
// =====================================================================

const SERVICE_COLS = [
  { key: 'name', label: 'Name', width: '24%' },
  { key: 'pid', label: 'PID', num: true, width: '8%' },
  { key: 'description', label: 'Description', width: '38%' },
  { key: 'status', label: 'Status', width: '12%' },
  { key: 'sub', label: 'State', width: '18%' }
];

function serviceStatus(svc) {
  if (svc.active === 'active') return svc.sub === 'running' ? 'Running' : capitalize(svc.sub);
  if (svc.active === 'failed') return 'Failed';
  if (svc.active === 'activating') return 'Starting';
  if (svc.active === 'deactivating') return 'Stopping';
  return 'Stopped';
}

function renderServices() {
  $('thead').innerHTML = theadHtml('services', SERVICE_COLS);
  if (!state.services) {
    $('tbody').innerHTML = `<tr><td colspan="5" class="muted">Loading…</td></tr>`;
    return;
  }
  if (!state.services.available) {
    $('tbody').innerHTML = '';
    $('tableExtra').innerHTML = `<div class="empty-state">Services are not available here.<br>
      They are read with <code>systemctl</code>, which does not exist inside the Docker container.<br>
      Run Server View natively on the host (see README) to see systemd services.</div>`;
    return;
  }
  $('tableExtra').innerHTML = '';
  const s = sortState('services');
  const rows = state.services.list
    .map((x) => ({ ...x, status: serviceStatus(x), pid: x.pid || null }))
    .filter((x) => matches(x.name, x.description, x.pid, x.status))
    .sort((a, b) => compare(a, b, s.key, s.dir));
  $('tbody').innerHTML = rows.map((x) => {
    const id = `s${x.name}`;
    const cls = x.status === 'Running' ? 'status-running' : x.status === 'Failed' ? 'status-warn' : 'status-stopped';
    return `<tr data-id="${esc(id)}" class="${state.selected === id ? 'selected' : ''}">
      <td><div class="name-cell"><span class="label">${esc(x.name)}</span></div></td>
      <td class="num">${x.pid || ''}</td>
      <td title="${esc(x.description)}">${esc(x.description)}</td>
      <td class="${cls}">${esc(x.status)}</td>
      <td class="muted">${esc(x.load ? `${x.load} / ${x.sub}` : x.sub)}</td>
    </tr>`;
  }).join('') || `<tr><td colspan="5" class="muted" style="text-align:center;height:60px">No results</td></tr>`;
}

function serviceMenu(tr) {
  const name = tr.dataset.id.slice(1);
  const svc = state.services && state.services.list.find((x) => x.name === name);
  return [
    { label: 'Go to details', disabled: !svc || !svc.pid || !findProc(svc.pid), action: () => { goTo('details'); state.selected = `p${svc.pid}`; renderPage(); scrollSelectedIntoView(); } },
    '-',
    { label: 'Copy name', action: () => copyText(name) },
    { label: 'Copy description', disabled: !svc, action: () => copyText(svc.description) }
  ];
}

// =====================================================================
// Performance page
// =====================================================================

let perfListSig = null;
let perfDetailSig = null;

function perfItems() {
  const s = state.stats;
  if (!s) return [];
  const pal = palette();
  const items = [{ key: 'cpu', title: 'CPU', color: pal.cpu }, { key: 'memory', title: 'Memory', color: pal.memory }];
  s.disks.forEach((d, i) => items.push({ key: `disk:${d.mount}`, title: `Disk ${i} (${d.mount})`, color: pal.disk }));
  s.network.forEach((n) => items.push({ key: `net:${n.iface}`, title: n.type, color: pal.net }));
  if (s.gpu) items.push({ key: 'gpu', title: 'GPU 0', color: pal.gpu });
  items.push({ key: 'uptime', title: 'Up time', color: pal.uptime });
  return items;
}

function perfItemSubs(key) {
  const s = state.stats;
  if (key === 'cpu') return [`${Math.round(s.cpu.loadPercent)}%  ${s.cpu.speedGHz ? s.cpu.speedGHz.toFixed(2) + ' GHz' : ''}`, s.cpu.tempMain > 0 ? `${Math.round(s.cpu.tempMain)} °C` : ''];
  if (key === 'memory') return [`${fmtBytes(s.mem.used)}/${fmtBytes(s.mem.total)} (${Math.round(s.mem.usePercent)}%)`, ''];
  if (key.startsWith('disk:')) {
    const d = s.disks.find((x) => `disk:${x.mount}` === key);
    if (!d) return ['', ''];
    return [d.type || d.device || '', d.activeTime != null ? `${Math.round(d.activeTime)}%` : `${Math.round(d.usePercent)}% used`];
  }
  if (key.startsWith('net:')) {
    const n = s.network.find((x) => `net:${x.iface}` === key);
    if (!n) return ['', ''];
    return [n.iface, `S: ${fmtBits(n.txSec)} R: ${fmtBits(n.rxSec)}`];
  }
  if (key === 'gpu') {
    const g = s.gpu;
    return [g.model, `${g.loadPercent != null ? Math.round(g.loadPercent) + '%' : ''}${g.tempC != null ? ` (${Math.round(g.tempC)} °C)` : ''}`];
  }
  if (key === 'uptime') return [fmtDuration(s.uptime), ''];
  return ['', ''];
}

function thumbSpec(key) {
  const pal = palette();
  if (key === 'cpu') return { color: pal.cpu, series: [{ data: hist.cpu }], max: 100 };
  if (key === 'memory') return { color: pal.memory, series: [{ data: hist.mem }], max: 100 };
  if (key.startsWith('disk:')) {
    const h = hist.disks[key.slice(5)];
    const hasActive = h && h.active.some((v) => v != null);
    return { color: pal.disk, series: [{ data: h ? (hasActive ? h.active : h.use) : [] }], max: 100 };
  }
  if (key.startsWith('net:')) {
    const h = hist.net[key.slice(4)] || { rx: [], tx: [] };
    const max = niceMax(Math.max(0, ...h.rx.filter(Boolean), ...h.tx.filter(Boolean)) * 8, 100000) / 8;
    return { color: pal.net, series: [{ data: h.rx }, { data: h.tx, dashed: true, fill: false }], max };
  }
  if (key === 'gpu') return { color: pal.gpu, series: [{ data: hist.gpuLoad }], max: 100 };
  if (key === 'uptime') {
    const pts = uptimeHistory.slice(-POINTS).map((p) => p.h);
    return { color: pal.uptime, series: [{ data: pts }], max: niceMax(Math.max(1, ...pts) * 1.1, 1) };
  }
  return null;
}

function buildPerformance() {
  pageBody.innerHTML = `
    <div class="perf">
      <div class="perf-list" id="perfList"></div>
      <div class="perf-detail" id="perfDetail"></div>
    </div>`;
}

function renderPerfList() {
  const items = perfItems();
  const sig = items.map((i) => i.key + i.color).join('|');
  const list = $('perfList');
  if (!list) return;
  if (!items.some((i) => i.key === state.perfKey) && items.length) state.perfKey = items[0].key;
  if (sig !== perfListSig) {
    perfListSig = sig;
    list.innerHTML = items.map((it) => `
      <button class="perf-item${it.key === state.perfKey ? ' active' : ''}" data-key="${esc(it.key)}">
        <div class="perf-thumb" style="border-color:${it.color}"><canvas></canvas></div>
        <div class="perf-item-text">
          <span class="t">${esc(it.title)}</span>
          <span class="s" data-sub="0"></span>
          <span class="s" data-sub="1"></span>
        </div>
      </button>`).join('');
    list.querySelectorAll('.perf-item').forEach((el) => {
      el.addEventListener('click', () => {
        state.perfKey = el.dataset.key;
        state.cpuView = 'overall';
        list.querySelectorAll('.perf-item').forEach((x) => x.classList.toggle('active', x === el));
        perfDetailSig = null;
        renderPerfDetail();
      });
    });
  }
  list.querySelectorAll('.perf-item').forEach((el) => {
    const key = el.dataset.key;
    const subs = perfItemSubs(key);
    el.querySelector('[data-sub="0"]').textContent = subs[0];
    el.querySelector('[data-sub="1"]').textContent = subs[1];
    const spec = thumbSpec(key);
    if (spec) drawGraph(el.querySelector('canvas'), { ...spec, grid: false });
  });
}

function statBlock(id, label, legend) {
  const sw = legend ? `<span class="legend-swatch${legend.dashed ? ' dashed' : ''}" style="background:${legend.color};border-color:${legend.color}"></span>` : '';
  return `<div class="stat-block${legend ? ' legend-row' : ''}">${sw}<div><div class="lbl">${esc(label)}</div><div class="val" id="${id}">—</div></div></div>`;
}

function specsTable(rows) {
  return `<table class="perf-specs">${rows.map(([label, id]) => `<tr><td>${esc(label)}:</td><td id="${id}">—</td></tr>`).join('')}</table>`;
}

function graphBlock({ id, caption, captionRightId, captionRight = '', color, sub = false }) {
  return `<div class="graph-block">
    <div class="graph-caption"><span>${esc(caption)}</span><span id="${captionRightId || ''}">${esc(captionRight)}</span></div>
    <div class="graph-box ${sub ? 'graph-sub' : 'graph-main'}" style="border-color:${color}"><canvas id="${id}"></canvas></div>
    <div class="graph-foot"><span class="win-label">${windowLabel()}</span><span>0</span></div>
  </div>`;
}

function buildPerfDetail() {
  const s = state.stats;
  const pal = palette();
  const el = $('perfDetail');
  const key = state.perfKey;
  let html = '';

  if (key === 'cpu') {
    const n = s.cpu.perCore.length;
    const cols = Math.max(1, Math.ceil(Math.sqrt(n * 2)));
    const graph = state.cpuView === 'logical'
      ? `<div class="graph-block">
          <div class="graph-caption"><span>% Utilization over ${windowLabel()}</span><span>100%</span></div>
          <div class="core-grid" style="grid-template-columns:repeat(${cols},1fr)">
            ${s.cpu.perCore.map((_, i) => `<div class="graph-box" style="border-color:${pal.cpu}" title="CPU ${i}"><canvas id="core${i}"></canvas></div>`).join('')}
          </div>
        </div>`
      : graphBlock({ id: 'gMain', caption: '% Utilization', captionRight: '100%', color: pal.cpu });
    html = `
      <div class="perf-head"><h2>CPU</h2><span class="model">${esc(cpuModelName(s.cpu))}</span></div>
      <div id="graphArea">${graph}</div>
      <div class="perf-stats">
        <div class="perf-live">
          <div class="perf-live-row">${statBlock('vUtil', 'Utilization')}${statBlock('vSpeed', 'Speed')}${statBlock('vTemp', 'Temperature')}</div>
          <div class="perf-live-row">${statBlock('vProcs', 'Processes')}${statBlock('vThreads', 'Threads')}${statBlock('vHandles', 'Handles')}</div>
          <div class="perf-live-row">${statBlock('vUp', 'Up time')}</div>
        </div>
        ${specsTable([['Base speed', 'sBase'], ['Sockets', 'sSockets'], ['Cores', 'sCores'], ['Logical processors', 'sLogical'], ['Virtualization', 'sVirt'], ['L1 cache', 'sL1'], ['L2 cache', 'sL2'], ['L3 cache', 'sL3']])}
      </div>`;
  } else if (key === 'memory') {
    html = `
      <div class="perf-head"><h2>Memory</h2><span class="model">${fmtBytes(s.mem.total)}</span></div>
      ${graphBlock({ id: 'gMain', caption: 'Memory usage', captionRight: fmtBytes(s.mem.total), color: pal.memory })}
      <div class="graph-block">
        <div class="graph-caption"><span>Memory composition</span><span></span></div>
        <div class="mem-comp" id="memComp" style="border-color:${pal.memory}">
          <div id="mcUsed" style="background:${rgba(pal.memory, 0.35)};border-color:${pal.memory}" title="In use"></div>
          <div id="mcCached" style="background:${rgba(pal.memory, 0.13)};border-color:${pal.memory}" title="Cached (buffers/page cache)"></div>
          <div id="mcFree" title="Free"></div>
        </div>
      </div>
      <div class="perf-stats">
        <div class="perf-live">
          <div class="perf-live-row">${statBlock('vInUse', 'In use')}${statBlock('vAvail', 'Available')}</div>
          <div class="perf-live-row">${statBlock('vCached', 'Cached')}${statBlock('vFree', 'Free')}</div>
          <div class="perf-live-row">${statBlock('vSwap', 'Swap in use')}</div>
        </div>
        ${specsTable([['Speed', 'sMemSpeed'], ['Slots used', 'sSlots'], ['Form factor', 'sForm'], ['Type', 'sMemType'], ['Swap size', 'sSwapSize']])}
      </div>`;
  } else if (key.startsWith('disk:')) {
    const idx = s.disks.findIndex((d) => `disk:${d.mount}` === key);
    const d = s.disks[idx];
    const hasActive = d && d.activeTime != null;
    html = `
      <div class="perf-head"><h2>Disk ${idx} (${esc(d.mount)})</h2><span class="model">${esc(d.model || d.device || '')}</span></div>
      ${graphBlock({ id: 'gMain', caption: hasActive ? 'Active time' : 'Space used', captionRight: '100%', color: pal.disk })}
      ${graphBlock({ id: 'gSub', caption: 'Disk transfer rate', captionRightId: 'gSubMax', color: pal.disk, sub: true })}
      <div class="perf-stats">
        <div class="perf-live">
          <div class="perf-live-row">${statBlock('vActive', 'Active time')}${statBlock('vResp', 'Average response time')}</div>
          <div class="perf-live-row">${statBlock('vRead', 'Read speed', { color: pal.disk })}${statBlock('vWrite', 'Write speed', { color: pal.disk, dashed: true })}</div>
        </div>
        ${specsTable([['Capacity', 'sCap'], ['Used', 'sUsed'], ['System disk', 'sSys'], ['Type', 'sType'], ['Device', 'sDev']])}
      </div>`;
  } else if (key.startsWith('net:')) {
    const n = s.network.find((x) => `net:${x.iface}` === key);
    html = `
      <div class="perf-head"><h2>${esc(n.type)}</h2><span class="model">${esc(n.name)}</span></div>
      ${graphBlock({ id: 'gMain', caption: 'Throughput', captionRightId: 'gMainMax', color: pal.net })}
      <div class="perf-stats">
        <div class="perf-live">
          <div class="perf-live-row">${statBlock('vSend', 'Send', { color: pal.net, dashed: true })}${statBlock('vRecv', 'Receive', { color: pal.net })}</div>
        </div>
        ${specsTable([['Adapter name', 'sAdapter'], ['Connection type', 'sConn'], ['IPv4 address', 'sIp4'], ['IPv6 address', 'sIp6'], ['Link speed', 'sLink']])}
      </div>`;
  } else if (key === 'gpu') {
    const g = s.gpu;
    html = `
      <div class="perf-head"><h2>GPU 0</h2><span class="model">${esc(g.model)}</span></div>
      ${graphBlock({ id: 'gMain', caption: 'Utilization', captionRight: '100%', color: pal.gpu })}
      ${g.memTotalMB ? graphBlock({ id: 'gSub', caption: 'Dedicated GPU memory usage', captionRight: fmtBytes(g.memTotalMB * 1048576), color: pal.gpu, sub: true }) : ''}
      <div class="perf-stats">
        <div class="perf-live">
          <div class="perf-live-row">${statBlock('vGpuUtil', 'Utilization')}${statBlock('vGpuMem', 'Dedicated GPU memory')}</div>
          <div class="perf-live-row">${statBlock('vGpuTemp', 'GPU Temperature')}</div>
        </div>
        ${specsTable([['Vendor', 'sGpuVendor'], ['Driver version', 'sGpuDriver'], ['Fan speed', 'sGpuFan'], ['Power draw', 'sGpuPower']])}
      </div>`;
  } else if (key === 'uptime') {
    html = `
      <div class="perf-head"><h2>Up time</h2><span class="model">${esc(s.hostname || '')}</span></div>
      <div class="graph-block">
        <div class="graph-caption"><span>Hours since boot</span><span id="gMainMax"></span></div>
        <div class="graph-box graph-main" style="border-color:${pal.uptime}"><canvas id="gMain"></canvas></div>
        <div class="graph-foot"><span id="upSpan"></span><span>0</span></div>
      </div>
      <div class="perf-stats">
        <div class="perf-live">
          <div class="perf-live-row">${statBlock('vUpLong', 'Up time')}${statBlock('vSince', 'Running since')}</div>
        </div>
        ${specsTable([['Host name', 'sHost'], ['Operating system', 'sOs'], ['Kernel', 'sKernel'], ['History samples', 'sSamples']])}
      </div>`;
  }
  el.innerHTML = html;

  // Right-click the CPU graph to switch views, like Task Manager.
  const area = $('graphArea');
  if (area) {
    area.oncontextmenu = (e) => {
      e.preventDefault();
      openMenu(e.clientX, e.clientY, [
        { label: 'Change graph to', header: true },
        { label: 'Overall utilization', checked: state.cpuView === 'overall', action: () => { state.cpuView = 'overall'; perfDetailSig = null; renderPerfDetail(); } },
        { label: 'Logical processors', checked: state.cpuView === 'logical', action: () => { state.cpuView = 'logical'; perfDetailSig = null; renderPerfDetail(); } },
        '-',
        { label: 'Copy', action: () => copyText(perfSummaryText()) }
      ]);
    };
  }
}

// systeminformation splits "12th Gen Intel(R) Core(TM) i5-12400F" into
// manufacturer "Intel" + brand "Gen Intel® Core™ i5-12400F"; avoid
// printing the vendor twice or a dangling "Gen".
function cpuModelName(cpu) {
  const brand = (cpu.brand || '').replace(/^Gen\s+/, '');
  if (!brand) return cpu.manufacturer || '';
  return cpu.manufacturer && !brand.toLowerCase().includes(cpu.manufacturer.toLowerCase())
    ? `${cpu.manufacturer} ${brand}`
    : brand;
}

function setText(id, v) {
  const el = $(id);
  if (el && el.textContent !== String(v)) el.textContent = v;
}

function updatePerfDetail() {
  const s = state.stats;
  const pal = palette();
  const key = state.perfKey;

  document.querySelectorAll('#perfDetail .win-label').forEach((el) => { el.textContent = windowLabel(); });

  if (key === 'cpu') {
    if (state.cpuView === 'logical') {
      s.cpu.perCore.forEach((_, i) => drawGraph($(`core${i}`), { color: pal.cpu, series: [{ data: hist.perCore[i] || [] }], max: 100 }));
    } else {
      drawGraph($('gMain'), { color: pal.cpu, series: [{ data: hist.cpu }], max: 100 });
    }
    const c = s.cpu;
    setText('vUtil', `${Math.round(c.loadPercent)}%`);
    setText('vSpeed', c.speedGHz ? `${c.speedGHz.toFixed(2)} GHz` : 'n/a');
    setText('vTemp', c.tempMain > 0 ? `${Math.round(c.tempMain)} °C` : 'n/a');
    setText('vProcs', c.processCount != null ? c.processCount : 'n/a');
    setText('vThreads', c.threadCount != null ? c.threadCount.toLocaleString('en-US') : 'n/a');
    setText('vHandles', c.handleCount != null ? c.handleCount.toLocaleString('en-US') : 'n/a');
    setText('vUp', fmtUptime(s.uptime));
    setText('sBase', c.baseSpeedGHz ? `${c.baseSpeedGHz.toFixed(2)} GHz` : 'n/a');
    setText('sSockets', c.sockets || 1);
    setText('sCores', c.cores);
    setText('sLogical', c.threads);
    setText('sVirt', c.virtualization ? 'Enabled' : 'Not detected');
    // systeminformation reports cache sizes in bytes on Linux but some
    // platforms give KB; nothing real is under 4 KB, so treat that as KB.
    const cache = c.cache || {};
    const bytes = (v) => (v && v < 4096 ? v * 1024 : v || 0);
    const l1 = bytes(cache.l1d) + bytes(cache.l1i);
    setText('sL1', l1 ? fmtBytes(l1) : 'n/a');
    setText('sL2', cache.l2 ? fmtBytes(bytes(cache.l2)) : 'n/a');
    setText('sL3', cache.l3 ? fmtBytes(bytes(cache.l3)) : 'n/a');
  } else if (key === 'memory') {
    drawGraph($('gMain'), { color: pal.memory, series: [{ data: hist.mem }], max: 100 });
    const m = s.mem;
    const cached = Math.min(m.cached || 0, Math.max(0, m.total - m.used));
    const pct = (v) => `${((v / m.total) * 100).toFixed(2)}%`;
    const used = $('mcUsed');
    if (used) {
      used.style.width = pct(m.used);
      $('mcCached').style.width = pct(cached);
      $('mcFree').style.width = pct(Math.max(0, m.total - m.used - cached));
    }
    setText('vInUse', fmtBytes(m.used));
    setText('vAvail', fmtBytes(m.available));
    setText('vCached', fmtBytes(m.cached));
    setText('vFree', fmtBytes(m.free));
    setText('vSwap', m.swapTotal > 0 ? `${fmtBytes(m.swapUsed)}/${fmtBytes(m.swapTotal)}` : 'No swap');
    setText('sMemSpeed', m.speedMHz ? `${m.speedMHz} MT/s` : 'n/a');
    setText('sSlots', m.slotsUsed ? `${m.slotsUsed} of ${m.slotsTotal}` : 'n/a');
    setText('sForm', m.formFactor || 'n/a');
    setText('sMemType', m.memType || 'n/a');
    setText('sSwapSize', m.swapTotal > 0 ? fmtBytes(m.swapTotal) : 'None');
  } else if (key.startsWith('disk:')) {
    const mount = key.slice(5);
    const d = s.disks.find((x) => x.mount === mount);
    const h = hist.disks[mount];
    if (!d || !h) return;
    const hasActive = d.activeTime != null;
    drawGraph($('gMain'), { color: pal.disk, series: [{ data: hasActive ? h.active : h.use }], max: 100 });
    const rateMax = niceMax(Math.max(0, ...h.read.filter(Boolean), ...h.write.filter(Boolean)), 100 * 1024);
    setText('gSubMax', fmtRate(rateMax));
    drawGraph($('gSub'), { color: pal.disk, series: [{ data: h.read }, { data: h.write, dashed: true, fill: false }], max: rateMax });
    setText('vActive', hasActive ? `${Math.round(d.activeTime)}%` : 'n/a');
    setText('vResp', d.avgResponseMs != null ? `${d.avgResponseMs} ms` : 'n/a');
    setText('vRead', fmtRate(d.readSec));
    setText('vWrite', fmtRate(d.writeSec));
    setText('sCap', fmtBytes(d.size));
    setText('sUsed', `${fmtBytes(d.used)} (${Math.round(d.usePercent)}%)`);
    setText('sSys', 'Yes');
    setText('sType', d.type || 'n/a');
    setText('sDev', d.device ? `/dev/${d.device}` : 'n/a');
  } else if (key.startsWith('net:')) {
    const iface = key.slice(4);
    const n = s.network.find((x) => x.iface === iface);
    const h = hist.net[iface];
    if (!n || !h) return;
    const maxBits = niceMax(Math.max(0, ...h.rx.filter(Boolean), ...h.tx.filter(Boolean)) * 8, 100000);
    setText('gMainMax', fmtBits(maxBits / 8));
    drawGraph($('gMain'), { color: pal.net, series: [{ data: h.rx }, { data: h.tx, dashed: true, fill: false }], max: maxBits / 8 });
    setText('vSend', fmtBits(n.txSec));
    setText('vRecv', fmtBits(n.rxSec));
    setText('sAdapter', n.iface);
    setText('sConn', n.type);
    setText('sIp4', n.ipv4 || 'n/a');
    setText('sIp6', n.ipv6 || 'n/a');
    setText('sLink', n.speedMbps ? (n.speedMbps >= 1000 ? `${n.speedMbps / 1000} Gbps` : `${n.speedMbps} Mbps`) : 'n/a');
  } else if (key === 'gpu' && s.gpu) {
    const g = s.gpu;
    drawGraph($('gMain'), { color: pal.gpu, series: [{ data: hist.gpuLoad }], max: 100 });
    if (g.memTotalMB) drawGraph($('gSub'), { color: pal.gpu, series: [{ data: hist.gpuMem }], max: g.memTotalMB });
    setText('vGpuUtil', g.loadPercent != null ? `${Math.round(g.loadPercent)}%` : 'n/a');
    setText('vGpuMem', g.memTotalMB ? `${fmtBytes((g.memUsedMB || 0) * 1048576)}/${fmtBytes(g.memTotalMB * 1048576)}` : 'n/a');
    setText('vGpuTemp', g.tempC != null ? `${Math.round(g.tempC)} °C` : 'n/a');
    setText('sGpuVendor', g.vendor || 'n/a');
    setText('sGpuDriver', g.driverVersion || 'n/a');
    setText('sGpuFan', g.fanPercent != null ? `${g.fanPercent}%` : 'n/a');
    setText('sGpuPower', g.powerDraw != null ? `${g.powerDraw.toFixed(1)} W` : 'n/a');
  } else if (key === 'uptime') {
    const pts = uptimeHistory.map((p) => p.h).concat([s.uptime / 3600]);
    const max = niceMax(Math.max(1, ...pts) * 1.1, 1);
    setText('gMainMax', `${max.toLocaleString('en-US')} h`);
    drawGraph($('gMain'), { color: pal.uptime, series: [{ data: pts }], max, fitAll: true });
    const first = uptimeHistory[0];
    setText('upSpan', first ? `${fmtDuration((Date.now() - first.t) / 1000)} of history (kept in this browser)` : 'History builds up while this page is open');
    setText('vUpLong', fmtUptime(s.uptime));
    setText('vSince', new Date(Date.now() - s.uptime * 1000).toLocaleString());
    setText('sHost', s.hostname || 'n/a');
    setText('sOs', s.platform || 'n/a');
    setText('sKernel', s.kernel || 'n/a');
    setText('sSamples', uptimeHistory.length.toLocaleString('en-US'));
  }
}

function renderPerfDetail() {
  if (!state.stats || !$('perfDetail')) return;
  const sig = `${state.perfKey}:${state.cpuView}:${effectiveTheme()}:${state.stats.cpu.perCore.length}`;
  if (sig !== perfDetailSig) {
    perfDetailSig = sig;
    buildPerfDetail();
  }
  updatePerfDetail();
}

function perfSummaryText() {
  const s = state.stats;
  if (!s) return '';
  const lines = [`${s.hostname} - ${s.platform}`, `Up time: ${fmtUptime(s.uptime)}`, ''];
  lines.push(`CPU: ${cpuModelName(s.cpu)}`);
  lines.push(`  Utilization ${Math.round(s.cpu.loadPercent)}%, speed ${s.cpu.speedGHz ? s.cpu.speedGHz.toFixed(2) + ' GHz' : 'n/a'}, ${s.cpu.cores} cores / ${s.cpu.threads} logical`);
  lines.push(`Memory: ${fmtBytes(s.mem.used)} / ${fmtBytes(s.mem.total)} (${Math.round(s.mem.usePercent)}%)`);
  s.disks.forEach((d, i) => lines.push(`Disk ${i} (${d.mount}): ${fmtBytes(d.used)} / ${fmtBytes(d.size)}${d.activeTime != null ? `, active ${Math.round(d.activeTime)}%` : ''}`));
  s.network.forEach((n) => lines.push(`${n.type} (${n.iface}): send ${fmtBits(n.txSec)}, receive ${fmtBits(n.rxSec)}`));
  if (s.gpu) lines.push(`GPU: ${s.gpu.model}, ${s.gpu.loadPercent != null ? Math.round(s.gpu.loadPercent) + '%' : 'n/a'}${s.gpu.tempC != null ? `, ${Math.round(s.gpu.tempC)} °C` : ''}`);
  return lines.join('\n');
}

// =====================================================================
// Settings page
// =====================================================================

function buildSettings() {
  const opt = (value, label, current) => `<option value="${value}"${value === current ? ' selected' : ''}>${label}</option>`;
  pageBody.innerHTML = `
    <div class="settings">
      <h3>General</h3>
      <div class="setting-card">
        <div><div class="st">Real time update speed</div><div class="sd">How often data is read from the server</div></div>
        <select class="select" id="setSpeed">
          ${opt('high', 'High (1 s)', settings.speed)}
          ${opt('normal', 'Normal (2 s)', settings.speed)}
          ${opt('low', 'Low (4 s)', settings.speed)}
          ${opt('paused', 'Paused', settings.speed)}
        </select>
      </div>
      <div class="setting-card">
        <div><div class="st">Default start page</div><div class="sd">The page shown when Task Manager opens</div></div>
        <select class="select" id="setStart">
          ${['processes', 'performance', 'users', 'details', 'services'].map((p) => opt(p, PAGE_TITLES[p], settings.startPage)).join('')}
        </select>
      </div>
      <div class="setting-card">
        <div><div class="st">App theme</div><div class="sd">Choose light or dark, or follow your device</div></div>
        <select class="select" id="setTheme">
          ${opt('light', 'Light', settings.theme)}
          ${opt('dark', 'Dark', settings.theme)}
          ${opt('system', 'Use system setting', settings.theme)}
        </select>
      </div>
      <div class="setting-card">
        <div><div class="st">Group processes by name</div><div class="sd">Combine processes with the same name into one expandable row</div></div>
        <button class="toggle${settings.groupByName ? ' on' : ''}" id="setGroup" aria-label="Group processes by name"></button>
      </div>

      <h3>History</h3>
      <div class="setting-card">
        <div><div class="st">Up time history</div><div class="sd" id="upHistInfo"></div></div>
        <button class="btn" id="clearUptime">Clear</button>
      </div>

      <h3>Account</h3>
      <div class="setting-card">
        <div><div class="st" id="acctName">Signed in</div><div class="sd">Discord sign-in. Access is limited to the allowed account IDs in .env.</div></div>
        <button class="btn" id="logoutBtn">Sign out</button>
      </div>

      <h3>About</h3>
      <div class="setting-card">
        <div><div class="st">Server View (Web Task Manager)</div><div class="sd" id="aboutInfo">Read-only: nothing on the server can be changed from this page.</div></div>
      </div>
    </div>`;

  $('setSpeed').onchange = (e) => { settings.speed = e.target.value; saveSettings(); schedule(0); };
  $('setStart').onchange = (e) => { settings.startPage = e.target.value; saveSettings(); };
  $('setTheme').onchange = (e) => { settings.theme = e.target.value; saveSettings(); applyTheme(); };
  $('setGroup').onclick = (e) => {
    settings.groupByName = !settings.groupByName;
    e.currentTarget.classList.toggle('on', settings.groupByName);
    saveSettings();
  };
  $('clearUptime').onclick = () => {
    uptimeHistory = [];
    try { localStorage.removeItem(UPTIME_STORAGE_KEY); } catch { /* ignore */ }
    renderSettings();
  };
  $('logoutBtn').onclick = async () => {
    await fetch('/auth/logout', { method: 'POST' });
    location.href = '/login.html';
  };
}

function renderSettings() {
  setText('upHistInfo', `${uptimeHistory.length.toLocaleString('en-US')} samples stored in this browser (one per minute while open)`);
  if (state.user) setText('acctName', `Signed in as ${state.user.username}`);
  if (state.stats) setText('aboutInfo', `${state.stats.hostname} · ${state.stats.platform} · read-only, nothing on the server can be changed from this page.`);
}

// =====================================================================
// Page building / rendering
// =====================================================================

function buildPage() {
  renderCmdbar();
  closeMenu();
  if (state.page === 'processes') { buildTable('processes', PROC_COLS); bindRowEvents(procMenu); }
  else if (state.page === 'details') { buildTable('details', DETAIL_COLS); bindRowEvents(procMenu); }
  else if (state.page === 'users') { buildTable('users', USER_COLS); bindRowEvents(procMenu); }
  else if (state.page === 'services') { buildTable('services', SERVICE_COLS); bindRowEvents(serviceMenu); }
  else if (state.page === 'performance') buildPerformance();
  else if (state.page === 'settings') buildSettings();
}

function renderPage() {
  if (state.page === 'processes') renderProcesses();
  else if (state.page === 'details') renderDetails();
  else if (state.page === 'users') renderUsers();
  else if (state.page === 'services') renderServices();
  else if (state.page === 'performance') { if (state.stats) { renderPerfList(); renderPerfDetail(); } }
  else if (state.page === 'settings') renderSettings();
}

function redrawGraphs() {
  if (state.page === 'performance' && state.stats) {
    renderPerfList();
    updatePerfDetail();
  }
}

window.addEventListener('resize', () => {
  clearTimeout(redrawGraphs.t);
  redrawGraphs.t = setTimeout(redrawGraphs, 60);
});

if (window.matchMedia) {
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if (settings.theme === 'system') applyTheme();
  });
}

// Theme change: palette colours are baked into the built DOM, so rebuild.
new MutationObserver(() => {
  perfListSig = null;
  perfDetailSig = null;
  renderPage();
}).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

// =====================================================================
// Polling
// =====================================================================

let timer = null;
let inFlight = false;

function schedule(delay) {
  clearTimeout(timer);
  timer = setTimeout(tick, delay);
}

function handle401(res) {
  if (res.status === 401) {
    location.href = `/login.html?returnTo=${encodeURIComponent(location.pathname)}`;
    return true;
  }
  return false;
}

function setOnline(ok) {
  const el = $('connStatus');
  el.classList.toggle('online', ok);
  el.title = ok ? 'Connected' : 'Connection lost - retrying';
}

function ingestStats(s) {
  state.stats = s;
  tickCount++;

  push(hist.cpu, s.cpu.loadPercent);
  push(hist.mem, s.mem.usePercent);
  if (hist.perCore.length !== s.cpu.perCore.length) hist.perCore = s.cpu.perCore.map(() => []);
  s.cpu.perCore.forEach((v, i) => push(hist.perCore[i], v));

  s.disks.forEach((d) => {
    const h = hist.disks[d.mount] || (hist.disks[d.mount] = { active: [], read: [], write: [], use: [] });
    push(h.active, d.activeTime);
    push(h.read, d.readSec);
    push(h.write, d.writeSec);
    push(h.use, d.usePercent);
  });
  s.network.forEach((n) => {
    const h = hist.net[n.iface] || (hist.net[n.iface] = { rx: [], tx: [] });
    push(h.rx, n.rxSec);
    push(h.tx, n.txSec);
  });
  push(hist.gpuLoad, s.gpu && s.gpu.loadPercent != null ? s.gpu.loadPercent : null);
  push(hist.gpuMem, s.gpu && s.gpu.memUsedMB != null ? s.gpu.memUsedMB : null);
  recordUptimeSample(s.uptime);

  const chip = $('hostChip');
  chip.textContent = s.hostname || '';
  chip.title = `${s.hostname} · ${s.platform}`;
  document.title = `Task Manager - ${s.hostname}`;
}

async function tick() {
  if (inFlight) return;
  inFlight = true;
  try {
    const wantProcs = ['processes', 'details', 'users'].includes(state.page);
    const requests = [fetch('/api/stats')];
    if (wantProcs) requests.push(fetch('/api/processes'));
    if (state.page === 'services') requests.push(fetch('/api/services'));
    if (state.page === 'users') requests.push(fetch('/api/users'));
    const responses = await Promise.all(requests);
    if (responses.some(handle401)) return;
    if (!responses[0].ok) throw new Error(`stats: ${responses[0].status}`);

    ingestStats(await responses[0].json());
    let i = 1;
    if (wantProcs) { const r = responses[i++]; if (r.ok) state.procs = await r.json(); }
    if (state.page === 'services') { const r = responses[i++]; if (r.ok) state.services = await r.json(); }
    if (state.page === 'users') { const r = responses[i++]; if (r.ok) state.sessions = (await r.json()).sessions || []; }

    setOnline(true);
    renderPage();
  } catch (err) {
    setOnline(false);
    console.error(err);
  } finally {
    inFlight = false;
    const ms = SPEEDS[settings.speed];
    if (ms) schedule(ms);
  }
}

async function loadUser() {
  try {
    const res = await fetch('/auth/me');
    if (!res.ok) return;
    state.user = await res.json();
    setText('userName', state.user.username);
    if (state.page === 'settings') renderSettings();
  } catch {
    /* ignore */
  }
}

// =====================================================================
// Start
// =====================================================================

applyTheme();
$('app').classList.toggle('rail-collapsed', settings.railCollapsed);
loadUser();
goTo(PAGE_TITLES[state.page] ? state.page : 'processes');
