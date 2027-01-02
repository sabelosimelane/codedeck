# Technology Stack

## Core Stack

| Component | Technology | Version |
|-----------|------------|---------|
| Runtime | Node.js (ES Modules) | 22.22.0 |
| Backend | Express | 4.21.x |
| WebSocket | ws | 8.18.x |
| Terminal | node-pty | 1.2.0-beta.12 |
| Database | SQLite via better-sqlite3 | 12.8.x |
| Frontend | React | 18.3.x |
| Build | Vite | 5.4.x |
| Terminal UI | xterm.js | 5.5.x |
| Icons | lucide-react | 0.383.x |

## Key Dependencies
- **better-sqlite3**: synchronous SQLite driver with WAL mode. Database stored at `~/.codedeck.db`.
- **node-pty**: native PTY spawning. Each terminal pane gets a real shell process.
- **xterm.js**: terminal emulator in the browser. Addons: `@xterm/addon-clipboard`, `@xterm/addon-fit` (auto-resize), `@xterm/addon-web-links` (clickable URLs).
- **ws**: WebSocket server mounted at `/ws/terminal` for PTY I/O and `/ws/assistant` for the Project Assistant.
- **@agentclientprotocol/sdk** (`2.6.0`), **@agentclientprotocol/claude-agent-acp**, **@agentclientprotocol/codex-acp**, **@modelcontextprotocol/sdk** (`1.32.2`): ACP bridge and stdio MCP server powering the Project Assistant.
- **opossum** (`10.0.x`) & **zod** (`4.6.x`): circuit breakers (prompt advisor, terminal drivers) and schema validation.
- **firebase-admin** (`14.5.x`) & **@capacitor/\*** (`8.x`): push notifications and Android companion app packaging.
- **marked** (`18.2.0`), **dompurify** (`3.4.17`), **mermaid** (`11.14.x`): sanitized Markdown and diagram rendering in the client.

## Dev Dependencies
- **vitest** (4.1.x): test runner for `server/` (`server/vitest.config.js`), `client/` (`client/vitest.config.js`, `jsdom`), and `crew/`.
- **supertest** (7.2.x): HTTP assertion library for server API integration tests.
- **@testing-library/react** (16.3.x) & **jsdom** (28.1.x): React component testing in `client/`.

`crew/` is a third workspace, a terminal program with its own SQLite database (`~/.codedeck-crew/crew.db`) on better-sqlite3 and Node's own modules; it shares no code with `server/`, `client/` or `shared/`. Docker is needed only for a project whose `crew.json` has `services`.

## Remote hosts

The server uses the system OpenSSH client for remote access. SSH key authentication must work in batch mode. The connection test checks SSH and remote tmux separately.

`createCommandRunner` in `server/command-runner.js` selects local process and filesystem operations or an SSH runner. The SSH runner quotes each remote argument and shares a bounded ControlMaster connection for one-shot SSH commands and SCP transfers. Interactive PTYs use dedicated SSH connections. Remote terminal sessions persist in tmux on the target.

Remote file opens run the local VS Code CLI with the Remote-SSH extension. The server passes the configured SSH target and remote path to `code`.

## Development Setup

Prerequisites: Node.js 22+, npm 10+, and `tmux` for terminal sessions. Crew on a remote host, and its tests in `crew/__tests__/portable.test.js`, need a Node whose built-in SQLite reports transactions: 22.22 has it, 22.12 does not.

```bash
# Install all dependencies (workspace root installs both server and client)
npm install

# Preferred: start both servers in the background via the service manager
./server.sh start
./server.sh status
./server.sh logs
./server.sh stop

# Foreground developer launcher (Ctrl-C stops both child processes)
./start.sh
```

Open `http://localhost:43000` in the browser.

### Run Script Behavior
- `./server.sh` is the primary entrypoint for local development and day-to-day use.
- `./server.sh start` checks that backend port `43001` and frontend port `43000` are free before launching.
- `./server.sh` starts `./start.sh` detached, writes logs to `logs/server.log`, and stores the launcher PID in `logs/.server.pid`.
- `./server.sh status` reports the launcher PID plus the live frontend/backend listener PIDs when available.
- `./server.sh restart` is stop-then-start; `./server.sh logs` tails the combined launcher output.
- `./start.sh` is the foreground orchestrator: it starts `cd server && npm run dev` and `cd client && npm run dev`, then traps `EXIT/INT/TERM` to kill both cleanly.
- `server/package.json` uses `node --watch index.js` for backend hot reload.
- `client/package.json` uses plain `vite` for the frontend dev server.

## Build & Run Commands
- Install deps: `npm install`
- Start app in background: `./server.sh start`
- Stop app: `./server.sh stop`
- Restart app: `./server.sh restart`
- Check status: `./server.sh status`
- Tail logs: `./server.sh logs`
- Run app in foreground: `./start.sh`
- Run backend dev server only: `cd server && npm run dev`
- Run frontend dev server only: `cd client && npm run dev`
- Build client: `cd client && npm run build`
- Preview built client: `cd client && npm run preview`
- Test all server tests: `cd server && npx vitest run --maxWorkers=1`
- Test single server file: `cd server && npx vitest run __tests__/ws-handler.test.js --maxWorkers=1`
- Test client: `cd client && npx vitest run --maxWorkers=1`
- Test crew: `cd crew && npx vitest run --maxWorkers=1`; with Docker: `cd crew && npm run test:docker`
- Check for empty catches: `npm run check:catches`
- Check the crew boundary: `npm run check:crew` (`npm run crew:changed` for changed files)
- Run workflow premises & audit: `npm run test:premises` and `npm run audit:workflow`
- Run workflow regression suite: `npm run test:regression`
- Build / verify Android companion: `cd client && npm run build:mobile`, `npm run android:sync`, `npm run android:verify`
- Lint/format: no linter or formatter is set up; `npm run check:catches` and `npm run check:crew` are the static checks
- Database migration: no migration tool; schema is created on startup in `server/db.js`

## Long-Running Commands — Use `run`
Any command expected to exceed ~30s (full test suites, `npm run test:regression`, Android builds) SHOULD be launched with the `run` helper on PATH — it runs detached and returns immediately so blocking tool calls do not time out:
- Launch: `run <command>` → returns PID
- Read output: `run --logs <pid>`
- Tail live: `run --watch <pid>`
- List active: `run --list`
- Stop: `run --stop <pid>` / `run --stop-all`

## Infrastructure
- **SQLite**: embedded, file-based at `~/.codedeck.db`. WAL mode enabled, foreign keys on. No migration tool — schema created via `CREATE TABLE IF NOT EXISTS` in `server/db.js`.
- **Vite dev server**: runs on `:43000`, proxies `/api/*` and `/ws/*` to Express on `:43001`.
- **No Docker**: runs directly on the local machine (Docker is only needed for `crew` projects with `services` in `crew.json`).
- **CI**: GitHub Actions (`.github/workflows/ci.yml`) runs two jobs on pull requests and pushes to `main`: `empty-catches` (`npm run check:catches`, `npm run check:crew`) and `workflow-premises` (`npm rebuild better-sqlite3`, `npm run test:premises`, `npm run audit:workflow`). No deployment: the app runs locally.

## Environment & Configuration
- No environment variables are required for the default local setup.
- `PORT` overrides the backend Express/WebSocket port (default: `43001`).
- `FRONTEND_PORT` overrides the frontend listener port checked and reported by `server.sh` (default: `43000`).
- `CODEDECK_TERMINAL_RUNTIME=tmux` is the supported runtime contract; legacy non-`tmux` values are ignored and the backend still enforces tmux-required terminals.
- `CODEDECK_CAFFEINATE=1` re-execs `./start.sh` under macOS `caffeinate -i` to prevent idle sleep while CodeDeck is running.
- The Android companion's settings (`CODEDECK_SERVE_ORIGIN`, `CODEDECK_TAILSCALE_OWNER`, `CODEDECK_FIREBASE_CREDENTIALS`) are read at startup from `~/.codedeck/launch.env` (`NAME=value` lines) by `server/launch-settings.js`, so a restart keeps them. They may also be set in the environment; a name set in both with different values stops the server. Without them every phone request is refused, and the backend log says so on its first `[companion]` line.
- Application config is stored in SQLite `configs` table key-value rows; documented keys include `defaultPath` and `editorCommand`.
- `~/.codedeck.db` is the main persistent state file; terminal durability and truthful scrollback depend on tmux-backed sessions plus snapshot-first reconnects.

## Source Control
- Git repository hosted on GitHub: `github.com/sabelosimelane/codedeck`
- Workspace monorepo: root `package.json` with `"workspaces": ["server", "client", "crew"]`
- Dependencies hoisted to root `node_modules/` — server and client share the tree
