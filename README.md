# Paseo 에이전트허브 (Paseo Agent Hub)

A self-hosted web dashboard that collects agents from several [Paseo](https://paseo.sh) daemons into one place.

The hub server connects to each Paseo daemon with the Paseo SDK, keeps a live list of agents and workspaces, and pushes changes to browsers over a WebSocket. Browsers only talk to the hub. Daemon passwords stay on the hub server and are never sent to the browser.

The UI is in Korean.

## Features

- **Card dashboard** with two views:
  - **My groups**: create your own groups and map agents into them by drag and drop or a picker. Mapping a whole workspace sends every agent in it, including future ones, to that group.
  - **Workspaces**: project → workspace (worktrees nested) → agent → sub-agent.
- **Split panes**: click a card to open it on the right. Drag a card or a pane header onto a pane: an edge splits that pane left, right, above, or below; the middle swaps or replaces it. Drag the gaps between panes to resize (double-click to even out). The layout lives in the URL. Up to six agents. Each pane has a live timeline with grouped tool calls, permission prompts (allow/deny), and a composer that accepts pasted or dropped images.
- **Model**: click the model name in an agent's header to switch its model or thinking level.
- **Files**: the folder icon in a pane opens the agent's working folder beside the chat: browse, preview text (with line numbers) and images, copy, or download. Access stays inside that folder.
- **Pane toolbar**: memo, terminal, and a ⋯ menu for mode, stop, and archive. Double-click a title to rename the agent.
- **Permissions**: answer tool requests from the card or the pane, deny with a message (and optionally stop the turn), or apply the provider's own "always allow" suggestion. The pane header shows the permission mode; click it to switch.
- **Questions**: when an agent asks a question with choices (for example Claude's AskUserQuestion), the hub shows the choices, single or multiple, with a free-text answer.
- **Host management**: each host shows its Paseo version, uptime, and installed providers; check for and run provider updates, update Paseo, or restart the daemon.
- **Settings**: theme, text size, how many cards a group box shows, last-message preview, which alerts to send, and defaults for new agents.
- **Hub auto-approve rules** (off until you add one): allow a tool, or shell commands that start with a given prefix, for one agent, a group, or everything. Plans, questions, and mode changes are never auto-approved, and shell rules skip any command with `; & | $ > <`, backticks, or parentheses. Rules and a log of what they approved are on the Hosts page.
- **Memos**: attach a note to any agent. It shows on the card and in the pane, and search matches it.
- **Search**: `Ctrl K` / `⌘K` finds agents by title, path, memo, or recent conversation text.
- **Multi-select**: 선택 (Select) in the list toolbar, or Ctrl/⌘-click cards, then move them to a group or archive them together.
- **Push notifications**: turn them on from the sidebar to get an alert when an agent asks for permission, needs attention, finishes, or fails. On iPhone this works after adding the hub to the home screen.
- **Backup**: download or restore hosts, groups, memos, and notification subscriptions from the Hosts page. Optional daily backups to a directory or an S3-compatible bucket, encrypted with `HUB_ENCRYPTION_KEY` when it is set.
- **Usage**: plan limits per provider (session, weekly, premium requests) as reported by each daemon.
- **Groups**: drag a group header to reorder, `+` on a group creates an agent in it. Double-click a workspace name to rename it.
- **New agent**: choose host, workspace or folder, provider, model, mode, and thinking level.
- **Terminal panel** for an agent's workspace (line input with periodic capture; full-screen TUIs are not supported).
- **Hosts**: add Paseo daemons the same way the Paseo app does (direct host/port with a password prompt, or a pairing link). Disable, rename, or remove them later.
- Light and dark themes; phone-friendly layout; can be added to the home screen.

### Keyboard

| Key | Action |
|---|---|
| `Ctrl K` / `⌘K` | Find and open an agent (`Shift+Enter` adds a pane) |
| `Esc` | Close the last pane, or leave select mode |
| `Alt 1`–`6` | Focus that pane's message box |
| `/` | Focus the list search |
| `?` | Show shortcuts |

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
| `HUB_BACKUP_DIR` | unset | Write a daily JSON backup here (hosts with passwords, groups, memos). Keep the directory private. |
| `HUB_BACKUP_S3_BUCKET` | unset | Also upload the daily backup to an S3-compatible bucket (AWS S3, OCI Object Storage, MinIO, R2). Set `HUB_BACKUP_S3_ACCESS_KEY` and `HUB_BACKUP_S3_SECRET_KEY`, and for non-AWS stores `HUB_BACKUP_S3_ENDPOINT` and `HUB_BACKUP_S3_REGION`. Objects go under `HUB_BACKUP_S3_PREFIX` (default `agent-hub/`). |
| `HUB_BACKUP_KEEP` | `14` | Number of daily backups to keep in each target |

## Security

- **Access token.** The browser sends the token once and gets back an HttpOnly, SameSite=Lax session cookie that is signed and expires. The cookie is marked Secure when the request arrived over HTTPS. Changing the token logs everyone out. Scripts can send `Authorization: Bearer <token>` instead. Login attempts are limited to 10 per minute per client address.
- **The hub can control your agents.** Anyone with the token can read timelines, send prompts, approve tool calls, and open terminals on every connected daemon. Treat the token like a root password. Serve the hub over HTTPS, and do not expose it to the internet without another layer in front, such as a VPN or an authenticating reverse proxy.
- **Behind a reverse proxy**, set `HUB_TRUST_PROXY` to the proxy's address. Then the rate limit uses the real client address and the cookie gets the Secure flag. The proxy must allow WebSocket upgrades on `/api/ws`.
- Push notifications use Web Push with VAPID keys the hub generates and stores. The notification text includes the agent title and the start of its last message; it passes through the browser vendor's push service, encrypted end to end.
- Downloaded backups contain daemon passwords in plain text. Store them like the token. Scheduled backups are encrypted when `HUB_ENCRYPTION_KEY` is set; restoring one needs the same key.
- Images you send are kept by the hub as small previews (up to 300 messages), because Paseo does not store inline images in the timeline.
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
npm test
```

## License

MIT
