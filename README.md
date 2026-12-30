# Paseo 에이전트허브 (Paseo Agent Hub)

[![CI](https://github.com/tkfka1/paseo-agent-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/tkfka1/paseo-agent-hub/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/tkfka1/paseo-agent-hub)](https://github.com/tkfka1/paseo-agent-hub/releases)

A self-hosted web dashboard that collects agents from several [Paseo](https://paseo.sh) daemons into one place.

The hub server connects to each Paseo daemon with the Paseo SDK, keeps a live list of agents and workspaces, and pushes changes to browsers over a WebSocket. Browsers only talk to the hub. Daemon passwords stay on the hub server and are never sent to the browser.

The UI is in Korean.

## Features

**List**
- **Groups**: your own groups, filled by drag and drop or a picker. Mapping a workspace sends all of its agents (including future ones) to a group. 정렬 in the filter bar orders the cards inside each box: 직접 정한 순서 (drag cards to order them; new ones on top), 최근 활동순, 이름순, 상태순 (확인 필요, 오류, 실행 중, 대기) or 만든 순; dragging a card switches back to 직접 정한 순서. Drag a group header to reorder groups. Hide a group (with its agents) from its header and bring it back with "숨긴 그룹 보기"; "+ 그룹" is top right, and "+" on a group starts a new agent in it.
- **Workspaces**: one box per workspace (worktrees marked), newest first. Rename a workspace with ✎ or a double-click.
- Boxes snap to a grid: drag any edge or corner to resize (whole columns, whole cards), double-click to reset. Each box shows a few cards and scrolls for the rest.
- Running agents show when the turn started and for how long; finished ones how long the last turn took (cards, the bottom-right list, the pane header).
- **Favorites**: ★ in an agent's header stars it; starred agents are listed bottom-right, between the memo and the status list (kept on the hub); drag rows there or on the favorites page to reorder.
- **Favorite agents** page: starred agents one per line; ▸ opens a row with its last reply, permission requests (허용 / 거절), a line to send it a message and its 알릴 곳; tick rows to send one message to several.
  - **대화창**: beside the list, a separate group of agents in tabs, kept apart from the favorites (+ 대화창 추가 picks an agent that is not a favorite, or makes a new one; starring a chat agent moves it to the favorites). The agent there can see the others and ask the hub to act on them with ```hub blocks (status and read run at once; send, stop and permission wait for 실행). 현황 알려주기 sends it the list.
  - **알릴 곳**: per favorite, which chat agent (or other favorite) hears when it finishes, fails or asks for a permission (each of the three on or off), as a short `[허브 알림]` batched over 5 seconds. The row shows "→ name"; 알림 · 규칙 lists all of them, and a switch turns every alert off.
  - Waiting requests and the log (last 200) are stored, so they survive restarts. **모두 실행 / 모두 취소** handle them together. **자동 허용 규칙** (알림 · 규칙) run matching send / stop / permission requests without 실행 (not after 5 automatic rounds in a row). The open chat's agent can get chosen wiki documents as context (each agent's memo goes along too).
- Filters for host, workspace, and provider; tiny status counters; a bottom-right list of agents that need attention, failed (오류, with the error on hover) or are running. Next to it, a small shared memo (kept on the hub, same on every device) that saves as you type.
- The bottom-right widgets (memo, favorites, attention/running list, and **usage**: each tool's 5시간 / 주간 / 월간 use, fullest first) can be dragged anywhere by their header and resized from the corner (double-click the corner for the original size). **정렬** puts them all back in the row. On phones they start folded. Settings → 오른쪽 아래 위젯 turns them all on or off, 위젯 위치 keeps them in the agent list's corner or puts them on the chat side (above the message box while a chat pane is open), and 위젯 배치 lays them side by side or stacks them in one column. Positions are kept per device.
- 설정 → 위젯 모양 (computer): the separate floating boxes (default), **one box with tabs** in the corner (folds to its tab row), or **a column beside the list** (오른쪽 칸) that covers nothing, each section folding, hidden with » and back with the 위젯 button at the top. With a chat pane open the column shows as the box with tabs.
- On a phone the widgets are a bar fixed at the bottom of the agent list (★ favorites, 확인/실행 counts, top usage, 메모); tapping one opens a full-width sheet with tabs for all four, closed by a tap outside, a drag down, or opening an agent.
- **Memos** on any agent, **multi-select** for moving, archiving, or answering many at once, and **restore** for archived agents ("다시 시작").

**Agent**
- **Split panes**: click a card to open it on the right. Drop a card or a pane header on an edge of a pane to split left, right, above, or below; in the middle to swap or replace. Drag the gaps to resize. The layout lives in the URL. Up to six agents.
- **AI 도구** (sidebar, above the patch notes): each host's AI tools (Claude Code, Codex, OpenCode, Copilot, Pi, Qwen Code, …) with their version and whether a newer one exists, and a button to install or update. Updates use the host's own Paseo updater where it has one; installing, and updating tools without one, runs `npm install -g <package>` on the host in a terminal, after showing the exact line and asking. The commands are fixed in `server/tools.ts` (the browser sends only a tool id), one job at a time per host, with the output shown live. **로그인** (Claude Code, Codex, Kiro, Grok, Antigravity, OpenCode, Qwen Code, Copilot, Pi, OMP): the tool's own login command runs in a terminal on the host (`server/logins.ts`; the browser sends only a tool id); the page shows the link and the code (device login: Codex, Grok), a box for the code the sign-in page shows (Claude, Antigravity), or a terminal for the tools that ask their own questions; **로그인 안 하고 취소** stops it, and a tool that is signed in already offers **로그아웃하고 다시 로그인**. **모든 호스트 한 번에 업데이트** goes through the online hosts one at a time (Paseo first, then the tools), skips the Paseo of a host with agents running unless told otherwise, and shows a table of how each host ended; the hub does the work, so the page can be closed. A tool's missing models (a host lacks what another has) say whether Paseo or the tool has to be updated. Updates, installs and sign-ins are listed under **업데이트·로그인 기록** (the audit trail). mCodex (the `codex-multi-auth` package, which wraps Codex) is listed too: its version is the package's, it is updated with npm, and installing it also registers it as a provider in the host's Paseo configuration (Codex has to be there first). Its **계정** button lists mcodex's accounts (`codex-multi-auth status --json`) and which need signing in again; **다시 로그인** runs `codex-multi-auth login --device-auth --account N` on the host and shows the link and code it prints, to finish on any device. A login that nobody finishes can be cancelled (**로그인 안 하고 취소**), signing in again works only for the same OpenAI account (otherwise it says so and offers **다른 계정으로 추가**), each account has **삭제** (asks first; runs mcodex's own delete on the host, `server/mcodexDelete.ts`, after checking the account at that number is the one shown, and keeps a copy of the accounts file next to it), and an account can be turned off without signing in (**끄기**, `codex-multi-auth account pause N`; **켜기** puts it back): it leaves the rotation, and the usage shows it as 꺼짐. Kiro and Grok are single programs with their own updater, so they are asked themselves (`kiro-cli update --check`, `grok update --check --json`) and update themselves (`server/nativeTools.ts`); Antigravity and Muse are shown but not installed or updated from here.
- **A message you sent** opens a menu when tapped: copy, send again, put it back in the message box, and (where the provider supports it, like Paseo's Rewind) **이 메시지로 되돌리기**: the agent goes back to just before that message, conversation, files, or both, after a confirmation. Claude agents can do all three, Codex the conversation, Kiro none; file rewind restores what the agent changed with its editing tools, not what a shell command changed.
- Live timeline with grouped tool calls, one-click copy for code and replies, and pictures and files you paste, pick with 📎 or **drag onto the chat** (anywhere on it, not only the message box). Pictures go to the model as pictures. Any other file (up to 90 MB, ten per message) is uploaded to the agent's host with Paseo's file upload and handed to the agent with the message as an `uploaded_file` attachment; it shows as a chip on the message and stays in the host's `uploads` folder. A message only carries files this hub uploaded for that agent (by id, never a path from the browser). What is attached stays with its chat: go to another chat and uploads carry on (the card shows 📎 and how far), and finished uploads survive a reload. Folders are refused; zip them first.
- Header: rename, permission mode, model and thinking level, provider switches such as Auto Accept, memo, files, terminal, and ⋯ (stop, archive, details).
- **Files** and **terminal** open as panes of their own, right of the chat (on a phone or the full-page view, beside it). Files: browse the agent's working folder, preview text and images, copy, download; access stays inside that folder. Closing the chat closes its files and terminal panes too. The terminal is a real one (xterm.js on Paseo's terminal stream): type straight into it, full-screen programs like top or vim work, and it follows the pane's size; on a phone a key row adds Esc, Tab, Ctrl+C/D and arrows.
  Copy with Ctrl+C while something is selected (otherwise it interrupts), Ctrl+Shift+C, ⌘C or right-click; the 복사 button copies the selection or the whole screen, 붙여넣기 pastes. Hold Shift (Option on a Mac) to select in programs that use the mouse. Terminals keep running on the host when their pane closes; the terminal button shows how many are open, and closing a terminal pane asks whether to stop them too (터미널도 끄기) or just close the view (화면만 닫기).
- **Sending while it works**: wait for the turn, join it, or stop it and start over. "Send when done" messages are handed over one turn at a time (or all together, if you prefer), and can be edited, deleted, or sent right away.

**Permissions**
- Answer tool requests from the card or the pane, deny with a message, apply the provider's "always allow" suggestion, or answer multiple-choice questions.
- **Hub auto-approve rules** (off until you add one) for a tool, or shell commands with a given prefix, per agent, group, or everywhere. Plans, questions, and mode changes are never auto-approved. Shell rules apply only to known shell tools, require a prefix, and skip commands with `; & | $ > < ^ % !`, backticks, parentheses, control characters, or `..` path traversal (the server and permission card share the same validation rules); a prefix is not an argument sandbox (options and arguments after it are still allowed). Transient approval failures retry automatically with backoff; a timed-out approval has an unknown outcome and is not retried automatically to avoid approving twice.

**Records**
- **메모장**: quick notes, pinned first, saved as you type; Markdown preview.
- **아이디어**: ideas with a status (정리 중 · 진행 중 · 완료 · 보관), a category and follow-up notes; filter by status and category.
- **위키**: documents with tags, `[[문서 이름]]` links between them (a missing one offers to create it) and backlinks; side-by-side editing.
  Each editing session keeps the previous text (last 30 per document) under 이력, and any of them can be put back.
- An agent reply can be saved as a 메모 or a 위키 document from the bookmark button under it.
- All three are kept on the hub (and in its backups), update live in every open browser, and can import a mynote export from Settings.

**Hub**
- **Hosts**: add Paseo daemons like the Paseo app does (host and port with a password, or a pairing link). Per host: Paseo version, providers and their versions, update checks and updates, Paseo update, restart. The top of the page has **전체 확인**: it compares every connected host's Paseo with the newest release and runs each provider's update check, with an update button (asking first) next to each new version.
- **Images in replies**: `![설명](경로)` in an agent's reply shows the picture, as in the Paseo app. Files of the agent's working folder load through the hub (relative paths, or absolute ones inside it). An absolute image path outside it (Codex saves to `sandbox:/mnt/data/…`) loads only when that agent's own reply names it, and only as an image; other paths say they cannot open, other sites stay links (the hub does not load images from other sites). An image path in backticks (`out/chart.png`) gets a 보기 button. A link to a video or picture (`[설명](경로.webm)`, `.mp4`, `.mov`, images too) plays or shows in place, under the same rule (the hub answers byte ranges, which Safari needs for video). Click a picture to see it large.
- **While an agent works**: 끝나면 보내기 waits for the turn to end, 지금 끼어들기 joins the running turn, 멈추고 보내기 stops it and starts over. The default is per device (Settings → 작업 중에 보낼 때); the line above the message box changes it for one message. Only some providers can take a message into a running turn (Claude, Codex and providers extending it, OpenCode, Pi, OMP); on the others (Kiro and other ACP providers) the daemon would stop the turn instead, so 지금 끼어들기 is not offered there and a 끼어들기 default sends 끝나면 보내기.
- **First message after a while**: a Paseo daemon unloads agents that sat idle for an hour (its `idleRuntimeCleanup` setting, on by default) and loads them again only when a message arrives, which can take many seconds. When the message box gets focus the hub asks the host to load the agent then (the slash-command list, as the Paseo app does), so it is ready by the time the message is typed. A send that still takes over 2 s says why.
- **Images**: pictures are shrunk in the browser before they go up (longest side 2048 px, JPEG; PNG screenshots stay PNG when small enough; GIFs and already small pictures are sent as they are), so a phone photo uploads in a fraction of the time. When something was made smaller, a "크기 줄임 · 원본으로?" button appears above the box; pressing it sends the pictures as picked for that message (up to 10 MB each). Up to 6 per message.
- **Subagents**: when a provider started subagents inside a chat (Claude's Task tool, OpenCode's task and the like), a 하위 N button appears beside 자동 허용 in the chat header. It lists them with their state and opens each one's conversation, read-only, refreshed every few seconds while it runs. Providers that do not report subagents to Paseo show nothing.
- **New-version alerts**: every 6 hours the hub compares each online host's Paseo with the newest release and asks each provider for updates, then sends one push for what is new (Settings → 알림 → 새 버전 turns it off). Already announced versions are remembered.
- **Patch notes** (under Settings): two tabs, the hub's own notes (`web/patchnotes.ts`, add an entry with each user-visible release; the menu item shows 새 until the newest one was opened) and Paseo's release notes, read from its public GitHub releases and cached for 30 minutes (the last copy is shown if GitHub cannot be reached).
- **Usage**: per host, two lists. What Paseo reports (plan limits of the accounts signed in there), and what the hub reads itself with the tools' own CLIs for providers Paseo does not cover: Kiro monthly credits, OpenCode tokens and every account in a codex-multi-auth pool (read-only, no model calls; collected in the background every 30 minutes through a short-lived terminal on the host, the page only reads what was collected).
- **Search** (`Ctrl K` / `⌘K`) agents by title, path, memo, ID or recent conversation, and 메모장, 아이디어 and 위키 by their text.
- **Push notifications** for permission requests, finished work, and errors (pick which in settings).
- **Settings**: theme, text size, cards per box, previews, send behaviour, where agents and links open, notification kinds, new-agent defaults, auto-approve rules, backup.
- **Backup**: download or restore; optional daily encrypted backups to a folder or an S3-compatible bucket.
- Light and dark themes, phone layout, home-screen install, and the UI reloads itself after a deploy.
- Keyboard and screen readers: menus take arrow keys, Home/End and Esc and give focus back; the phone menu drawer, the ⌘K palette, shortcuts and image zoom are modal dialogs that keep focus inside; connection, agent status and the status list are announced politely.

### Keyboard

| Key | Action |
|---|---|
| `Ctrl K` / `⌘K` | Find and open an agent (`Shift+Enter` adds a pane) |
| `Esc` | Close the last pane, or leave select mode |
| `Alt 1`–`6` | Focus that pane's message box |
| `/` | Focus the list search |
| `?` | Show shortcuts |
- The usage page lists one row per account (provider), with the hosts it is logged in on as small tags; the same account on several hosts is one row (same provider and e-mail, or, when the e-mail is hidden or masked, the same limits and reset times). The usage widget does the same. 호스트별로 보기 switches back to one table section per host.

## Quick start

### With Docker

Every release is published as an image for amd64 and arm64 (the same one the author runs):

```sh
docker run -d --name agent-hub -p 8787:8787 -v agent-hub-data:/data ghcr.io/tkfka1/paseo-agent-hub:latest
docker logs agent-hub | grep -A2 "access token"   # printed once, on first start
```

Open `http://localhost:8787`, enter the token, then go to **호스트** (Hosts) and add a Paseo daemon. Pin a version (`:0.24.1`) rather than `:latest` for anything you depend on; settings go in as `-e HUB_...` variables (see Configuration). Behind a reverse proxy, set `HUB_PUBLIC_URL` and `HUB_TRUST_PROXY`.

### From source

Requirements: Node.js 22.18+ or 24.11+, and network access from the hub to your Paseo daemons.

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
| `HUB_DATABASE_URL` | unset | Store state in a database instead of files; see [Storage](#storage). One table (or collection, or key prefix) named `agent_hub_kv` is created automatically. |
| `HUB_ORACLE_CONNECT_STRING` | unset | Store state in Oracle, as an alternative to an `oracle://` URL (for example an Autonomous Database TNS alias such as `mydb_low`). Also set `HUB_ORACLE_USER`, `HUB_ORACLE_PASSWORD`, and for mTLS `HUB_ORACLE_WALLET_DIR` (directory with `ewallet.pem` and `tnsnames.ora`) and `HUB_ORACLE_WALLET_PASSWORD`. |
| `HUB_ORACLE_KEEPALIVE_HOURS` | `6` | The hub writes a small keepalive row this often, so an Always Free Autonomous Database never reaches its 7-day idle stop. |
| `HUB_ENCRYPTION_KEY` | unset | Encrypts stored state (AES-256-GCM), including daemon passwords. Recommended with a database. Changing it makes existing data unreadable. |
| `HUB_WEB_DIR` | `./dist-web` | Built frontend |
| `HUB_TOKEN` | generated | Access token (at least 16 characters) |
| `HUB_SESSION_DAYS` | `30` | Login session lifetime |
| `HUB_TRUST_PROXY` | off | Reverse proxy to trust: `true` or a comma-separated list of proxy addresses/CIDRs (for example `127.0.0.1` or `127.0.0.1,10.0.0.0/8`). Numeric hop counts are rejected at startup because Fastify ignores them. |
| `HUB_PUBLIC_URL` | unset | Public origin browsers use, e.g. `https://hub.example.com`. Must be an http(s) origin only — no path, query, credentials or hash; surrounding whitespace, a single trailing slash, default port and trailing dot are normalized, and invalid values fail startup. Binds passkeys and restricts cross-origin Origin checks to this one origin (recommended behind a reverse proxy that does not preserve Host/port). |
| `HUB_BROWSER` | off | `1` makes the hub a Paseo **browser host**: agents on any connected daemon can open pages in a headless Chromium (the `browser_*` tools). Use it with `HUB_BROWSER_WS` (recommended) or with a Chromium on the hub's own machine (`HUB_BROWSER_EXECUTABLE`). |
| `HUB_BROWSER_WS` | unset | Address of a separate browser server, `ws://<host>:3000/<secret path>` (also turns the hub browser on). Run the image `ghcr.io/tkfka1/paseo-agent-hub-browser:pw-<version>` (see `Dockerfile.browser`) with `BROWSER_PATH=<secret path>`; its version must equal `playwright-core` in `package.json`. The page code then never runs next to the hub's secrets. |
| `HUB_BROWSER_WS_PATH` | unset | The secret path of `HUB_BROWSER_WS`, when you keep it apart from the address (for example in its own Secret). Joined as `<HUB_BROWSER_WS>/<path>`. |
| `HUB_BROWSER_EXECUTABLE` | unset | Path to the Chromium (or chrome-headless-shell) the hub browser starts. |
| `HUB_BROWSER_ALLOW_PRIVATE` | off | `1` lets the hub browser open loopback, private-network and cluster addresses. Off by default, so an agent cannot reach services next to the hub through it. |
| `HUB_BROWSER_NO_SANDBOX` | off | `1` starts Chromium with `--no-sandbox`, for containers that cannot create a sandbox. |
| `HUB_BACKUP_DIR` | unset | Write a daily JSON backup here (hosts with passwords, groups, memos). Keep the directory private. |
| `HUB_BACKUP_S3_BUCKET` | unset | Also upload the daily backup to an S3-compatible bucket (AWS S3, OCI Object Storage, MinIO, R2). Set `HUB_BACKUP_S3_ACCESS_KEY` and `HUB_BACKUP_S3_SECRET_KEY`, and for non-AWS stores `HUB_BACKUP_S3_ENDPOINT` and `HUB_BACKUP_S3_REGION`. Objects go under `HUB_BACKUP_S3_PREFIX` (default `agent-hub/`). |
| `HUB_BACKUP_KEEP` | `14` | Number of daily backups to keep in each target |
| `HUB_SHUTDOWN_TIMEOUT_MS` | `10000` | Graceful shutdown watchdog in milliseconds (positive integer 1–86400000). Invalid values fail startup. Applies to SIGINT/SIGTERM and fatal `unhandledRejection`/`uncaughtException` shutdowns; repeated signals are logged and ignored while the watchdog remains active. |


### Storage

The hub keeps a few JSON documents (hosts, groups, settings, records, …). Files in `HUB_DATA_DIR` are the default; set `HUB_DATABASE_URL` to use a database. Values are sealed with `HUB_ENCRYPTION_KEY` when it is set.

| Database | `HUB_DATABASE_URL` |
| --- | --- |
| SQLite (built into Node, no server) | `sqlite:///var/lib/agent-hub/hub.db` or `sqlite:data/hub.db` |
| MySQL, TiDB, Aurora MySQL | `mysql://user:pass@host:3306/db?ssl=true` (`ssl=insecure` skips certificate checks) |
| MariaDB | `mariadb://user:pass@host:3306/db` |
| PostgreSQL, Aurora PostgreSQL, Supabase, Neon | `postgres://user:pass@host:5432/db?sslmode=require` |
| CockroachDB, YugabyteDB | `cockroachdb://user:pass@host:26257/db?sslmode=verify-full` (or `postgres://`) |
| SQL Server, Azure SQL | `sqlserver://user:pass@host:1433/db` (`?trustServerCertificate=true` for self-signed) |
| Oracle, Autonomous Database | `oracle://user:pass@host:1521/service`, or `oracle://user:pass@tns_alias?wallet=/wallet/dir&walletPassword=…` |
| MongoDB, Atlas, DocumentDB, Cosmos DB (Mongo API) | `mongodb://user:pass@host:27017/db` or `mongodb+srv://…/db` |
| Redis, Valkey, KeyDB | `redis://:pass@host:6379/0` or `rediss://…` (turn on AOF or RDB persistence) |

Percent-encode special characters in passwords (`!` → `%21`, `@` → `%40`).

To move to another storage, stop the hub and copy its state:

```sh
HUB_ENCRYPTION_KEY=… node dist-server/server/copy-storage.js --from ./data --to postgres://user:pass@host/db
```

`--from` and `--to` take a URL from the table above or a data directory. The copy reads everything before writing and refuses a target that already has saved hosts unless you pass `--force`.

Storage contract tests cover files, SQLite, and (in CI) PostgreSQL, MySQL and MariaDB via `HUB_TEST_DATABASE_URLS="mysql://… postgres://… …" npm test`; other backends share the same interface and can be pointed at with `HUB_TEST_DATABASE_URLS` locally.
### Phones

The chat follows the visible area while the on-screen keyboard is open (iOS keeps the page height), inputs are never under 16px on screen whatever the text size (so iOS does not zoom in), taps do not double-tap zoom, and if Safari zoomed in anyway it snaps back to normal size when you leave an input or the page.

### Voice

- **말로 입력**: 🎤 next to the message box turns speech into text in the box (press again or send to stop). It uses the browser's speech recognition: Chrome, Edge and Safari (Chrome and Edge send the audio to their speech service; Firefox has none).
- **읽어주기**: 읽기 under a reply reads it aloud with the system voice (code and links are skipped); press again to stop. Settings → 새 답 읽어주기 reads the last reply of an open chat when its turn ends. Language and speed are in Settings, per device.

### Hosts

The hub also refreshes each host's providers on its own: shortly after it connects, every 6 hours, and every 30 minutes while an installed provider is not ready. **프로바이더 새로고침** on a host card (and 새로고침 next to 프로바이더 when starting an agent) makes the daemon look for its providers again and reload their models; providers that are still not ready are listed with their state and error. Each host card shows the link's response time (median of the last ten pings, one a minute), how long it has been connected, and how often it dropped since the hub started, with the last reason.

### Automation (Settings → 자동화)

- **사용량 경고**: when an account passes a threshold (90% by default), a push notification to every subscribed device. Checked every 5 minutes; each limit warns once until it resets; the same account on several hosts counts once.
- **예약 보내기**: a message to an agent at a time of day, on chosen weekdays or once on a date (hub time zone, Asia/Seoul by default).
- **지시 모음**: saved prompts; ☰ next to the message box (and in the favorites' bulk send) puts one into the box.
- **한도 소진**: an agent whose last reply only says its usage limit ran out ("quota reached", "usage limit", …) shows 한도 소진 with when it resets on its card, its favorites row and in the bottom-right list (with errors); alerts to other favorites and push notifications say so too.
- **다시 보내기**: an agent that stopped with an error has ↻ in the bottom-right list and a button in its favorites row; it sends the last message again.
- **다시 로드** (⋯ in the agent's header, and in a failed favorite's row): Paseo reopens the provider session with the current settings; the conversation stays, a running turn stops.

### Speed

- Responses over 1 KB are compressed (brotli or gzip).
- Chat timelines clip long thinking and long tool output to 6,000 characters (start and end kept); **전체 보기** on a tool call loads it in full.
- The hub keeps the latest chat page of favorites and the 20 most recently active agents in memory (up to 40), re-reading each when it settles. It serves that copy only while the agent is idle and unchanged; otherwise it asks the host. Nothing is stored in the database.
- Chats opened before show at once from memory and then refresh; hovering a card or a list row starts loading its chat.
- The terminal, records, settings and hosts screens load the first time they are opened.

## Security

**Login.** Set 아이디·비밀번호 in Settings → 계정; from then on the login page asks for them (the password is kept only as a scrypt hash, under the storage key `account`, which backups leave out). Changing them signs out every other browser; a change needs the current password. Until an account is set the page asks for the access token, and "토큰으로 들어가기" stays as the way back in when the password is lost. Scripts keep using `Authorization: Bearer <token>`. **Passkeys** (Face ID, Touch ID, security keys): add one on each device in Settings → 계정, then "패스키로 들어가기" on the login page. Set `HUB_PUBLIC_URL` (`https://hub.example.com`; http(s) origin only, no path/query/credentials, invalid values fail startup) to turn them on; passkeys are bound to that address, and the server keeps only their public keys. Without it they work on localhost only. **다른 기기 모두 로그아웃** in the same panel signs out every other browser. Logins are limited to 10 a minute per address.

- **Headers.** Every response sets `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, a restrictive `Permissions-Policy`, and `x-request-id` (a validated inbound id or a generated UUID). By default it also sets a strict Content-Security-Policy (only this origin; no inline scripts; no framing) and `X-Frame-Options: DENY`; the inline PDF viewer keeps its own CSP and `X-Frame-Options: SAMEORIGIN` while still receiving the shared headers. Files from an agent's folder that could run in a browser (HTML, SVG, …) are only offered as downloads.

- **Access token.** The browser sends the token once and gets back an HttpOnly, SameSite=Lax session cookie that is signed and expires. The cookie is marked Secure when the request arrived over HTTPS. Changing the token logs everyone out. Scripts can send `Authorization: Bearer <token>` instead. Login attempts are limited to 10 per minute per client address.
- **Cross-origin requests.** Every HTTP request and WebSocket upgrade that carries an `Origin` header is checked before `/api` auth. The origin must be a proper `http`/`https` origin (no path, query, hash, credentials, whitespace or multiple values) and match the request's trust-aware protocol + host, or `HUB_PUBLIC_URL` when set; otherwise it gets 403 `bad_origin` with `Cache-Control: no-store`, the normal security headers and `x-request-id`, and no CORS header. `X-Forwarded-Host`/`X-Forwarded-Proto` are honored only from peers trusted by `HUB_TRUST_PROXY` and use Fastify's last comma-separated entry semantics, so spoofed headers from untrusted peers are ignored. Default ports, case, a DNS trailing dot, IDN and IPv6 forms are normalized. Only one public origin is supported. Requests without `Origin` (curl, scripts, server-to-server) are allowed and rely on Bearer token/session auth plus `SameSite=Lax`; cookie-authenticated state-changing requests without `Origin` remain a documented residual risk (there is no separate CSRF token), so scripts should use Bearer tokens.
- **The hub can control your agents.** Anyone with the token can read timelines, send prompts, approve tool calls, and open terminals on every connected daemon. Treat the token like a root password. Serve the hub over HTTPS, and do not expose it to the internet without another layer in front, such as a VPN or an authenticating reverse proxy.
- **Behind a reverse proxy**, set `HUB_TRUST_PROXY` to the proxy's address or CIDR list (or `true` only when every possible peer is trusted; numeric hop counts fail startup). The proxy must preserve the browser's `Host` header including any non-default port, or set `HUB_PUBLIC_URL` to the public origin (recommended if the proxy rewrites `Host`); when it sends `X-Forwarded-Host`/`X-Forwarded-Proto`, use the standard last-entry/appended convention and trust only the proxy. Then the rate limit uses the real client address, the cookie gets the Secure flag, and cross-origin scheme/host checks match the browser's `Origin`. The proxy must allow WebSocket upgrades on `/api/ws`.
- Push notifications use Web Push with VAPID keys the hub generates and stores. The notification text includes the agent title and the start of its last message; it passes through the browser vendor's push service, encrypted end to end.
- Downloaded backups contain daemon passwords in plain text. Store them like the token. Scheduled backups are encrypted when `HUB_ENCRYPTION_KEY` is set; restoring one needs the same key. Restore validates every backed-up key's structure before writing (legacy auto-approve rules are accepted structurally and normalized/dropped with a warning on load), rolls back partial writes on failure, and reloads all stateful services so restored settings, rules, logs, favorites controller, held messages, turns, VAPID keys and push subscriptions are live immediately. `npm run drill:restore -- <backup file>` verifies a backup restores into an in-memory database without writing decrypted secrets to disk (it needs dev dependencies/`tsx`, and `HUB_ENCRYPTION_KEY` for `.enc` files).
- Images you send are kept by the hub as small previews (up to 300 messages), because Paseo does not store inline images in the timeline.
- Saved hosts, including daemon passwords, are stored in `$HUB_DATA_DIR/hosts.json` with mode 0600, or in the database. File storage also enforces a 0700 data directory and writes atomically via temp file + fsync + rename (plus directory fsync where the platform supports it; a directory-sync failure after the rename is reported as a committed write with `committed: true`). Set `HUB_ENCRYPTION_KEY` to encrypt them at rest.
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

The Vite dev proxy uses object form `{ "/api": { target: "http://127.0.0.1:7070", ws: true } }` without `changeOrigin` (or a string target) so the browser's `Host` (`localhost:5173`) is preserved and same-origin API/WebSocket `Origin` checks pass. Adding `changeOrigin: true` or a string target rewrites `Host` to `127.0.0.1:7070` and causes 403 `bad_origin`; if you need that, set `HUB_PUBLIC_URL` to the browser origin (for example `http://localhost:5173`) for dev.

Layout:

- `server/index.ts` sets up storage, auth and services; `server/routes/*.ts` hold the HTTP and WebSocket routes by area.
- `server/hosts.ts` is one connection per Paseo daemon (`HostConnection`) and the `HostManager`; `server/views.ts` turns Paseo payloads into what browsers get; `server/stores.ts` keeps held messages and turn times.
- `web/pages/` are the screens; `web/pages/agent/` and `web/pages/dashboard/` are the parts of the agent pane and the list.
- `web/a11y.ts` has the menu and focus-trap hooks; `web/components/` the shared pieces.


Every pull request and push to `main` runs the checks in `.github/workflows/ci.yml` (types, unit tests and the build on Node 22 and 24, the screen tests that need no Paseo host, the storage tests against PostgreSQL and MySQL, `npm audit`). Pushing a version tag (`v1.2.3`, the same as `package.json`'s version) runs `.github/workflows/release.yml`: it tests, builds the image for amd64 and arm64, starts it once as a smoke test, and publishes it to `ghcr.io/tkfka1/paseo-agent-hub` as `:<version>`, `:latest` and `:<commit>`. See CONTRIBUTING.md.

Screen tests: `npm run build && npm run test:e2e`; `scripts/build-image.sh` runs them (and the unit tests) before it builds, and stops on a failure (`SKIP_E2E=1` skips them). They start a throwaway Paseo daemon and hub on free ports, add two quick Kiro agents when Kiro is installed, and check every page plus the widgets, chats, favorites and 자동화 at desktop, dark and phone sizes in headless Chromium, and on iPhone 15 Pro and iPhone SE in WebKit (Safari's engine) at every 글자 크기: one screen tall, no sideways scroll, fields at 16px or more, the message box above the keyboard. WebKit needs its system libraries (`npx playwright install-deps webkit`) and is skipped without them (`npx playwright-core install chromium-headless-shell` once). Everything they create is removed afterwards.
## License

MIT
