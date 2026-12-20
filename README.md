# Web Task Manager

A read-only server monitor that looks and behaves like the Windows 11 Task Manager, in the browser. It is meant for watching a Linux (Ubuntu Server) box from any device on the LAN.

- **Processes**: every process, grouped by name (expandable), split into user and system (root) processes. CPU and memory cells are heat-mapped like in Task Manager, the column headers show totals, and you can sort by any column.
- **Performance**: CPU, Memory, Disk, Ethernet/Wi-Fi, GPU and Up time, each with a live thumbnail graph. The detail view uses Task Manager's grid graph and stat layout: utilization, speed, temperature, processes, threads, handles, cache sizes; disk **active time**, response time and read/write speed from `/proc/diskstats`; network send/receive with adapter info; GPU load, VRAM, temperature and power. Right-click the CPU graph to switch to **Logical processors**.
- **Users**: CPU, memory and process count per Linux user, with login sessions from `who`.
- **Details**: a flat process list with PID, status, user, priority and command line.
- **Services**: systemd services (status, PID, description). Only available when running natively, because the Docker image has no `systemctl`.
- **Settings**: update speed (1 s / 2 s / 4 s / paused), start page, dark/light/system theme, and sign-out.

The search box (Ctrl+F) filters by name, user, PID or command line. Right-click a row to copy its name, PID or command line, or to jump to Details. Nothing can be killed or changed from the page.

Up time history is kept in the browser (`localStorage`), one sample per minute, so the long-term graph survives reloads. It drops back to the bottom only on an actual restart.

Signing in with Discord is required first — see **Discord login setup** below. This is meant to be run on a trusted local network only; login is an extra safety net, not a reason to expose it to the internet.

## Discord login setup

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) → **New Application** (or reuse one you have).
2. Open **OAuth2** in the left sidebar. Copy the **Client ID** and **Client Secret**.
3. Under **Redirects**, click **Add Redirect** and add exactly:
   ```
   http://YOUR-SERVER-LAN-IP:8642/auth/discord/callback
   ```
   (must match byte-for-byte what's in `.env`, including `http://` and the port) — save.
4. Get your Discord user ID: in Discord, **User Settings → Advanced → Developer Mode** (toggle on), then right-click your own profile/avatar → **Copy User ID**.
5. Copy `.env.example` to `.env` and fill in:
   ```
   DISCORD_CLIENT_ID=your-application-id
   DISCORD_CLIENT_SECRET=your-client-secret
   DISCORD_REDIRECT_URI=http://YOUR-SERVER-LAN-IP:8642/auth/discord/callback
   ALLOWED_DISCORD_IDS=123456789012345678
   ```
   `ALLOWED_DISCORD_IDS` is a comma-separated allow-list of Discord user IDs — anyone signing in with a Discord account not on this list is rejected even though Discord itself authenticated them.
6. Start the server (`npm start`, or `docker compose up -d --build`) and open the dashboard — you'll land on `/login.html`.

The session is a signed, httpOnly cookie (no server-side session store needed); its signing key is auto-generated into `data/session-secret.txt` on first run if `SESSION_SECRET` isn't set in `.env`, so sessions survive restarts.

## Requirements on the Ubuntu Server host

```bash
sudo apt update
sudo apt install -y lm-sensors
sudo sensors-detect --auto   # detects and loads the sensor module (e.g. nct6775 on Gigabyte boards)
sensors                      # check that CPU temperature shows up
```

If `sensors` shows nothing, load the module manually and persist it:

```bash
sudo modprobe nct6775
echo nct6775 | sudo tee -a /etc/modules
```

## Running natively (no Docker)

```bash
# requires Node.js 18+
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs

cd server-view
npm install
npm start
```

The dashboard will be available at `http://SERVER-IP:8642`.

### As a systemd service (optional)

```ini
# /etc/systemd/system/server-view.service
[Unit]
Description=Web Task Manager dashboard
After=network.target

[Service]
WorkingDirectory=/opt/server-view
ExecStart=/usr/bin/node server.js
Restart=on-failure
User=root

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now server-view
```

## Running with Docker (docker compose)

```bash
docker compose up -d --build
```

`/proc` and `/sys` are bind-mounted read-only so the dashboard reads the host's real CPU/RAM/temperature data instead of the container's own isolated view, and `uts: host` makes it report the host's actual hostname instead of the container's auto-generated one. None of this requires `privileged` or `pid: host` — it doesn't run any commands against the host, it only reads already-exposed files.

`lm-sensors` must still be installed and configured on the host (see above) — the container only reads what the kernel already exposes under `/sys/class/hwmon`.

### GPU tab (NVIDIA)

The GPU tab (temperature/load/VRAM) needs the host's NVIDIA GPU passed through to the container:

```bash
# on the Ubuntu Server host, with the NVIDIA driver already installed (nvidia-smi works)
distribution=$(. /etc/os-release; echo $ID$VERSION_ID)
curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
curl -s -L https://nvidia.github.io/libnvidia-container/$distribution/libnvidia-container.list | \
  sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | \
  sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
sudo apt update && sudo apt install -y nvidia-container-toolkit
sudo nvidia-ctk runtime configure --runtime=docker
sudo systemctl restart docker
```

Then `docker compose up -d --build` as usual — `docker-compose.yml` already requests the GPU device. Without the driver + toolkit on the host, that request is simply ignored and the GPU tab stays hidden, same as before.

AMD/Intel GPUs don't need any of this: their temperature is read straight from `/sys/class/hwmon` (already bind-mounted), no container toolkit involved.

## Project layout

- `server.js` — Express app + HTTP server (stats API, auth routes)
- `lib/auth.js` — Discord OAuth2 code exchange, signed session cookies, the `requireAuth` gate
- `public/` — static frontend (vanilla JS, graphs drawn on plain `<canvas>`, no external libraries)
- `Dockerfile`, `docker-compose.yml` — containerization
- `.env` (not committed — copy from `.env.example`) — Discord client ID/secret/redirect URI, allowed Discord user IDs, optional session secret
