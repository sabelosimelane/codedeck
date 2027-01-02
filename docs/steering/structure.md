# Project Structure & Conventions

## Coding Guidelines
This project follows the shared coding guidelines in `docs/guidelines/`.
Those guidelines define architectural principles including:
- Backend as single source of truth — no authoritative state in the frontend
- Fail visibly — no silent error swallowing, toast feedback on every action
- Thin route handlers — validate input, delegate to services, return response
- Structured error responses: `{ error: string, detail?: string }`
- Vertical slice development — each feature built end-to-end before moving on

Key guideline files:
- `docs/guidelines/instructions.txt` — core rules, anti-patterns, checklists (always read)
- `docs/guidelines/approach.txt` — implementation layer order within each slice (always read)
- `docs/guidelines/well-architected-framework.md` — full patterns with code examples (read when building features)
- `docs/guidelines/testing.md` — test generation strategy for Vitest + supertest (read when writing tests)

The sections below cover how THIS project applies those standards.

## Architecture Overview
```
client/ (React + Vite)               server/ (Express + node-pty)
┌──────────────────────┐            ┌──────────────────────────┐
│ App.jsx              │            │ index.js                 │
│  ├─ Sidebar          │  REST     │  ├─ REST routes (/api/*) │
│  ├─ TerminalArea     │◄────────►│  ├─ WebSocket server     │
│  │   ├─ Terminal(s)  │  WS       │  │   └─ ws-handler.js    │
│  │   └─ tabs/panes   │◄────────►│  │       └─ PTY pool     │
│  └─ FileTree         │            │  └─ file tree reads      │
│  └─ FileBrowserPanel │            │                          │
│  └─ ToastContext     │            │ db.js                    │
└──────────────────────┘            │  └─ SQLite (~/.codedeck) │
                                    └──────────────────────────┘
```

The backend is an Express app in `server/index.js` with modular REST routers in `server/routes/` (mounted from `index.js`) and WebSocket connection handling extracted to `server/ws-handler.js`.

## Directory Layout
```
codedeck/
├── server/
│   ├── index.js          # REST routes, WebSocket server, PTY spawn factory
│   ├── ws-handler.js     # WebSocket connection handler, snapshot-first attach, diagnostics, transport replay
│   ├── terminal-runtime.js # tmux-required terminal runtime + snapshot capture helpers
│   ├── terminal-execution-classifier.js # Combines main pane, sub-agent panes, silence, and the status an agent reported over OSC 7501
│   ├── program-status/  # OSC 7501 (Program Status Protocol): parser, per-pane records, `tmux pipe-pane | nc -U` watcher on ~/.codedeck/program-status.sock
│   ├── agent-profiles/  # Pure live-screen readers for Codex, Claude, Cursor, agy, Muse, OpenCode mini (no permission-skip flag; /new reset), Kiro CLI (custom command only), Grok (tmux names it agent-host, driver reads the full box with the sidebar hidden)
│   ├── agent-history/   # Read-only CLI history readers, merge/search, and resume command/service
│   ├── terminal-waiting-store.js # SQLite store for per-tab waiting marks
│   ├── terminal-session-worktree-store.js # Durable spawn-worktree mapping per session id
│   ├── terminal-session-worktree-start.js # Shared detached-session start wrapper
│   ├── terminal-worktree-service.js # Older endpoint's service: branch + worktree + terminal (the client now uses tasks)
│   ├── tasks/
│   │   ├── task-store.js     # SQLite store for tasks: title, worktree, branch, base, state, PR URL
│   │   ├── task-service.js   # Plans and creates tasks; discovers and adopts existing Git worktrees; opens terminals; renames
│   │   ├── task-landing.js   # Live Git status and commit, merge, pull request and close; nothing forced
│   │   ├── task-changes.js   # What was merged: a merged task with the note its run's last step wrote; nothing stored
│   │   ├── project-worktrees.js # Every linked worktree of a project's repositories, its last update and whether it is merged, and the disk space of one (`du`); read live, nothing stored
│   │   ├── worktree-removal.js # Removes a merged worktree: checks again, closes its task, or refuses while a program is open in it
│   │   ├── main-changes.js   # Moves Main's uncommitted changes into a new task as its first commit, then clears Main
│   │   ├── task-terminals.js # Closes a finished task's terminals: those opened in it and those its runs used
│   │   ├── task-naming.js    # Names a task started without a title from its run's first step note, with the session-naming CLI
│   │   └── task-adoption.js  # At startup, worktrees already in use become tasks
│   ├── routes/
│   │   ├── terminal-waiting.js   # Paginated waiting collection + PUT mark/clear (RFC 9457 errors)
│   │   ├── terminal-worktrees.js # POST new worktree terminal (kept for older clients)
│   │   ├── tasks.js              # Tasks: list, create, worktree candidates/adoption, rename, terminals, landing (RFC 9457 errors)
│   │   ├── project-repositories.js # A project's repositories: list, candidates, add, remove, terminal (RFC 9457 errors)
│   │   ├── collection-query.js   # Shared page/size/sort/filter parsing and the page envelope
│   │   ├── assistant.js          # Situation, conversations/messages, token read routes, proposals, activity (RFC 9457 errors)
│   │   ├── agent-reliability.js  # Per-agent lost prompts per pass, paginated (RFC 9457 errors); mounted before the pipelines router
│   │   ├── resume-causes.js      # Resumes per cause, paginated (RFC 9457 errors); mounted before the pipelines router
│   │   └── agent-sessions.js     # Paginated local agent conversations + resume API
│   ├── assistant/
│   │   ├── situation.js          # Composes the read-only situation: repositories, tasks/landing, runs, docs, flags, markdown
│   │   ├── situation-flags.js    # Pure flag rules, one function per code, in spec order
│   │   ├── todo-docs.js          # Lists and reads docs/todos and docs/specifications with bounds, skipped and truncated
│   │   ├── brief.js              # The assistant brief built from the situation markdown
│   │   ├── session-tokens.js     # In-memory per-session tokens scoped to one project and conversation
│   │   ├── session-reads.js      # Token-read path parsing and containment, with the 512 KiB limit
│   │   ├── mcp-server.js         # stdio MCP server: five read tools and six propose tools
│   │   ├── conversation-store.js # assistant_conversations + assistant_messages, guarded hydration
│   │   ├── proposal-store.js     # assistant_proposals: 10-pending limit, atomic claim, finish, decline, expire
│   │   ├── proposal-payloads.js  # Pure per-kind payload validation, reporting every field
│   │   ├── proposal-executor.js  # Maps a proposal kind to the matching CodeDeck service
│   │   ├── main-commit.js        # Commits named paths in Main, and pushes its branch unforced (commit_main, push_main proposals)
│   │   ├── acp-bridge.js         # ACP child process, v1 frames, mode guard, messages, proposals, brief
│   │   ├── ws-upgrade.js         # /ws/assistant upgrade routing, one agent per project socket
│   │   └── project.js            # Local-project check for the assistant
│   ├── project-repositories.js # A project's other repositories: rules, Git check, the repositories beside it, terminals in them
│   ├── launch-settings.js # Companion settings read from ~/.codedeck/launch.env at startup
│   ├── shutdown.js       # On SIGTERM/SIGINT, lets landing actions finish before the backend exits
│   ├── db.js             # SQLite connection, schema, WAL mode
│   ├── vitest.config.js  # Server-side test configuration
│   └── __tests__/
│       └── ws-handler.test.js  # Unit tests for WebSocket handler (plus suites for routes, tasks, pipelines, assistant, drivers, evals)
├── shared/               # Pure ESM validation, rules, and protocol modules shared by server/ and client/
├── scripts/              # Static checks (check-empty-catches, check-crew-boundary), workflow audit, and hooks
├── client/
│   ├── index.html        # Vite entry
│   ├── vite.config.js    # Dev server, proxy config
│   ├── vitest.config.js  # Client-side test config (jsdom, maxWorkers: 1)
│   └── src/
│       ├── main.jsx      # React root
│       ├── App.jsx       # Top-level state, project CRUD, layout
│       ├── components/
│       │   ├── Sidebar.jsx           # Project list, status cockpit, file browse trigger
│       │   ├── TerminalArea.jsx      # Tab bar, N-pane layout, localStorage persistence
│       │   ├── TerminalTabBar.jsx    # Tab row container and actions
│       │   ├── SidebarSessionRows.jsx # Per-project session details
│       │   └── WorktreeGroupHeader.jsx # Sidebar row for Main or a task: title, run status and progress
│       │   ├── tasks/
│       │   │   ├── ChangesDialog.jsx  # A project's merged tasks, newest first, with their summaries
│       │   │   ├── WorktreesDialog.jsx # A project's linked worktrees with their disk space, measured three at a time; removes a merged one
│       │   │   ├── NewTaskDialog.jsx  # Title input for a new task
│       │   │   ├── NewTaskFields.jsx  # The title input and repository list of a new task, shared with the Run workflow dialog
│       │   │   ├── TaskLandingBar.jsx # How a task stands in Git, and Commit / Merge / PR / Close / Rename
│       │   │   ├── TaskRepositoriesLanding.jsx # The same for a task with several repositories: one row per repository
│       │   │   └── TaskView.jsx       # A run as its task: header, step rail, step detail above the terminals
│       │   ├── Terminal.jsx          # xterm.js + WebSocket per session, snapshot hydration, transport replay, visibility recovery
│       │   ├── TerminalInspector.jsx # Debug inspector: health, timeline, recovery actions, snapshot copy
│       │   ├── PaneDivider.jsx       # Draggable vertical divider between terminal panes
│       │   ├── ShortcutsOverlay.jsx  # Keyboard shortcut reference modal
│       │   ├── SessionSearch.jsx     # Agent conversation history search and resume modal
│       │   ├── FileTree.jsx          # Directory tree renderer
│       │   ├── FileBrowserPanel.jsx  # Modal overlay for per-project file browsing
│       │   ├── DirectoryBrowser.jsx  # Modal filesystem navigator (project picker)
│       │   ├── ToastContext.jsx      # Toast notification context, hook, and container
│       │   ├── assistant/
│       │   │   ├── AssistantPanel.jsx # Right-hand panel: flags header, refresh, open state, project switch
│       │   │   ├── AssistantChat.jsx  # Transcript, socket, Markdown, tool and permission cards, proposal cards, New conversation
│       │   │   └── AssistantPanel.css # Panel, chat, and proposal-card styles
│       │   └── SettingsPanel.jsx     # Settings modal
│       ├── hooks/
│       │   ├── useTasks.js           # Open tasks from the backend, polled every two seconds
│       │   ├── useAssistantActivity.js # Every project's assistant activity, polled every two seconds
│       │   └── useWaitingSessions.js # Backend-confirmed waiting marks (no optimistic dimming) + app-wide auto-clear
│       ├── utils/
│       │   ├── terminalWaiting.js    # Waiting tab identity, left grouping, auto-clear rules, quiet indicator sets
│       │   ├── worktreeGroups.js    # Pure grouping of a project into Main and its tasks, display name and session edge guard
│       │   ├── tasksApi.js          # Validated client for tasks and landing
│       │   ├── assistantApi.js      # Validated client for the situation, conversations, messages, proposals and socket frames
│       │   ├── workflowBuilder.js   # Window event that asks the app to open the workflow builder
│       │   ├── pipelineRunStatus.js # Pure run and step display states
│       └── styles/
│           └── global.css            # CSS custom properties theme
├── docs/
│   ├── guidelines/       # Shared coding standards
│   ├── specifications/   # Feature specs
│   ├── steering/         # These files
│   └── todos/            # Implementation tracking
├── start.sh              # Foreground launcher; starts backend + frontend, traps Ctrl-C/TERM for cleanup
├── server.sh             # Detached service manager; port checks, PID/log files, status/logs/restart
└── package.json          # Workspace root (devDependencies: vitest, supertest)
```

`crew/` is a package of its own: a terminal program that has several agents build one phase, seen by
CodeDeck as one custom-command agent. Nothing in it imports from `server/`, `client/` or `shared/`
and nothing there imports from it (`scripts/check-crew-boundary.mjs`, `npm run check:crew`).
`server/crew-settings.js` runs `codedeck-crew settings` for global SQLite profiles and
`codedeck-crew checks` for repository discovery. `CrewSettings.jsx` edits the profiles and
previews the Develop assignment. The pipeline router applies the assignment at launch.
`server/pipelines/development-assignment.js` resolves the remaining steps on team changes
and Resume, respecting the run's saved opt-out.
`crew/src/starters.js` is pure: whose turn it is to start a run. `crew/src/board/starter-records.js`
checks the `starter` events and `crew/src/starters-page.js` answers `codedeck-crew starters` from them.
`server/pipelines/crew-starters.js` puts beside each run what the independent check found, for
`GET /api/crew-settings/starters`, by the rule in `shared/crew-starters.mjs`. `CrewStarters.jsx` shows it
in Settings, and its warnings in the Run workflow dialog.
See `server/agent-profiles/crew.js`, `server/__tests__/crew-profile.test.js`,
`server/__tests__/crew-live.test.js` and `docs/specifications/2026-12-24-104004-crew-spec.md` §3.

```
crew/
├── bin/            # codedeck-crew.mjs (the program), crew.cjs (the members' command)
├── src/terminal/   # input, states, screen and OSC 7501 reports
├── src/board/      # crew.db: units, pieces, claims, notes, messages, questions
├── src/service/    # the socket the `crew` command speaks to
├── src/services/   # isolated Compose services and ports
├── src/adapters/   # one CLI each: claude, codex, opencode
└── src/            # crew.js (rounds), merge.js (merge queue), turns, worktrees, staffing, reporter, clean
```

## Component Conventions

### React Components
- Functional components with hooks, no class components
- State management via `useState`/`useEffect` in `App.jsx`, passed down as props
- No state management library (Redux, Zustand) — prop drilling is fine at this scale
- Inline styles using CSS custom properties from `global.css` (no CSS modules, no Tailwind)
- Icons from lucide-react, sized 12-16px depending on context

### Styling
- Dark theme with green accent (`--accent: #6ee7b7`)
- All colors via CSS custom properties in `:root`
- Fonts: JetBrains Mono (monospace), Outfit (sans-serif)
- Modals: overlay with `backdrop-filter: blur(4px)`, `slideUp` animation
- Consistent border radius: 4px for small elements, 6px for inputs, 8-12px for panels

### Backend Patterns
- REST routes live in `server/routes/` (mounted from `server/index.js`, grouped by concern)
- WebSocket connection handling extracted to `server/ws-handler.js` — receives `(ws, req, sessions, runtime)` for testability via dependency injection
- Terminal runtime contract in `server/terminal-runtime.js` — exported factory always enforces tmux-backed sessions, captures authoritative reconnect snapshots, and is injected into `ws-handler.js`
- A terminal keeps its size across a backend restart and a lost tmux client: `ws-handler.js` attaches one that outlived the backend at the size its tmux window has (`getSessionSize`, `getSessionSizeAsync` on a host) and not at the size the first window asks for, and refuses the attachment when that size cannot be read. Only a window that takes control (`claim_control`) resizes a terminal, so a restart never reflows what an agent has drawn
- Synchronous SQLite via better-sqlite3 (no async/await needed for DB calls)
- PTY sessions stored in a `Map<sessionId, { pty, ws, cwd, startedAt, lastOutputAt, alive, wsAttached, lastSeq, replayBuffer, events[], ... }>` in memory
- PTY listeners (onData, onExit) registered ONCE per PTY at creation — they read `entry.ws` to route to the current WebSocket, avoiding stale closure references on reconnect
- Output sequencing: each PTY output chunk gets a monotonic `seq`, stored in a bounded replay buffer (1000 entries) for transport catch-up and loss-aware recovery
- WebSocket messages are JSON: `{ type: 'input'|'output'|'resize'|'session'|'snapshot'|'history_warning'|'spawn_error'|'heartbeat'|'resume'|'replay'|'visibility_change'|'recovery_action', ... }`
- File tree reads are depth-limited (3 levels) and skip: `node_modules`, `.git`, `.next`, `dist`, `build`, `target`, `.idea`, `__pycache__`, `.DS_Store`
- Process orchestration is shell-script based rather than npm-root-script based: `start.sh` owns foreground lifecycle, while `server.sh` handles detached launch, port checks, PID tracking, and log tailing

## API Conventions
- Base path: `/api/` (no versioning — single-user tool)
- REST semantics: GET (read), POST (create), PUT (update), DELETE (remove)
- Request bodies: JSON with `Content-Type: application/json`
- Success responses: resource object directly (no envelope)
- Error responses: `{ error: "human-readable message" }` with status 400/404/409/500
- WebSocket path: `/ws/terminal` with query params `cwd`, `sessionId`, `cols`, `rows`

## Error Handling Pattern
- Backend: validate input in route handler → return `{ error }` with appropriate status
- Frontend: every `fetch()` wrapped in try/catch, check `res.ok`, show toast on success/failure
- WebSocket: handle `onclose`/`onerror`, reconnect with exponential backoff
- No `catch(() => {})` or `catch {}` — errors must be handled or surfaced

## Testing Conventions
- Framework: Vitest + supertest (installed as devDependencies at workspace root)
- Server test config: `server/vitest.config.js` with `maxWorkers: 1`
- Its setup file `server/__tests__/helpers/bind-test-servers.js` binds every server a test starts without a host (supertest's `request(app)`) to 127.0.0.1. On the wildcard address its port can belong to another local process, whose answer the test then reads
- Run server tests: `cd server && npx vitest run --maxWorkers=1`
- Client tests: Vitest + React Testing Library (`client/vitest.config.js`, `jsdom`, `maxWorkers: 1`) — run with `cd client && npx vitest run --maxWorkers=1`
- Crew tests: `cd crew && npx vitest run --maxWorkers=1` (Docker tests: `cd crew && npm run test:docker`)
- See `docs/guidelines/testing.md` for full testing strategy

## Architectural Rules
- NEVER let the frontend hold authoritative state — SQLite is the source of truth
- NEVER swallow errors silently — every catch must handle or surface the error
- NEVER pass unsanitized paths to shell commands — validate existence first
- ALWAYS show toast feedback for mutating actions (success and failure)
- ALWAYS handle WebSocket disconnect/reconnect visibly
- ALWAYS start normal local sessions via `./server.sh start` — it provides detached launch, port conflict checks, logs, and PID management
- ONLY use `./start.sh` when you intentionally want a foreground dev session that dies with the terminal
- NEVER document `node server/index.js` as the normal startup path — the supported backend dev entrypoint is `cd server && npm run dev`
- ALWAYS use the existing CSS custom properties for colors — no hardcoded hex values in components (except in the theme definition itself)

## Remote hosts

- `client/src/components/HostsSection.jsx` manages hosts in Settings. `ProjectLocationsDialog.jsx` manages project locations and sync.
- `server/routes/hosts.js` handles host configuration and connection tests. `server/host-service.js` validates changes to the SQLite `hosts` config array. The built-in local host is implicit.
- `server/command-runner.js` supplies local and SSH runners. `server/host-tools.js` binds commands and filesystem helpers to a host via `host-exec.js` and `host-fs.js`.
- `server/host-runtime-resolver.js` resolves terminal runtimes. `server/terminal-session-host-store.js` tracks session hosts and `server/host-reachability.js` tracks availability.
- `server/routes/file-browsing.js` handles directory listings, trees and previews with `server/file-tree.js` and `server/file-preview.js`. `server/routes/file-actions.js` handles uploads and editor launches. Both route modules use `server/routes/file-problem.js` for errors. The client validates listings and previews in `client/src/utils/fileResponses.js`.
- `client/src/utils/openEditor.js` sends editor requests from the client.

## Agent session history API

`GET /api/agent-sessions` lists local project conversations from Claude Code, Codex, Cursor agent, and Antigravity. Optional `project`, `cli`, and `q` filters use exact project/CLI matches and a case-insensitive title/prompt substring. Zero-based `page` defaults to 0; `size` defaults to 20 and is limited to 100. The only sort is `-updatedAt`, with CLI and conversation UUID as stable ties. The response has `data`, `page`, and per-CLI `sources` availability. A named remote project returns 409; unknown projects return 404.

`POST /api/agent-sessions/resume` takes `{cli, conversationId, project}`, checks that the UUID exists for that local project, allocates a new detached tmux terminal through the mobile session starter, and submits the fixed CLI resume command. It returns 201 with `{sessionId, project, cli, conversationId}`. Concurrent identical requests return 409. Both endpoints use RFC 9457 problem details and `X-Trace-Id`; 400 responses contain field errors. The readers open external SQLite stores read-only.

## Workflow pipelines

The per-terminal Workflow bar and browser control messages were removed. Only pipeline runs use the loop engine through background terminal attachments.

- `shared/pipeline-definitions.mjs`: shared definition validation and prompt composition.
- `shared/workflow-templates.mjs`: immutable starting points (Bug fix, Feature build, Feature from requirements, Troubleshoot, Review only), shared by client and server without saved template state.
- `shared/todo-repositories.mjs`: reads a todo's `**Repositories**:` line (which repositories its work touches, and how). `POST /api/pipelines/run-plans` uses it to say, before a run starts, where its todo is and what that line asks for; the Run workflow dialog fills its choices in from the answer.
- `server/pipelines/`: revisioned SQLite stores, Git worktree operations, readiness
  classification, pure run state transitions and serialized background execution.
  `step-guidance.js` builds what a looping or self-deciding step is told beyond the
  standard instruction; `decision-store.js` keeps the append-only record of requests
  agents settled themselves (`pipeline_run_decisions`).
- `server/pipelines/lean-launch.js`: what a run types to start a Claude Code agent: the saved command with the advisor, the owner's account connectors and skill descriptions switched off by environment, and the plugins the owner listed under Settings → Workflows → Defaults (`agentPluginsOff` in `pipeline_settings`, empty at first) disabled for that session with `--settings` (a saved command with its own `--settings` is refused while the list has entries). The saved command is unchanged. `client/src/components/pipelines/AgentPluginsOff.jsx` shows the plugins installed in Claude Code on this machine, each with a switch that edits the list; `server/pipelines/claude-plugins.js` reads them from Claude Code's `plugins/installed_plugins.json` and the `enabledPlugins` of its `settings.json` (nothing else of either file leaves it, and a failure never quotes them) for `GET /api/pipelines/agent-plugins` (`server/routes/agent-plugins.js`, paginated, mounted before the pipelines router); `agentPluginsOffErrors` in `shared/pipeline-definitions.mjs` is the one rule for a plugin id, checked at the API, on hydration and again before the command is typed. `step-guidance.js` asks a step built over several passes (`until_complete`, with a progress file) to keep one file map in the progress file's session notes, since every pass starts in a cleared session.
- `server/pipelines/agent-reliability.js` with `shared/agent-reliability.mjs`: per saved agent, the passes whose prompt was lost or left unsent, at its current revision; `useAgentReliability.js` and `AgentReliability.jsx` show it in Agents, Teams and Change team.
- `shared/resume-cause.mjs`: the JSON in the `detail` of a `resume` audit row, which says what the owner resumed the run from.
  `resumeCause` in `run-engine.js` writes it: a run the owner stopped while it waited at a limit, a question or an interruption
  is resumed from that wait, not from the stop. `server/pipelines/resume-causes.js` counts the rows by cause for
  `GET /api/pipelines/resume-causes`, and the task view's audit timeline shows each in words. Rows from before have no cause.
- `server/pipelines/run-progress.js`: asynchronously reads and caches a run's Markdown phase and task progress inside its worktree.
- `server/pipelines/worktree-suggestions.js`: finds the newest worktree Markdown file that fits a saved path workflow's Progress file; `GET /api/pipelines/worktree-suggestions` returns the matching workflow, input and phase progress. The Run workflow dialog uses it when opened from a terminal's working directory.
- `server/pipelines/run-notes.js`: prepares an ignored per-run notes folder and safely reads each step's note inside the worktree.
- `server/pipelines/request-store.js`: reserves run start IDs with their original parameters before
  provisioning. A replay can resume an unfinished reservation using its recorded task.
- `server/pipelines/run-terminals.js`: closes the terminals a run's steps used when the owner closes the run (`POST /runs/:id/cleanup`), leaving the ones no longer in the run's worktree and the ones another open run uses.
- `server/pipelines/run-terminal-muting.js`: pure plan for which of a run's step terminals show live status, and for muting the terminals already open in its task's worktrees when it started, until it is closed; `terminal-muting-adapter.js` applies it after the attention tracker observes a session.
- `server/pipelines/note-store.js`: append-only SQLite copies of step notes and their pass outcomes (`pipeline_run_notes`).
- `server/pipelines/phase-round-store.js`: append-only SQLite record of rounds spent on completed run phases (`pipeline_run_phase_rounds`).
- `server/pipelines/review-store.js`: append-only owner approval and send-back reviews (`pipeline_run_reviews`); `run-notes.js` writes their comments to the step feedback file.
- `server/routes/pipelines.js`: definitions, settings, preflight and owner actions;
  transport validation and RFC 9457 errors. See `api-standards.md` for the contract.
- `client/src/components/pipelines/`: definition editors and the Run dialog. `PipelineRunsBar.jsx`
  is no longer rendered; its question and approval panels are used by the task view.
- `client/src/components/pipelines/builder/WorkflowsScreen.jsx`: the full-screen workflow builder.
  It renders `WorkflowList` and `WorkflowEditor` with `variant="builder"`: a step rail with drag
  reorder, one open step, and a preview from `POST /api/pipelines/prompt-previews`. The same two
  components with `variant="form"` are the older editor still shown in Settings → Workflows.
- A dead tmux server is told from a closed terminal by the exit code of the tmux client: 1 when it lost its server, 0
  when its session was closed (`endedWithTmuxServer` in `server/ws-handler.js`, `tmuxServerLost` on the session entry).
  Neither its last words, which can be lost on a busy machine, nor a missing server, which also exits with its last
  session, can tell. A client CodeDeck kills can end with 1 too, so `terminal-runtime.js` first marks the entry
  `closedByCodeDeck`. `stopForLostServer` in `run-engine.js` then stops the run and resumes
  it as `terminal_reopened`, an audit event of its own, so nothing takes it for the owner's Resume.
- `server/pipelines/answer-store.js`: append-only owner answers (`pipeline_run_answers`). With the run's input
  and the agents' decisions they make up the run's brief, which `run-notes.js` `writeBrief` writes to
  `brief.md` in the run notes whenever a question is answered. `shared/workflow-templates.mjs` also exports
  `BUILT_IN_STEPS` (Clarify, Requirements), offered beside the owner's saved steps.
- `server/pipelines/workflow-seed.js`: on the first start with an empty workflow list, saves the built-in
  templates as workflows whose steps are assigned by team role; once per database (`pipeline_workflow_seed`).
- `server/pipelines/library-store.js`: owner-saved workflow templates (`pipeline_workflow_templates`)
  and saved steps (`pipeline_step_presets`); both are copied when used and never referenced by a run.
- `shared/pipeline-definitions.mjs` also holds the workflow kinds, the template mode of the
  workflow validator and the saved-step validator.
- `client/src/components/pipelines/pipeline-runs.css`: run status, actions, connected step sequence and panels.
- `client/src/components/pipelines/RevisionHistory.jsx`: the full-screen Revision history window of a workflow, with its
  time frame picker. `client/src/utils/timeFrames.js` turns a choice into a period; `scorePeriod` in
  `server/pipelines/workflow-performance.js` computes its figures from the runs `performance-monitor.js` last read.
- `client/src/hooks/usePipelineRuns.js`: active-project runs and action feedback.
- `client/src/hooks/usePipelineRunCounts.js`: all-project open-run counts, polled
  every two seconds without overlapping requests; pagination uses `pipelinesApi`.
- `client/src/utils/terminalAdoption.js`: plan step tabs without stealing focus.
- `SettingsPanel.jsx` keeps tab panels mounted; Agents/Hosts/Workflows save per item and
  report dirty drafts for close confirmation. Sidebar renders counts for active,
  waiting and shelved project rows, including compact active rows.
- `AgentSettings.jsx` owns the top-level Agents tab. `SessionNamingSettings.jsx` chooses
  one saved preset agent and an optional effort. `session-naming-store.js` migrates a
  unique legacy provider/model selection to that agent's UUID; `cli-naming-client.js`
  resolves the saved command to a fixed headless profile before each title or review.

## Next prompt suggestions

The [owner guide](../next-prompt-suggestions.md) covers setup, data sharing and insertion. The
[acceptance record](../reports/2026-12-26-next-prompt-suggestions-acceptance.md) tracks verification evidence.
`server/__tests__/helpers/suggestion-providers.js` supplies the eight transcript fixtures used by the
context matrix and socket bench. The `suggestion-journey-*.test.js` server suites cover provider,
matrix, race and guard cases. `client/e2e/suggestion-journey.mjs` and `suggestion-races.mjs`
exercise the App through the local browser harness.

When the agent in the focused local terminal completes a turn, CodeDeck recovers that turn (`server/prompt-suggestions/context.js`),
asks the configured advisor for one reply and sends it to the socket that controls the terminal. A bar below the terminal
shows it, and the owner inserts or dismisses it. Contract: `docs/specifications/2026-12-26-115529-next-prompt-suggestions-spec.md`.

- `server/prompt-suggestions/service.js` puts the parts together; `server/index.js` gives it the backend's own and passes its
  `transport` to `ws-handler.js`. `scheduler.js` follows the one active pane and makes at most one request per completed turn,
  checking again before the claim and before the reply is sent. A terminal a workflow or a driver controls gets none.
  It logs what became of each request once, as `suggestion.outcome`, in fixed words.
- `eligibility.js` decides from the live screen, `configuration.js` reads the settings, advisor and background command as one
  value, and `terminal-processes.js` looks at the pane's processes and their open files. From these `conversation-binder.js`
  binds the terminal to the one conversation it runs, or to none: then, and on a remote host, the suggestion is withheld.
  A shared Codex terminal that rendered no reply after the one it was asked about is `unchanged`: nothing is asked or said.
- `claim-store.js` stores the last claimed turn of a terminal before the advisor is asked, so a reconnect or restart never asks
  twice. The claim is removed when the terminal really ends, not when a browser disconnects.
- `shared/suggestion-protocol.mjs` checks the socket messages on both sides (see `/ws/terminal` in `api-standards.md`).
  `client/src/hooks/usePromptSuggestions.js`, used by `Terminal.jsx`, reports focus and typing, holds the last state
  and asks for an insertion, which it checks again before the terminal pastes the text.
- `client/src/components/SuggestionBar.jsx` with `suggestion-bar.css` draws the bar. It binds no key and never takes the focus.
  `client/src/utils/suggestionBar.js` holds its pure reducer, the words for every reason and `isInsertShortcut`.

- `server/prompt-suggestions/advisor-service.js` wires the advisor. `advisor-resolver.js` resolves the saved selection,
  and `advisory.js` serializes the fixed instruction and validated context as JSON.
- `server/prompt-suggestions/isolation.js` checks provider flags or applies the explicit command sandbox.
  `process-runner.js` bounds the child process, and `reply.js` validates the reply. `advisor.js` coordinates a single
  request and tracks the configured advisor's circuit breaker.

- `shared/prompt-suggestions.mjs` holds the field rules, first-use values and config keys. `shared/prompt-advisor.mjs`
  `describeAdvisor` says what a saved agent would be asked as an advisor and what setup it still needs; it runs nothing.
- `server/prompt-suggestions/settings-store.js` reads and writes the settings and one background command per agent, with
  revisions compared in the write transaction. Only a missing row means first use; a damaged one is an error.
- `server/routes/prompt-suggestions.js` serves both under `/api/prompt-suggestions` (see `api-standards.md`).
- Reserved keys in `configs`: `promptSuggestions.v1` (settings), `promptAdvisor.v1.<agentId>` (background command) and
  `promptLastTurn.v1.<scope>` (last claimed turn, written by `claim-store.js`). `server/prompt-suggestions/reserved-config.js` names
  them, and the generic `/api/config` routes (`server/routes/config.js`) refuse them and leave them out of the list.
- `client/src/components/pipelines/SuggestionSettings.jsx` is the section in Settings → Agents, over
  `client/src/utils/promptSuggestionsApi.js`. `SuggestionSettingsFlow.test.jsx` runs it over the real store and routes.

## Role evals

- `server/routes/evals.js` owns `/api/evals`. The stores in `server/evals/` guard rows from
  `eval_cases`, `eval_batches` and `eval_runs`. The case files, batch snapshots and throw-away
  Git repositories live under `~/.codedeck/evals/`.
- `server/evals/case-files.js` builds archives and patches from local commits.
  `validation.js` checks the before and reference solution states. `case-draft.js` derives
  editable case inputs from a finished workflow step attempt.
- `server/evals/batch-service.js` freezes case and agent revisions. `eval-queue.js` runs
  batches serially and recovers interrupted runs. `eval-pipeline.js` adapts the workflow
  engine, while `eval-run.js` prepares the repository, enforces the time limit and scores
  the run. `shared/eval-cases.mjs`, `shared/eval-scoring.mjs` and `shared/eval-results.mjs`
  hold the pure validation, scoring and qualification rules.
- A linked pipeline run has `purpose = 'eval'`. Work lists, Changes, the Improvement
  Loop, team observations, phone notifications and the Assistant run tools exclude it.
  Workflow packages and exports serialize the workflow definition.
- `EvalCases.jsx` and `EvalBatches.jsx` render Settings → Workflows → Evals.
  `AgentEvals.jsx` shows role results and starts batches from Agents.
  `useEvalBatches.js` watches working batches on desktop and reports their final results.

## Tasks

A task owns a Git worktree and a branch; a workflow run only works in one. `pipeline_runs.task_id`
links a run to its task (null for a run in Main or in a worktree named by path). To the run
engine a task's worktree is one that already existed (`worktreeState: 'external'`), so the engine
never creates or removes it; a run in a task created for it still gets the Setup step.

- `server/tasks/task-service.js` splits creation into `plan` (validates and names, changes
  nothing) and `createPlanned`, so `POST /api/pipelines/runs` can refuse a run before any
  worktree exists. Creation writes the task row before adding the worktree at the recorded
  commit. If Git fails and leaves no folder, creation deletes the initial row.
- `server/tasks/task-landing.js` reads everything from Git when asked. Merge runs in the
  project's own checkout and aborts on conflict. Finishing a task releases its runs
  (`onTaskFinished` in `server/index.js`).
- `server/tasks/task-changes.js` lists changes for `GET /api/tasks/changes`: one per task with a merged
  worktree, with the last written note of the summary step (`summaryStepIndex` in
  `server/pipelines/step-guidance.js`: the run's last agent step) of the task's most recent run. A merge
  records the commit its checkout stood at in `task_worktrees.merged_commit`.
- `server/tasks/task-adoption.js` runs once at startup; a failure is logged and does not stop
  the server.
- The client groups a project into Main and its open tasks by worktree path
  (`utils/worktreeGroups.js`); a worktree with sessions or a run but no task still appears, by
  folder name, and terminals cannot be opened in it from the UI.
- A step whose pass or round limit the owner continued past has the status `limit_accepted`.

### Several repositories

A project's `path` is its own repository; `repositories` on the project lists the others
(`server/project-repositories.js`). A task has one row in `task_worktrees` per repository it
includes (`server/tasks/task-store.js`): the worktree it started in is its first, and supplies
the task's `worktreePath`, `branch`, `baseBranch`, `baseCommit` and `prUrl` for callers that read
one worktree. The task's state is derived from its worktrees and stored with them in one
transaction. A worktree of the project's own repository has no stored checkout (it is the
project's path when asked); another repository's checkout is stored on the row.

- `planTaskFolder` (`server/pipelines/run-worktree.js`) puts the worktrees of a task of a project
  with other repositories in one folder, each under its repository's name; a project with only its
  own repository keeps `worktrees/<repo>-<slug>-<id>`.
- `server/tasks/task-landing.js` acts on one worktree against the checkout it is listed with;
  the task finishes with its last one. A merged branch is deleted from that checkout, because Git
  deletes a branch only when it is merged into the branch checked out where it is asked.
- `server/pipelines/run-places.js` says, when a step starts, where a run may work (the open
  worktrees of its task, or the one checkout it runs in) and read (the project's other
  repositories). The step guidance, the run notes and the Setup guard all use it.
- `server/pipelines/run-base.js` finds the commit a task run's changes are counted from: the newest commit of the base
  branch its worktree holds, so a task that took in that branch is not judged on the branch's commits. It never passes a
  commit made in the worktree (its reflog says which), and keeps the recorded base where Git cannot tell. `run-places.js`
  returns it as `baseCommit`, beside the recorded `originalBaseCommit`; read a run's base there, not from the task's row.
- The client keeps every worktree of a task in the task's one group and every repository of the
  project in Main (`groupKeyForPath` in `utils/worktreeGroups.js`); a group's key is still a path.
- The phone reads tasks with `parseTaskSummary`, the fields every backend release sends, because
  an installed phone build also talks to an instance older or newer than itself.

## Project Assistant

`server/assistant/assistant-settings-store.js` owns the SQLite agent and effort choice; the settings route edits it and the ACP bridge reads it on each connection. `shared/assistant-acp-profiles.mjs` says, per provider, the mode it is held in and the mode it runs in with full permissions (`fullMode`, chosen by the `fullPermissions` setting), its effort option and how it gets the brief; `server/assistant/acp-agents.js` adds the command that starts its ACP server.

The panel reads and acts only through the modules below; the assistant never gets a shell or a
Git command of its own.

- `server/assistant/situation.js` composes the situation on request over
  `createProjectRepositories().list`, the task landing service, the run view builder
  (`server/pipelines/run-view.js`, exported from the pipelines route) and `todo-docs.js`.
  It is read-only, bounded (50 dirty paths per repository, the last 50 files per docs location,
  512 KiB per file) and guards every field with the id it belongs to. `situation-flags.js` is pure,
  one rule per flag code, and `situation-flags.test.js` covers each code raised and not raised.
- `POST /api/assistant/sessions/:token/...` reads and proposals go through
  `session-tokens.js`; the token is in memory, 32 random bytes, scoped to one project and
  conversation, compared with `timingSafeEqual`, and ended when the agent exits or the socket
  closes. `session-reads.js` checks a doc path against the four locations with `realpath`
  containment. `mcp-server.js` runs over stdio and is passed to the adapter in `session/new`
  together with the brief from `brief.js` as `systemPrompt`.
- `proposal-store.js` owns the state machine: `pending → approved → done|failed`, or
  `pending → declined|expired`, with the conditional update doing the arbitration (concurrent
  approvals run the service once). `proposal-payloads.js` validates a payload per kind before it is
  stored; `proposal-executor.js` maps a kind to `task-landing`, `task-service.create` or
  `pipelinesRouter.startRun` and never passes `deleteIgnored: true`.
- `acp-bridge.js` owns the child process: ACP v1 updates, the held mode of the chosen agent's profile (restored when the agent leaves it), stored messages,
  decisions prefixed once to the next prompt, and the `proposal`/`situation` frames.
  `ws-upgrade.js` routes `/ws/assistant` after `privateAccess.authorizeUpgrade`, one agent per
  project socket.
- Activity: `acp-bridge.js` declares the AIR `asyncTasks` capability in `initialize`, so Claude Code's
  adapter reports its background tasks (`async_task_spawned`, `async_task_state_update`: shells,
  monitors, workflows, and `turn`, the agent answering by itself after one finished). With the
  `Agent`/`Task` tool calls still open (subagents) and the running turn, the bridge's `activity()` is
  `{ state: answering|background|idle, background: [{ kind, description }] }`. It is sent to the panel
  as `activity` frames and in `ready`, and keeps the idle timer from starting while work runs.
  `ws-upgrade.js` `handler.activity()` lists every live agent's, and `GET /api/assistant/activity`
  pages it for `useAssistantActivity.js` and the sidebar badge.
- The client keeps no authoritative state: `assistantApi.js` parses and validates every response
  and socket frame, `AssistantPanel.jsx` holds the open state and flags header, and
  `AssistantChat.jsx` renders the transcript and proposal cards and toasts every decision.


## Workflow verification and learning

- `server/pipelines/launch-review.js` combines dependency discovery, requirements and source identity for the run preview. `server/routes/pipelines.js` rechecks the selection during launch and binds the snapshot to the run. A repeated accepted request resolves through the existing reservation.
- `shared/workflow-capabilities.mjs` maps closing responsibilities. `server/pipelines/review-protocol.js`, `test-protocol.js` and `closure-protocol.js` record evidence for the existing steps. `closure-decision.js` evaluates blockers and deferrals. `client/src/components/tasks/RunQualityPanel.jsx` displays the decision and its source records.
- A step that repeats until COMPLETE builds one phase per pass, so its pass limit follows the todo: `passLimitFor` in `shared/round-limits.mjs` gives two passes per open phase (at least two beyond one each), counted on from the passes already run, with the saved `max` as the least and 100 as the most. `run-engine.js` reads the todo when the step is prompted and raises the run's own copy of the limit with a `pass_limit` event (`run-machine.js`); the saved workflow is unchanged. What ends a step going nowhere is `passStallCheck`: before each further pass it counts the passes that ticked no task, and at the settings' `noProgressRounds` the run stops with `no_progress` for the owner to Resume. A todo without phases keeps the saved limit and has no such check.
- `repair-cases.js` holds the `CASES` line of a product repair: the rule that broke and the other inputs to it that Verify probed (at most 6). `repairCasesInstruction` asks a looping Verify step for it, the signal check in `run-engine.js` (`bindHandoff`) refuses a CONTINUE without it when the attempt's prompt asked (`handle.casesAsked`, set where the prompt is sent or restored), and `repairCasesDispatch` points Develop to the lines in Verify's note with the instruction to fix the rule and test every case. Only the form is checked.
- After one reconciled whole-change review, a combined Verify step's later rounds are repair rounds: `repairBaseline` in `review-scope.js` compares the inputs recorded in the scope events (`inputFiles` of the candidate manifest) and `composeRepairBrief` lists the changed files, earlier findings and failed checks. Anything but repairs in between (other requirements, a rebuilt phase, another base, unrecorded inputs) brings back the full review. `closure-decision.js` is not involved: what blocks completion is the same.
- `test-timing.js` `workflowGuidance` names a slow suite only when this run or at least two runs have timed it, because one other run's suite may exist on its branch alone.
- `server/pipelines/team-observations.js` and `assessment-progress.js` resume delivery reviews by signature and pinned rubric. `improvements.js` schedules workflow reviews and accounts for model calls. `quality-links.js` projects confirmed defects once per origin and finding key. The journal preserves earlier decisions.
- Verify may record a defect as `baseline` on a repository's base commit or on `movedCommit`, the commit that holds changes moved from Main (`findMovedCommit` in `server/tasks/main-changes.js`, read into the candidate manifest). What is shown only on `movedCommit` is no known failure: it is left for the owner after the run. Verify never changes product source: `validateTestChanges` refuses it and `productEditRule` in `test-protocol.js` tells the agent so, over anything the step prompt allows.
- For Adaptive delivery, `server/pipelines/verify-workspace.js` copies each pinned checkout, including dirty files, into an attempt-specific workspace. Ignored `node_modules` folders are copied too, never linked: a link in them leads only to places in the workspace, and the tool caches directly in them (`.vite`, `.vite-temp`, `.vitest`, `.cache`) are neither copied nor compared. Any other difference in them is refused as "Test changed installed dependencies", also for a file named like a test. `test-protocol.js` supplies the locations on `TEST-WORKSPACE` lines at reconciliation. It compares the whole workspace diff and checks the integrated candidate's identity before promoting an accepted test correction. Refusal leaves the integrated checkout untouched. Promotion rechecks the target files and rolls back its own writes on failure, preserving intervening edits. The accepted correction produces a new digest and triggers a fresh Verify attempt.
- `scripts/workflow-audit.mjs` discovers transitive shared imports of the workflow sources alongside the existing inventory. The operations register includes the staffing estimate validator and detects newly introduced operations as drift until they are registered.
- A run never waits for its owner over verification. `decideClosure` in `closure-decision.js` sorts what did not pass on the current candidate: `isKnownFailure` moves a failure shown on the base to `knownFailures`, whatever risk it was filed under; any other claim of the tester (skipped, flaky, excluded, or a baseline of a check the scope names) goes to `unverified`, and the run closes as `deferred` when nothing else is open. While something else is open they are ordinary reasons to go round again, and when nothing passed at all the run stays open. `settleWithoutOwner` in `run-engine.js` first sends each unverified check back to the tester once per attempt (`VERIFY_YOURSELF`), then answers a CONTINUE over nothing but such checks with "signal COMPLETE". `decideForOwner` answers the questions of every step `checksAlone` (`run-progress.js`) names, up to `MAX_ANSWERS_PER_PASS`, with `VERIFY_ALONE_ANSWER`; an eval run is never answered. A new critical dependency a plan adds is a check for Verify, not a pause.
- What a finished run leaves to the owner: `after-run-checks.js` joins the `unverified` checks of the last closure with the dependencies marked `LEFT_TO_A_PERSON` (`shared/workflow-capabilities.mjs`, set by `dependency-discovery.js`), and `run-view.js` adds them as `afterRunChecks`. The start dialog names the same dependencies before Start, and `ownerStops` says which steps can stop for the owner. `openCheckIds` in `shared/closure-evidence.mjs` is the one reading of deferred and unverified checks for the performance and team views, which keep such a run unverified.
- `isKnownSuiteFailure` in `test-protocol.js` accepts a failing `SUITE` line only with a `baseline` PROOF of risk `suite` for the same command on a base of that repository; the note check, the closure decision and the closing evidence gate all use it. The suite is never counted as passed.
- `server/pipelines/reviewer-benchmarks.js` compares current and proposed rubrics using the independent cases in `benchmark-scoring.js`. Keep labels out of reviewer inputs and benchmark costs out of ordinary delivery metrics. [Acceptance map](../guidelines/testing.md#workflow-verification-and-learning).

## Task drivers

A driver workflow is a second path beside pipeline workflows. For now there is one built-in, Defect fix.
`shared/driver-workflows.mjs` names it and its four roles. `server/task-driver/` keeps the record, admits Start,
and runs the loop: open a nominated worker, prompt, close only terminals it opened, accept a review, ask the owner, or finish.
`server/routes/task-drivers.js` is the HTTP face. A one-terminal driver refuses a session a task driver owns.
The task landing bar opens **Drive this task**; Run workflow is not used. A started run opens the same driver dialog
as a one-terminal driver: Record and Chat cover the whole run, including the workers it opened, and a question is answered there.

## Terminal drivers

A driver asks the next question in one plain local terminal for the owner. `server/terminal-driver/service.js`
puts the parts together and `server/index.js` gives it the backend's own; the HTTP contract is in
`api-standards.md`, the behavior in `docs/specifications/2026-12-24-115139-agent-driver-spec.md`.

- `engine.js` watches each driven terminal, asks at a settled stop and types the answer; `stop-detector.js`,
  `turn.js` and `start-rules.js` are its pure rules, `pane.js` and `targets.js` its checked view of tmux,
  `model.js` the saved agent behind a circuit breaker, `driver-store.js` the record. While a driver only waits,
  a reading tmux did not answer in time is skipped and logged (`driver.fault`); six in a row
  (`DRIVER_LIMITS.unansweredReadings`) block it.
- A driver that needs its owner is **blocked**, not stopped: `turn.js` says what is asked (`effect: 'ask'`), `store.ask`
  writes an `ask_owner` turn with its question in `terminal_driver_questions`, and an open question is what makes the
  driver blocked. The engine then only looks, every 2 seconds, and `store.resume` closes the question when
  `answeredBy` says so: the driven agent is at work and the owner pressed Enter in that terminal since
  (`ownerInput`, fed by the socket handler's `onInput`; kept in memory, so after a restart the owner must send
  something again). An agent can start by itself, so its work alone settles only a doubt about a prompt or a reading
  (`provenByWork`). `driver.resumed` logs which it was (`by`). A driver still ends for good at `done`, a switch-off, a lost terminal, a changed
  saved agent, or a record that could not be stored.
- `projection.js` publishes a driven agent's pause as work, for the desktop list and, separately, the phone's
  refresh; not while its driver is blocked, so that the owner is called. The status cache, workflows and the driver itself keep the raw reading, and so does
  `/api/debug/terminal-health`. When a driver ends or blocks, the cached status is read again at once
  (`renewSession`), so a reading from before its last Enter never counts as the end of the work.
- `chat.js` answers the owner's questions about a session. It asks the driver's saved agent through the same `client.decide`, with a
  brief and packet of its own (`chat-packet.js`), behind a circuit breaker of its own, so that neither can stop the other. It has only
  `panes.observe`, no way to type, and `chat-store.js` (`terminal_driver_chats`) is read by nothing that decides. POST takes the
  question and the answer is stored when it comes; one that a restart cut off is closed as `interrupted`, never asked again. Logs:
  `driver.chat`, `driver.chat_circuit`, and `driver.fault` with `operation: chat_observe` or `chat_answer`.
  `client/src/components/drivers/DriverChat.jsx` shows it, and reads it every 2 seconds while an answer is awaited.
- `closing.js` fences a terminal while `server/routes/terminal-delete.js` closes it, for a project or a task as
  well: nothing is typed, and the driver ends (`session_ended`) only when the terminal is confirmed gone. After a
  kill that failed it goes on from new readings.
- On SIGTERM or SIGINT, `server/shutdown.js` stops the drivers in the same step (`stopWork`), waits for a write
  tmux already has, and still waits for a landing. Drivers that wait stay on for the next start.

The desktop part keeps no state of its own. `client/src/hooks/useTerminalDrivers.js` is mounted once in `App.jsx`, above
the project switch. It reads every active driver, 2 seconds after each finished cycle, and announces a stop only from a
stopped record, and a question once, when a driver it knew becomes blocked. `client/src/utils/terminalDriversApi.js` checks each response and never sends a Start twice.
`client/src/components/drivers/useDriverControls.jsx` opens the Start dialog or the record from a fresh lookup of the
terminal; `driverAgents.js` says which saved agents can decide, for the dialog and for Settings.
`App.jsx` hands the same list to the sidebar (`drivenSessions`): `SidebarSessionRows.jsx` marks a driven terminal and `Sidebar.jsx` its project,
both amber while a driver is blocked, as `DriverButton.jsx` does on the pane and its tab.
`node client/e2e/terminal-driver.mjs` runs the whole journey in Chrome: the real App and the real driver service, over
invented terminals and an invented agent. It needs `playwright-core` where Node can find it, and starts no CLI.

**Recovery order at start-up.** The tables are created or checked, then the workflow runs are reconciled, then
`terminalDrivers.start()` blocks every driver whose prompt was under way (`unconfirmed`, never sent again) and
takes up the others: a waiting one needs two new readings, a blocked one stays blocked. Only then do phone notifications start and
the server listen. Records that cannot be read keep driving off: the log says `driver.storage_fault` and
`driver.not_started`, a Start answers 503, and everything else runs. A table with another schema stops the backend.

**Monitoring.** All log lines are `driver.*` in `./server.sh logs`, with identifiers and fixed words only. `driver.input_doubted`
names the check (`by`) that kept a typed prompt from being sent: see `doubtAboutTyped` in `turn.js`. Where that check compared the reading
before the line was typed with the one after it, the line also counts what differed (`whatDiffered`): the pane's columns and rows, the
rows above the input, the rows the input grew by, and `differsAt`, the first row of text above the input that changed, counted up from
it. Where a piece of the line could not be read back while it was typed (`by: input`), the line counts what the last reading showed
(`whatWasRead`): the pane's `columns` and `rows`, how much of the line was `typed`, the rows and characters of the draft in sight
(`inputRows`, `inputChars`) and the rows above the input. Numbers only, never a row. `driver.blocked` and `driver.resumed`
say when a driver asked its owner and went on. Look at
`driver.fault`, `driver.storage_fault`, `driver.not_started`, `driver.request_failed` and `driver.circuit` with
`state: open`. The counters `driver_circuit_transitions_total` and `driver_decisions_total` are kept per process
in `service.metrics()` and are served nowhere. During the trial watch the first three stops; on a wrong target, a
repeated prompt or unexpected text, switch the driver off and look at the terminal.

**Going back to an earlier build.** Keep the database; an earlier build ignores the `terminal_driver*` tables it does not know. A build
from before drivers could be blocked does not know `terminal_driver_questions` and refuses the record of every driver that asked its
owner. With one still on, driving stays off there, so do step 1 first. After it, driving works, but the Driver button
of a terminal whose driver had asked answers 500 until that terminal is replaced. Everything else runs.

1. List every page of `GET /api/terminal-drivers?state=driving`, and switch each off by its ID
   (`PUT /api/terminal-drivers/:id` with `{"state":"stopped"}`), until the list is empty.
2. Look at the terminal of each driver that has a turn under `GET /api/terminal-drivers/:id/turns?status=unconfirmed`:
   text may stand in its input.
3. When the routes cannot be used, stop the backend first (`./server.sh stop`) and do the same offline, below.
4. Start the earlier build with `./server.sh start`.

**A restored or upgraded-again database** may hold drivers that were on when it was copied, and the next start would
take them up. With the backend stopped, from `server/`, close them first. It prints what to look at; ask the owner
about each terminal with unconfirmed input:

```bash
node --input-type=module -e "
import Database from 'better-sqlite3';
import { createDriverStore } from './terminal-driver/driver-store.js';
const store = createDriverStore(new Database(process.env.HOME + '/.codedeck.db', { fileMustExist: true }));
for (const { id, sessionId, pending } of store.active()) {
  store.stop(id, { reason: 'owner', message: null });
  console.log(sessionId, id, pending ? 'switched off; UNCONFIRMED INPUT, look at the terminal' : 'switched off');
}
console.log('still on:', store.active().length);
"
```

## Objective accounting

Opt-in per run (`objective` start field); the contract is in `api-standards.md`, the rules in `docs/workflow-performance.md`.

- `shared/objective-records.mjs` validates the start field and the `objective`, `measurement` and `acceptance` records.
- `server/pipelines/objective-journal.js` appends them to the quality journal inside a transaction: one objective per run, one receipt per source, one owner decision per operation.
- `server/pipelines/objective-collector.js` reads the run clock and the crew program's `activity` command every 5 seconds and writes receipts. It starts after startup reconciliation and stops first on shutdown.
- `server/pipelines/objective-accounting.js` is pure: the figures of one objective and of a cohort. `objective-projection.js` reads the facts for it; `server/routes/objectives.js` serves them.
- `client/src/utils/objectiveApi.js` and `client/src/components/tasks/RunObjectivePanel.jsx` show an objective in the task view and take the owner's decision. `client/src/utils/objectiveCohortApi.js` and `client/src/components/pipelines/builder/ObjectivePerformance.jsx` list the cohort under Objectives in the workflow performance view.

An older build reports the new record kinds of opted-in runs as corrupt.

## Adaptive workflow

One member develops a request, with a peer only where independent work finishes earlier with one, and an independent agent verifies it. It is offered only while each of its safeguards has a named proof. The local regression and subsequent corrections are recorded in `docs/reports/2026-12-28-adaptive-workflow-release.md`. The contract is in `api-standards.md`.

- `shared/adaptive-workflow.mjs` holds the definition, the text of the obligations file and the validator of the pinned block.
- `server/pipelines/adaptive-definition.js` names the proof of each safeguard (`ADAPTIVE_RELEASE_PROOF`) and gives the built-in routes the workflows they may offer (`builtinOffer`). `adaptive-readiness.js` is the gate: only an explicit `true` for each required safeguard passes. `installAdaptiveTestDefinition` saves the workflow without the gate, for tests only.
- `server/pipelines/adaptive-intake.js` normalizes Markdown emphasis before reading clauses for intent. `readReport` finds a request for a report by its head noun, whatever comes before it, so asking for nothing but a diagnosis is an investigation with or without "only"; with "only" it also bans changes. A diagnosis-only request cannot authorize a product write. Quoted material retains its original text, and mixed diagnosis-only and delivery instructions are refused before work starts.
- `server/pipelines/adaptive-verification.js` defines verifier eligibility, test-correction policy, failure ownership and the conditions that keep a run open. Both diagnosis and delivery require a separate verifier. `run-engine.js` checks eligibility at selection, terminal allocation, resume and closure. It checks both current and historical Develop terminals.
- Test corrections compare active test identities and execution conditions before and after the edit. `lostCheck` in `test-inventory.js` also matches each live assertion of a test, with its conditions, one to one, so one that survives cannot hide the loss of another. `test-protocol.js` refuses lost, replaced or suppressed checks and ambiguous mappings before promotion. A correction can change the inputs or expectations of the same active check.
- `server/pipelines/adaptive-learning.js` holds the trusted agents and the independent reviews of proposals. `improvements.js` records adoptions and undoes them, and `workflow-experiments.js` runs the trials with a pinned developer and verifier. The client side is `TrustedAgents.jsx`, `ProposalCorroboration.jsx` and `WorkflowExperiments.jsx` under `client/src/components/pipelines/builder/`, over `client/src/utils/adaptiveLearningApi.js`.
- `server/pipelines/adaptive-intake.js` is pure: the intent, the todo and the items of a request. `requestedPhases` reads the phases a request limits itself to; they are pinned as `adaptive.phases` and in `obligations.json`, and `run-progress.js` and crew's `units.js` then count and build those alone. Without them a run is for the whole todo. `adaptive-capability.js` is pure: why a run cannot be done by one member.
- `server/pipelines/adaptive-launch.js` binds the request, the attachments, the profile and the verifier into the launch review, and makes the block a run pins as `definition.adaptive`. `server/routes/pipelines.js` calls it for the preview and the start.
- `server/crew-settings.js` `adaptiveAgent` gives the launch command of an adaptive round and the pinned profile. `development-assignment.js` asks for it again on Resume and after a team change.
- `run-engine.js` writes `obligations.json` to the run notes before each step and refuses the signal of a diagnosis step while a file differs from the run's base. `step-guidance.js` names the file and its digest.
- `client/src/components/pipelines/AdaptivePreview.jsx` shows the preview in the Run workflow dialog.
- In `crew/`, `src/board/units.js` reads the pinned obligations and `src/board/board.js` holds the rules of an adaptive round.
- `crew/src/admission.js` is pure: it checks an estimate, projects the finish with and without a peer, and decides. `crew/src/budget.js` reads what a round used of its limits. `board.js` reserves the piece, the peer and the decision in one transaction, and `crew/src/crew.js` starts the peer, takes a reserved one up again after a restart, or gives it up.
- `crew/src/board/path-aliases.js` names paths by what they touch, for comparing them. `crew/src/board/staffing-records.js` checks the `staffing_decision` and `staffing_outcome` events.
- `crew/src/staffing-page.js` pages them for `codedeck-crew staffing`. `createCrewSettings().staffing(query)` in `server/crew-settings.js` reads a page, checked by `validateCrewStaffingPage` in `shared/crew-performance.mjs`.
- `crew/src/investigation.js` is pure: duplicate proposals, what evidence qualifies and what a confirmed cause makes redundant. `crew/src/board/investigations.js` writes an investigation, its evidence, the cancellations and stop requests; `board.js` wires it and sees investigations as holding no file.
- `crew/src/check-identity.js` and `crew/src/dependency-map.js` describe what a focused check depends on. A map that is not proven complete is `null`, and then any other bytes refuse reuse.
- `crew/src/checks.js` shares focused checks between members: it attaches to one in flight or reuses a receipt only after checking the claim and the inputs again. `crew/src/focused-test.js` builds and runs the one named test without a shell.
- `crew/src/crew.js` ends a revoked turn right after the cancellation commits and confirms it when its processes are gone; `crew/src/merge.js` keeps a revoked claim from moving the integration ref.
- `crew/src/board/reuse-records.js` checks the journal records of this and `crew/src/reuse-page.js` pages them for `codedeck-crew reuse`; `createCrewSettings().reuse(query)` reads a page.
- `server/pipelines/board-records.js` polls both pages every 10 seconds into the journal, as the kind `board_visibility`, and `adaptive-visibility.js` turns the rows into the records that `GET /runs/:id/adaptive/records` serves. A failed read leaves one gap record.
- `server/pipelines/proof-reuse.js` names which of Verify's earlier proofs count again for a candidate and why the others do not, recorded as the `reuse` kind of the objective journal. It never widens what may be reused.

- `crew/src/recovery.js` is pure: it folds the repair records into one chain per rule, matches a failure to a known rule, says who may take the next attempt, checks a diagnosis, picks the specialist and finds what a hold stops. `casesWithoutRegression` names the cases found after a diagnosis; the board refuses to finish the repair until the diagnosis covers them. `crew/src/board/recovery.js` writes the ledger inside the board's transactions, and `crew/src/board/recovery-records.js` checks every record and the `REPAIR_RECOVERY` line of a brief.
- `crew/src/crew.js` reserves a due specialist before any other staffing and puts a blocked repair to the owner only when nothing else can go on. `crew/src/recovery-page.js` pages the ledger for `codedeck-crew recovery`, and `crew/src/recovery-answer.js` hands an answer to the running crew.
- `server/pipelines/adaptive-recovery.js` is pure: the `REPAIR_RECOVERY` line, the history of earlier runs of the objective, and which pauses the ledger replaces. `run-engine.js` adds the line to a repair brief, leaves Develop's request with the owner while a rule is held (`recoveryHolds`), and refuses a Verify whose agent or terminal developed in the run.
- `server/pipelines/recovery-relay.js` reads the ledger every 5 seconds into the `recovery` records of `objective-journal.js`, hands over stored answers (`answer` records) and lets the waiting terminal go on. A stopped, failed or complete run gets no answer before Resume. `server/index.js` starts it after the startup reconciliation.
- `server/pipelines/objective-projection.js` and `server/routes/objectives.js` serve the holds and take the answer. `client/src/components/tasks/RunHoldsPanel.jsx` shows them as Blocked work in the task view, over `client/src/utils/objectiveApi.js`.

- Owner decisions are protected in a run that pinned `decisions: "owner-v1"` (`DECISIONS_POLICY` in `shared/adaptive-workflow.mjs`); older runs and eval runs keep their rules. `shared/owner-questions.mjs` is pure: the fields of a question, which technical choice may be settled without the owner, and which declared questions a terminal request is about. A request that says anything undeclared is refused as a whole. Wording never makes a question technical; it can only take that away: `mixesAuthority` finds a request for access, private or confidential records or approval, or for leave to delete, share or change something kept, in any text of the question. It combines the ways of asking with the acts, and only a plain piece of code may be deleted without leave. A change of who can see or use something is found by its effect (public, visible to people, someone who gains leave or a role, a login lifted) and by any act on a repository or project that is not known to be internal; only the visibility of a code member stays technical. A fixture, cache or connection may be shared between parts of the code, when nobody else follows in the clause. Such a question is never answered automatically, nor by a general reply. `isShown` sees no question in a request that was cut.
- `crew/src/board/owner-questions.js` stores the typed questions of `crew ask-owner` and their answers in the board's journal. They stay apart from repairs and use no attempt. The recovery page carries them as `owner_question`, `owner_answer` and `owner_superseded`.
- A step without a board declares its questions in `<note>.questions.json`; `run-notes.js` writes `asking.md`, which says how. `server/pipelines/owner-decisions.js` reviews each request before anything answers it: automatic, for the owner, or refused. A technical question that cites a rule counts only when the quote stands in the project at the run's base commit.
- `objective-journal.js` keeps the versions (`clarification` records and the board's), decisions (`answer` records of version 2) and acknowledgements. `recovery-relay.js` hands a decision to the board with `questionSeq`, the version the owner saw, and then lets the terminal go on with a text that decides nothing, when it still shows that question of that board, step and attempt in the decided words (`isShown`): each board and step counts from Q1. A step without a board gets its decisions together, each under its ID, and only while its questions file still declares them and its terminal shows them as they were decided: `delivery` in `owner-decisions.js` reads the file again and closes or reopens what changed. `submitAnswer` in `run-engine.js` is the one way any answer is typed: paste, wait, check once more, then record and Enter with no wait between them. When the decisions, the request or the declaration changed, Ctrl+U takes the text out again and nothing is stored. The brief is written after Enter.
- An open owner question holds only the pieces of its targets and what depends on them. `crew/src/owner-holds.js` is pure and places the questions; `board.js` applies the holds when it offers work and again inside the transactions of a claim, a finish and a merge. A member whose piece waits puts it away (`suspendHeld`) and builds something else. With nothing left the crew waits without a turn, also after a restart.
- `crew/src/ready-scope.js` is pure: what each item is doing or waits for. `observeReady` in `board.js` writes it as `ready_scope` when it changed, the relay journals it, and `objective-projection.js` serves the last one as `work`.
- `client/src/components/tasks/RunClarificationsPanel.jsx` shows them as Needs your input in the task view, with a draft per question. `adaptive-owner-question-journey.test.js` joins the real board and the server over a lost reply and a restart.

The way of a failure: Verify's note → `REPAIR_RECOVERY` line → chain on the board → attempts → `repair_hold` → relay → journal → task view → answer → journal → relay → board → one attempt. In `server/`, `client/` and `shared/` the crew's run is called a board (`boardId`, `boardQuestionId`), which `npm run check:crew` asks for.
