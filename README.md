# Paseo 에이전트허브 (Paseo Agent Hub)

A self-hosted web dashboard that collects agents from several [Paseo](https://paseo.sh) daemons into one place.

The hub server connects to each Paseo daemon with the Paseo SDK, keeps a live list of agents and workspaces, and pushes changes to browsers over a WebSocket. Browsers only talk to the hub. Daemon passwords stay on the hub server and are never sent to the browser.

The UI is in Korean.

## Features

- **Card dashboard** with two views:
  - **My groups**: create your own groups and map agents into them by drag and drop or a picker. Mapping a whole workspace sends every agent in it, including future ones, to that group.
  - **Workspaces**: project → workspace (worktrees nested) → agent → sub-agent.
- **Agent page**: live timeline with tool calls, permission prompts (allow/deny), message composer, archive.
- **New agent**: choose host, workspace or folder, provider, model, mode, and thinking level.
- **Terminal panel** for an agent's workspace (line input with periodic capture; full-screen TUIs are not supported).
- **Hosts**: add Paseo daemons the same way the Paseo app does (direct host/port with a password prompt, or a pairing link). Disable, rename, or remove them later.
- Phone-friendly layout; can be added to the home screen.

## Quick start

Requirements: Node.js 22 or newer, and network access from the hub to your Paseo daemons.

```sh
npm ci
npm run build
HUB_DATA_DIR=./data npm start
```

On first start the hub generates an access token, prints it once, and saves it to `./data/token`. Open `http://localhost:8787`, enter the token, then go to **호스트** (Hosts) and add a Paseo daemon.

## Configuration

All settings are environment variables.

| Variable | Default | Description |
|---|---|---|
| `HUB_HOST` | `0.0.0.0` | Listen address |
| `HUB_PORT` | `8787` | Listen port |
| `HUB_DATA_DIR` | `./data` | Saved hosts, groups, and the generated token (file storage) |
| `HUB_DATABASE_URL` | unset | Store state in MySQL (`mysql://user:pass@host:3306/db?ssl=true`) or PostgreSQL (`postgres://…`) instead of files. One table, `agent_hub_kv`, is created automatically. |
| `HUB_ORACLE_CONNECT_STRING` | unset | Store state in Oracle (for example an Autonomous Database TNS alias such as `mydb_low`). Also set `HUB_ORACLE_USER`, `HUB_ORACLE_PASSWORD`, and for mTLS `HUB_ORACLE_WALLET_DIR` (directory with `ewallet.pem` and `tnsnames.ora`) and `HUB_ORACLE_WALLET_PASSWORD`. |
| `HUB_ORACLE_KEEPALIVE_HOURS` | `6` | The hub writes a small keepalive row this often, so an Always Free Autonomous Database never reaches its 7-day idle stop. |
| `HUB_ENCRYPTION_KEY` | unset | Encrypts stored state (AES-256-GCM), including daemon passwords. Recommended with a database. Changing it makes existing data unreadable. |
| `HUB_WEB_DIR` | `./dist-web` | Built frontend |
| `HUB_TOKEN` | generated | Access token (at least 16 characters) |
| `HUB_SESSION_DAYS` | `30` | Login session lifetime |
| `HUB_TRUST_PROXY` | off | Reverse proxy to trust: address or CIDR list, hop count, or `true` |

## Security

- **Access token.** The browser sends the token once and gets back an HttpOnly, SameSite=Lax session cookie that is signed and expires. The cookie is marked Secure when the request arrived over HTTPS. Changing the token logs everyone out. Scripts can send `Authorization: Bearer <token>` instead. Login attempts are limited to 10 per minute per client address.
- **The hub can control your agents.** Anyone with the token can read timelines, send prompts, approve tool calls, and open terminals on every connected daemon. Treat the token like a root password. Serve the hub over HTTPS, and do not expose it to the internet without another layer in front, such as a VPN or an authenticating reverse proxy.
- **Behind a reverse proxy**, set `HUB_TRUST_PROXY` to the proxy's address. Then the rate limit uses the real client address and the cookie gets the Secure flag. The proxy must allow WebSocket upgrades on `/api/ws`.
- Saved hosts, including daemon passwords, are stored in `$HUB_DATA_DIR/hosts.json` with mode 0600, or in the database. Set `HUB_ENCRYPTION_KEY` to encrypt them at rest.
- Daemons on other networks can be added with a Paseo pairing link; the hub then connects through the Paseo relay and needs only outbound internet access.

## Running as a service

`deploy/agent-hub-web.service` is a systemd unit that runs the hub as the `agenthub` user from `/opt/agent-hub-web`, with state in `/var/lib/agent-hub` and settings in `/etc/agent-hub-web/env` (see `deploy/env.example`).

```sh
sudo useradd --system --home /var/lib/agent-hub --shell /usr/sbin/nologin agenthub
sudo mkdir -p /opt/agent-hub-web /etc/agent-hub-web
# copy dist-web, dist-server, package.json, package-lock.json into /opt/agent-hub-web
cd /opt/agent-hub-web && sudo npm ci --omit=dev
sudo cp deploy/env.example /etc/agent-hub-web/env
sudo chown root:agenthub /etc/agent-hub-web/env && sudo chmod 640 /etc/agent-hub-web/env
sudo cp deploy/agent-hub-web.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now agent-hub-web
sudo journalctl -u agent-hub-web | grep -A2 "access token"
```

## Development

```sh
npm install
HUB_PORT=7070 HUB_DATA_DIR=/tmp/hub-data npx tsx watch server/index.ts   # API on :7070
npx vite                                                                 # UI on :5173, proxies /api
npm run typecheck
```

## License

MIT
