# API standards mapping: session naming and terminal waiting

## Android companion

`/api/mobile/v1` implements capabilities, projects, sessions, device registration,
test notifications and private event resolution. Collections use the pagination
envelope below. Projects filter by `name` and sort by `name`/`id`; sessions filter
by `id`/`projectId`/`status` and sort by `title`/`id`/`status`. Every sort appends
`id`; unknown query fields fail with 400. The router owns its 12 KB JSON parser.
Errors use `server/mobile-access.js` Problem Details with field errors and trace IDs.
Device PUT is idempotent by installation UUID; DELETE returns 204, including repeated
deletion. Test notification POST returns 202 for a new identifiable test event,
409 for disabled permission/token, 503 when FCM is unconfigured, 404 for unknown installation.
Events carry epoch-millisecond `createdAt`; test events have null session identities.
Session `cwd` may be null when unavailable. No token appears in device API responses.
HTTP and WebSocket upgrades share loopback/owner/origin authorization.
FCM sends use opossum with explicit timeout and persistent retry/expiry; failure
does not block terminal traffic. See `docs/android-companion.md` for setup and gates.

The global API rules are mapped here for the `/api/session-naming` and
`/api/terminal-waiting` routes. Existing unrelated endpoints are outside these
features' migration scope.

| Method and path | Contract |
| --- | --- |
| GET `/settings` | Saved URL/provider/model/effort and `hasCredential`; never the credential |
| PUT `/settings` | Validate all settings and exact catalog selection before saving; optional credential replaces the saved credential, null removes it |
| POST `/connection-test` | Test supplied URL/credential; return a five-minute `connectionId` for catalog preview without saving credentials |
| GET `/catalog` | Paginated catalog from saved settings or preview `connectionId`; exact `id`, `enabled`, `available` filters; sort `id` |
| GET `/titles` | Paginated metadata; exact `sessionId`, `state` filters; sort `sessionId`, `title`, or `state` |
| PUT `/titles/:sessionId` | Manual title, 1–60 characters on one line; revision increments and defeats delayed generation |
| POST `/titles/:sessionId/retry` | `202 Accepted`; enqueue fresh capture for failed naming; repeated queued/generating retry does not duplicate work |
| GET `/health` | Conduit catalog/generation circuit state and success/failure counters |

Collections use zero-based `page` (default 0), `size` (default 20, maximum 100), and
`sort=field,asc` or `sort=field,desc`. Identity is the stable tiebreaker. Responses contain
`data` and `page: {currentPage, size, totalElements, totalPages, hasNextPage}`.
Unconfigured connections return 409. Missing sessions/previews return 404.

`server/routes/session-naming.js` owns a shared Problem Details handler for these routes,
including malformed JSON and the 16 KB request limit. All errors carry RFC 9457 fields
plus `timestamp`, `error`, `message`, `path`, and `traceId`. Validation errors include
field-level `errors`; `X-Trace-Id` matches safe request logs. Dependency failures return
503 and `Retry-After: 30`. Credentials, request bodies, and terminal excerpts are not logged.

External calls use opossum, explicit timeouts (catalog 15 seconds, generation 65 seconds),
a 30-second circuit reset, and a 1 MB response bound. Generation runs in a separate queue
with two concurrent workers and at most 100 waiting jobs. No terminal path awaits Conduit.
The client verifies returned provider/model against the explicit selection. CodeDeck never
chooses another provider or model. Conduit must permit that selection; its own routing is
outside CodeDeck's control.

SQLite stores only settings and validated title metadata. A separate mode-600 credential
file holds the API key. Restart changes interrupted jobs to retryable failures; retries
capture fresh context. Failures retry every 10 seconds for up to 60 seconds after the first failure, with fresh
context and no overlapping attempts per session. Retry timers are memory-only and are
cancelled on rename, deletion, or shutdown. A later nonempty task submission can rearm
a failed session. Revision checks reject late manual-rename/deletion results.

Coverage: `server/__tests__/session-naming-api.test.js`,
`server/__tests__/session-naming.test.js`, and the terminal status/WebSocket tests.
Run with Node 22: `cd server && npx vitest run --maxWorkers=1`.


## Crew settings

`GET /api/crew-settings` returns `{ enabled, profiles, revision, providers, example }`: one resource, not a list, so it is not paged. `PUT /api/crew-settings` takes `{ enabled, profiles, revision }`, replaces both whole and returns the same shape. The crew program validates and stores them (`docs/specifications/2026-12-24-104004-crew-spec.md` §5.3).

- 400 lists every refused field in `errors`, by its path (`profiles.standard.limits.active`).
- 409 means that the settings changed since `revision` was read, or that the file on disk cannot be read; `message` says which.
- 405 answers any other method with `Allow: GET, PUT`, and 500 a crew program that failed. Errors are RFC 9457 problem details with `traceId` and `X-Trace-Id`.

`GET /api/crew-settings/models` lists the models each CLI offers, one entry for each CLI: `{ id, models, problem }`, where `problem` is `null` or says why `models` is empty. It is paged like every list and sorted by `id`. It can take some seconds.

`GET /api/crew-settings/starters?profile=<name>` lists the agents of a saved profile as they take turns to start its runs: `{ asOf, profile, rotation, data, page }`, sorted by `name` (the only sort). `rotation` is the one the next start belongs to. A row holds:

- `name`, `provider`, `model` and `effort` (null for the CLI's own), as they are saved now, and `waiting`: whether it may start the next run.
- `started`: the runs it alone started in the last 10 rotations. `sentBack`: for each of them that has ended and was checked, how often the independent check sent it back. `completed` and `agentMs` cover those checked runs.
- `othersAverage`: the average of the other agents' `sentBack`, null without any.
- `advice`: null, `raise_effort` or `replace`, and `nextEffort`: the effort to raise to, null when there is none to name. It changes no setting. The rule is in `docs/workflow-performance.md`, *Agents that take turns to start*.

It answers 400 on `profile` when it is missing or malformed, 404 for a profile that is not saved, 405 with `Allow: GET`, and 500 naming the run, step and attempt when the notes of a check cannot be read. It is not cached.

`developmentProfile` (1–32 of a–z, 0–9 and `-`) on `POST /api/pipelines/runs` and its preflight names the saved crew profile for that run only; without it the run uses the one the saved Crew agent's command names. The review digest and the request identity cover it, the run's definition and view keep it, and Resume and team changes use it again. It answers 400 on `developmentProfile` for a malformed name, together with `developmentOptOut: true`, or for a run without a development step, and 409 when that profile is not saved, crews are off or the run is on another host. PUT `/runs/:id/team` does not take it.

While crews are off, `POST /api/pipelines/runs` and `POST /api/pipelines/runs/preflight` answer 400 on `stepOverrides` for a local run in which a step's agent launches one.

## Terminal waiting

| Method and path | Contract |
| --- | --- |
| GET `/api/terminal-waiting` | Paginated waiting marks; exact `sessionId` filter; sort `sessionId` or `waitingAt` |
| PUT `/api/terminal-waiting/:sessionId` | `{waiting: boolean}`; marking is idempotent and keeps the original `waitingAt`; clearing an unmarked session is a no-op 200 |

Paging follows the same contract as above: zero-based `page` (default 0), `size`
(default 20, maximum 100), `sort=field,asc|desc`, with `sessionId` as the stable
tiebreaker. A `PUT` for a session that does not exist returns 404. Errors use the
same RFC 9457 envelope with `timestamp`, `error`, `message`, `path`, and `traceId`,
matched by the `X-Trace-Id` response header; validation failures carry field-level
`errors`. The route owns its JSON parser (4 KB limit) so malformed bodies use the
same handler.

SQLite `terminal_waiting` stores only `session_id` and an ISO-8601 `waiting_at`.
Rows are validated per field on read as well as write. Deleting a terminal session
clears its mark, because session ids are reused and a stale mark would silence a
brand-new terminal.

Coverage: `server/__tests__/terminal-waiting-store.test.js`,
`server/__tests__/terminal-waiting-api.test.js`,
`client/src/utils/__tests__/terminalWaiting.test.js`,
`client/src/hooks/__tests__/useWaitingSessions.test.jsx`,
`client/src/components/__tests__/TerminalAreaWaiting.test.jsx`, and
`client/src/components/__tests__/SidebarWaitingCount.test.jsx`.

## Terminal drivers

A driver asks the next question in one plain local terminal for the owner. These routes switch one
on and off, read its record, answer a decision and keep the defaults of future drivers. The routes themselves never ask a model
or type; the engine in `server/terminal-driver/engine.js` does, once a Start is stored.
The spec is `docs/specifications/2026-12-24-115139-agent-driver-spec.md`.

`server/index.js` mounts them through `server/terminal-driver/service.js`, with the trace before private
access and the global JSON parser skipping both families. While a terminal is driven, `GET /api/sessions` shows
its pauses as `executionStatus: running` with `executionReason: driver_active`; the phone sees only `running`.
While the driver is blocked, both see the terminal as it is.

## Task drivers

| Method and path | Contract |
| --- | --- |
| GET `/api/driver-workflows` | 200, `{ data }` of built-in driver workflows. For now only Defect fix, with roles driver, investigator, fixer and reviewer |
| GET `/api/task-drivers?taskId=` | 200, `{ data }` with the latest driver of that task, or an empty list |
| POST `/api/task-drivers` | 201, the new driver. Body names `taskId`, `workflowId`, `objective` and the four `{agentId, effort, agentRevision}` choices |
| GET `/api/task-drivers/:id` | 200, the driver; 404 when unknown |
| GET `/api/task-drivers/:id/turns` | 200, `{ data }` of every recorded action |
| PUT `/api/task-drivers/:id` | Body `{state: "stopped"}`. 200, the stopped driver |
| POST `/api/task-drivers/:id/replies` | Body `{answer}`. 200, the driver after the reply. 409 when it is not waiting |
| GET `/api/task-drivers/:id/chat` | 200, `{ data }` of every chat exchange about that run, oldest first |
| POST `/api/task-drivers/:id/chat` | Body `{question}`. 202, the pending exchange. The answer is read from the list |

Errors are RFC 9457 problem details with `message` and `traceId`.

`server/index.js` mounts `server/routes/task-drivers.js`. The global JSON parser skips these paths.

| Method and path | Contract |
| --- | --- |
| GET `/api/terminal-drivers` | 200, a page of drivers. Exact filters `sessionId`, `state` (`driving` or `stopped`) and `currentTerminal` (`true` or `false`), combined by AND before counting. Sort `createdAt` or `sessionId` (default `createdAt,desc`); ties always by `id` ascending |
| POST `/api/terminal-drivers` | 201, the new driver. Body `{sessionId, objective, agentId, effort, agentRevision, promptCap, target}`, all required; `effort` may be null |
| GET `/api/terminal-drivers/:id` | 200, the driver; 404 when unknown |
| PUT `/api/terminal-drivers/:id` | Body `{state: "stopped"}` and nothing else. 200, the stopped driver. The first stop wins: a repeated one returns the same record |
| POST `/api/terminal-drivers/:id/replies` | Body `{seq, answer}` only. Use the open decision’s positive safe integer turn number and 1–1000 UTF-16 code units of text. LF line breaks are allowed. Surrounding whitespace, other controls and detected secrets are refused. 200 `{driverId, seq}` acknowledges acceptance by the driver. The driver reads the terminal again before choosing its next step. The reply itself is never pasted into the terminal. |
| GET `/api/terminal-drivers/:id/turns` | 200, a page of turns. Exact filters `action` (`prompt`, `ask_owner`, `done`) and `status` (`pending`, `sent`, `unconfirmed`, `not_accepted`, `applied`). Sort `seq,asc` (default) or `seq,desc`, by number |
| GET `/api/terminal-drivers/:id/chat` | 200, a page of what the owner asked the driver about its session. Exact filter `status` (`pending`, `answered`, `failed`). Sort `seq,asc` (default) or `seq,desc`, by number |
| POST `/api/terminal-drivers/:id/chat` | Body `{question}` only: 1–2000 UTF-16 code units, trimmed; line breaks and tabs are allowed, other controls and detected secrets refused. 202, the new exchange, `pending`. Read the list until it is settled, within about 3 minutes |
| GET `/api/terminal-driver-settings` | 200, `{agentId, effort, promptCap}`; `{"", null, 15}` until something is saved. A default agent that was deleted or changed is returned as saved |
| PUT `/api/terminal-driver-settings` | The same three fields, all required. 200, what was committed. `agentId` is a saved Claude Code or Codex preset, or empty with a null `effort`; `promptCap` is 1–50. Active drivers keep theirs |

**Driver.** `id`, `sessionId`, `objective`, `agentId`, `agentName`, `agentRevision`, `effort`, `promptCap`,
`promptsSent`, `state`, `activity`, `stopReason`, `message`, `currentTerminal`, `createdAt`, `stoppedAt`.
`activity` is `waiting_for_agent`, `deciding`, `sending` or `blocked`, and null once stopped. A `blocked` driver is
`driving`: it asked its owner, `message` is the question, and it goes on when its agent works on what the owner sent.
Otherwise `message` is null while driving, and what the driver said once stopped (null for `owner`). `currentTerminal` says
whether the terminal it was started in still exists; a session ID that was reused gives false. A turn is
`{seq, action, prompt, message, reason, status, createdAt}`; `prompt` is null for all but a `prompt`, and `message` is
the question of an `ask_owner` turn. An `ask_owner` turn with a null `message` is the last one of an older driver that
ended with it; the stop reasons `needs_owner`, `prompt_cap`, `no_progress`, `prompt_not_accepted` and
`terminal_changing` are found only in such records.

Clients that send `X-Driver-Question-Seq: 1` also receive `questionSeq` on each driver.
It is the positive turn number of the open question while blocked and null otherwise.
Use it to distinguish consecutive questions even when their wording and prompt count match.
Omitting the header preserves the original response shape. Other header values produce HTTP 400.

**Chat.** An exchange is `{seq, question, status, answer, failure, createdAt, settledAt}`. `answer` is text of up to 8000
units, set exactly when `answered`; `failure` says in words why there is none, set exactly when `failed`. The driver's own
saved agent answers from the driver's record, one reading of the terminal and the last 10 exchanges. A chat types nothing,
changes no driver and is not shown to later decisions. A stopped driver can be asked while its terminal still exists.

**Start is bound to what was shown.** GET the list with both `sessionId` and `currentTerminal=true`: for a
live local terminal the response carries `X-Driver-Target`, 64 lowercase hexadecimal characters, even when
the page is empty. Send it back as `target` with the agent's current `agentRevision` and the saved
`promptCap`. A remote, missing or closed terminal has no header.

**Pages** have `data` and `page: {currentPage, size, totalElements, totalPages, hasNextPage}`. `page` is
0–100000 (default 0) and `size` 1–100 (default 20), in plain digits. A page past the end is empty with the
true totals. Repeated, bracketed, blank and unknown query fields are 400; the other routes take no query,
and the GET routes no body.

**Errors** are RFC 9457 problem documents with `type` `about:blank`, `title` equal to `error`, `detail` equal
to `message`, `status`, `timestamp`, `path` and `traceId`. Every response, denials included, has `X-Trace-Id`
(the same ID) and `Cache-Control: no-store`. One log line has that ID too: `driver.request_refused` below
500, `driver.request_failed` from there on, with field names but no values.

| Status | When |
| --- | --- |
| 400 | Malformed JSON or a wrong shape, field, ID or query. `errors` has one `{field, message}` per bad field; `body` stands for the whole body |
| 403 | Refused by private access, before anything is parsed |
| 404 | Unknown driver, terminal or endpoint. The drivers of a closed terminal stay readable |
| 409 | A reply requires the original terminal and pane and an open decision. A duplicate, stale or unavailable decision cannot accept a reply. A technical delivery failure has no decision to answer. |
| 409 | The first of: "This terminal is already driven", "Remote terminals cannot be driven", "A workflow owns this terminal", "This terminal is closing", "No verified agent prompt is available", "The terminal changed. Reopen Driver", "The saved agent changed. Choose it again", "The prompt limit changed. Review it again" |
| 409 | A chat question: the driver is still answering the last one, its terminal is gone, or its saved agent changed |
| 413 | A body over 16,384 bytes |
| 415 | A body that is compressed or not UTF-8 `application/json` |
| 500 | A corrupt record or an unexpected fault. Also every `/api/terminal-drivers` request while a stop could not be stored: each one tries to store it first |
| 503 | The terminals could not be read within 2 seconds, the database is held by another process, or (Start, reply or chat) "The terminal driver is not running". Also a chat question after its agent failed several times in a row; that circuit is not the one of the decisions |

A Stop commits before its response is built, so read the driver again after a 500 or 503. Never repeat a
Start on a lost response: read the list first.

Coverage: `server/__tests__/terminal-driver-api.test.js`, `terminal-driver-chat.test.js`, `terminal-driver-start.test.js`,
`terminal-driver-store.test.js`, `terminal-driver-blocked.test.js` and `terminal-driver-journey.test.js`.

## Prompt suggestions

The advisor all terminals share with its eight switches, and each saved agent's background command. Four
operations on single resources: no list, so nothing is paged, and no query parameters. The behavior is in
`docs/specifications/2026-12-26-115529-next-prompt-suggestions-spec.md` §4, §7 and §8.

| Method and path | Contract |
| --- | --- |
| GET `/api/prompt-suggestions/settings` | 200, `{revision, agentId, enabled}`. Until the first save: revision 0, `agentId` null, Claude off and the other seven on. An advisor that was removed is returned as saved |
| PUT `/api/prompt-suggestions/settings` | The same three fields, all required; replaces the whole record. 200, what was saved, with `revision` one higher. `agentId` null switches suggestions off and keeps the switches |
| GET `/api/prompt-suggestions/agents/:agentId/background` | 200, `{agentId, agentRevision, revision, mode, executable, args}`. Until the first save: revision 0, `auto`, null and `[]` |
| PUT `/api/prompt-suggestions/agents/:agentId/background` | The same six fields, all required. 200, what was saved, with `revision` one higher. Saving never runs the command |

`enabled` has exactly the booleans `claude`, `codex`, `cursor`, `agy`, `opencode`, `muse`, `kiro` and `aider`.
`mode` is `auto`, with a null `executable` and no `args`, or `explicit`, with the absolute path of an existing
executable file (1–1024 characters) and 0–32 arguments of 1–512 characters, without control characters or
credentials. `agentId` in the body equals the one in the path, and `agentRevision` is the agent's current one.

**Errors** are RFC 9457 problem documents with `type`, `title`, `timestamp`, `status`, `error`, `message`,
`path` and `traceId`. Every answer of these routes has `X-Trace-Id` and `Cache-Control: no-store`. A refusal or
failure has one log line with the same ID, `suggestions.request_refused` below 500 and
`suggestions.request_failed` from there on: the method, the route template and known field names, never a
value, an argument, a path or a name the caller made up.

| Status | When |
| --- | --- |
| 400 | Every bad field at once in `errors`, one `{field, message}` each. `body`: missing, malformed, over 256 KiB, compressed, not UTF-8 `application/json`, or sent with a GET. `query`: any query parameter |
| 403 | Refused by private access before anything is read, in the general problem format of that check |
| 404 | Unknown agent or endpoint |
| 405 | Another method; `Allow: GET, PUT` |
| 409 | The record or the agent changed since it was read, or the advisor being switched on is not set up; `message` says which |
| 500 | A damaged record, which is never replaced by defaults, or an unexpected fault |
| 503 | Another process holds the database; `Retry-After: 1` |

The router owns its body parser: the global one skips `isSuggestionPath`.

Coverage includes `server/__tests__/suggestion-settings-api.test.js`, `suggestion-settings-store.test.js` and the
settings journey in `client/e2e/suggestion-journey.mjs`. The [owner guide](../next-prompt-suggestions.md)
describes the explicit advisor stdin and stdout contract.

### Suggestions on `/ws/terminal`

The `session` handshake has `suggestions: true` when the backend takes part. The field is left out for a phone
attachment. A client sends `suggestion_focus` only after seeing it, because an older backend answers an unknown
type with `protocol_error`. `shared/suggestion-protocol.mjs` validates the exact fields below.

| Message | Fields |
| --- | --- |
| `suggestion_focus`, browser to server | `active`: boolean, whether this pane is the one being worked in. `inputGeneration`: a nonnegative safe integer, one higher for each new burst of typing |
| `suggestion_state`, server to browser | `state`: `inactive`, `waiting`, `withheld`, `pending`, `visible`, `declined`, `finished` or `failed`. `visible` also has `id` (1–128 letters, digits, `_` or `-`) and `text` (one trimmed line of 1–500 characters, without control or bidirectional characters). `withheld` and `failed` also have `reason` |
| `suggestion_action`, browser to server | `id` from the visible suggestion and `action` of `insert` or `dismiss` |
| `suggestion_insert`, server to browser | `id` from the accepted suggestion and the exact `inputGeneration` authorized for literal paste |

- `withheld` reasons: `unbound_session`, `missing_objective`, `incomplete_history`, `missing_reply`,
  `instructions_unavailable`, `unsafe_context`, `context_too_large`.
- `failed` reasons: `setup_required`, `agent_unavailable`, `invalid_data`, `timeout`, `execution_failed`, `invalid_reply`.
- `declined` has no other field: the advisor was asked about this turn and had nothing to suggest. The bar says so
  until Dismiss, a draft or the next turn; the browser dismisses it locally, as it does a reason.
- Only the socket that controls the terminal takes part. An observer or phone that sends `active: true` gets
  `inactive`; its `active: false` is ignored. A socket that never sends a focus gets no `suggestion_state`.
- A malformed focus or action gets the socket's usual `protocol_error`. An action from an observer or phone gets `inactive`.
- The active controller can consume a visible ID once. Dismissal sends `finished`. Insertion rechecks the live
  binding, configuration, eligibility, empty prompt and input generation. On success, the server sends
  `suggestion_insert` followed by `finished`. The browser rechecks local eligibility before literal paste.

Coverage includes the server scheduler and suggestion journey suites, the client tests of `usePromptSuggestions`,
and `client/e2e/suggestion-races.mjs`.

## Terminal worktrees

`GET /api/sessions` adds `worktreePath` to each existing session row. It is the
absolute directory where that session started, or `null` for the project's main
checkout. It does not follow later shell `cd` commands. Older sessions have no
recorded worktree and appear under the main checkout until closed.

The CodeDeck client no longer calls the endpoint below; it creates tasks instead (see
**Tasks**). The endpoint is kept for older clients.

`POST /api/terminal-worktrees` accepts exactly `{project: string, branch: string}` and
returns 201 with `{sessionId, project, branch, worktreePath, baseCommit}`. The project
must be local and its path a Git working tree root. The branch must be new, 1–100
characters, valid as `refs/heads/<branch>`, without a leading dash, whitespace,
control characters, `<`, or `>`. The worktree lives beside the home checkout in
`worktrees/<home-name>-<branch-slug>` and starts from the project's current HEAD.
The endpoint never removes a created worktree, including when terminal start fails.
Concurrent requests are serialized; a repeated branch returns 409.

The router owns a 4 KB JSON parser. Its errors use RFC 9457 Problem Details with
`timestamp`, `status`, `error`, `message`, `path`, `traceId` and a matching
`X-Trace-Id` header. Every 400 includes all failed fields in `errors`; malformed
JSON returns 400, oversized input 413, unknown projects and paths 404, and
conflicts 409. A terminal failure after creation returns 500 or 503 and names the
retained worktree path.

Coverage: `server/__tests__/terminal-worktree-service.test.js`,
`server/__tests__/terminal-worktrees-api.test.js`,
and `client/src/components/__tests__/TerminalAreaWorktree.test.jsx` (now the New task flow).

## Tasks

All paths are under `/api/tasks`; the router owns a 4 KB JSON parser. Errors are RFC 9457
problem documents with `message`, field `errors` on 400, `traceId` and a matching
`X-Trace-Id`. A refused landing action (409) may add `reasons` (`[{code, message}]`) or
`conflicts` (file paths). Unknown body and query fields are 400.

A task is `{id, project, title, state, worktreePath, branch, baseBranch, baseCommit, prUrl,
revision, createdAt, updatedAt, finishedAt, folder, worktrees}`. `state` is `active`, `pr_open`,
`merged` or `closed`; `baseBranch` is null for a task started from a detached checkout.
`worktrees` has one entry per repository of the task, the one it started in first:
`{id, repository, own, first, worktreePath, branch, baseBranch, baseCommit, state, prUrl}`.
The task's own `worktreePath`, `branch`, `baseBranch`, `baseCommit` and `prUrl` are those of that
first entry and stay for clients that read only them. `folder` is the folder that holds the
task's worktrees, or null when each is named on its own.

| Method and path | Contract |
| --- | --- |
| GET `/` | Paginated tasks. Filters `project` (exact), `state`, `open=true\|false` (open is `active` or `pr_open`). Sort `createdAt`, `updatedAt` or `title` with `asc\|desc` (default `createdAt,desc`, id tiebreaker); `size` 1–100, default 20 |
| GET `/changes` | Paginated changes: one per task with at least one merged repository. Filter `project` (exact). Sort `mergedAt` with `asc\|desc` (default `mergedAt,desc`, id tiebreaker); `size` 1–100, default 20. Each is `{id, project, title, mergedAt, workflow, summary, detail, repositories}`: `id` is the task's, `mergedAt` its latest merge, `workflow` the name of the workflow of its most recent run (null without a run), `summary` and `detail` the first line and the whole of the note that run's last agent step last wrote (both null without one), and `repositories` lists the merged ones as `{repository, branch, baseBranch, commit, mergedAt}`, where `commit` is what the checkout stood at after the merge (null for a merge made before it was kept) |
| GET `/project-worktrees` | Paginated linked worktrees of every repository of a project, whoever made or uses them; a repository's own checkout is not listed. `project` is required, `host` names another location than the default. Sort `path` with `asc\|desc` (default `path,asc`); `size` 1–100, default 20. Each is `{path, name, repository, own, branch, head, missing, locked, main, updatedAt, base, commitsAhead, merged, uncommitted, task}`: `branch` is null when none is checked out, `missing` says its folder is gone, `main` that the project lists it as a checkout, and `task` is the open task it belongs to as `{id, title}` or null. `updatedAt` is when its HEAD last moved (commit, merge, checkout), or later when a changed file was written. `base` is the branch the repository's checkout is on, `commitsAhead` the commits `base` lacks, and `merged` is true when it lacks none and the worktree has had commits of its own; `uncommitted` counts changed and untracked files. Each is null when Git cannot say, as for a missing folder. 404 unknown project or host, 409 naming a repository Git cannot list, 503 host unavailable |
| DELETE `/project-worktrees` | Removes one of those once its work is merged. `project` and `worktreePath` are required, `host` as above, `deleteIgnored` is `true` or `false` (default). Everything is read again first, Git is never forced and the branch stays. One that belongs to an open task is removed by closing it in that task. Returns `{path, removed, branchKept, closedTask}`: `closedTask` is `{id, title, finished}` or null, and `removed` is false when the task was closed but its folder had to stay. 409 with `reasons` (`main_checkout`, `locked`, `holds_worktrees`, `not_merged`, `uncommitted`, `run_active`, `in_use` for a program open in it, `ignored_files` unless `deleteIgnored`, or those of closing a task), 404 when it is not listed, 503 when CodeDeck cannot tell whether a program is open in it |
| GET `/project-worktrees/size` | The disk space of one of those, read now with `du`, which can take seconds. `project` and `worktreePath` (absolute, at most 1024 characters) are required, `host` as above. Returns `{path, sizeBytes, complete}`: ignored and untracked files count, other worktrees inside it do not, and `complete` is false when part of the folder could not be read. 404 when it is not a listed worktree, 409 when its folder is gone, 503 when it could not be measured within two minutes |
| POST `/` | `{project, title, repositories?}` (title 1–80 characters on one line; `repositories` lists the project's repositories the task includes, the one it starts in first, and defaults to the project's own). Creates one worktree and branch per repository and returns 201 with the task; if a later worktree cannot be created the earlier ones are removed again and the answer is 409 naming the repository. Each request creates a task; 400 for a repository the project does not list, 404 unknown project, 409 remote project or not a Git repository root |
| GET `/:id` | The task; 404 when unknown |
| PUT `/:id` | `{title, revision}`; 409 on a stale revision |
| POST `/:id/terminals` | Optional `{worktreeId}`. Opens a terminal in that repository of the task, or in the one the task started in (the oldest still open once that is finished), and returns 201 `{sessionId, taskId, project, worktreeId}`; 400 for a worktree the task does not have, 409 when the task or that repository is finished or its files are gone, 503 when the terminal runtime is unavailable |
| GET `/:id/landing` | Read live from Git: `filesPresent`, `runActive`, `uncommitted` (at most 50 paths) and `uncommittedCount`, `commitsAhead`, `commitsBehind`, `alreadyInBase` (true when the worktree has commits made since the task's `baseCommit` and `commitsAhead` is 0: its work is already in the base branch; false otherwise; null, like the two counts, when the files are gone or the worktree is finished), `ignoredAtRisk` (at most 50 paths of files Git ignores that exist only in the worktree) and `ignoredAtRiskCount`, `main {branch, dirty}`, `remotes [{name, host, tool}]` (`tool` is `gh`, `glab` or null), `prUrl`, and `blockers {commit, merge, pullRequest, close}`, each a list of `{code, message}` that is empty when the action is allowed. With no commit the base lacks, merge and pullRequest carry `already_in_base` when `alreadyInBase` is true and `nothing_to_land` when the task has made no commit |
| POST `/:id/commit` | `{message}` (1–200 characters on one line). Commits every change on the recorded task branch and returns the landing status. A switched or detached worktree returns 409 with `branch_switched` in `reasons` |
| POST `/:id/merge` | No body. Merges the task's branch into its base branch in the project's checkout, removes the worktree and deletes the merged branch; returns `{task, mergedInto, filesRemoved, filesDetail, branchDeleted, terminalsClosed, terminalsNotClosed}` (the last two are session ids: the task's terminals that were closed, and those that could not be). 409 with `reasons`, or with `conflicts` after an aborted merge |
| POST `/:id/pull-request` | `{remote}`. Pushes the branch and opens a pull or merge request with `gh` or `glab`; returns `{task, prUrl, remote}` and the task becomes `pr_open`. 409 when the host is unsupported or its CLI is missing, 503 when the push or the request fails |
| POST `/:id/close` | No body, or `{deleteIgnored}` (true or false; 400 otherwise). Checks every open repository before removing any worktree. With `deleteIgnored: true` the blocker `ignored_files` no longer refuses and those files are deleted with each folder; every other blocker still refuses. Removes each clean worktree and keeps its branch; returns `{task, branchKept, unmergedCommits, repositories [{repository, branchKept, unmergedCommits}], taskFinished, folderRemoved?, terminalsClosed, terminalsNotClosed}`. 409 with `reasons` when preflight refuses. If a later repository removal fails after earlier ones closed, 409 names the repositories already closed and includes `partialClose {terminalsClosed, terminalsNotClosed}` |
| POST `/:id/worktrees` | Gives an open task one more repository; exactly one of `{repository}` (one of the project's, by name), `{path}` (the absolute folder a repository the project does not list is checked out in) or `{worktreePath}` (the absolute path of a worktree that already exists). The first two create a worktree on the task's branch from that checkout's current commit; `worktreePath` records the worktree as it is and only reads Git. `path` and `worktreePath` join this task only and never change the project's list. Returns 201 with the task. 400 with field errors for a missing, relative or over-long path (1–1024 characters), a folder that does not exist or is not the top level of a Git working tree, more than one of the three fields, or an unknown field; 409 when the repository is or was part of the task, its name is one the project already uses, a run is working in the task, the worktree belongs to a task or a run, has no branch, or its repository has no base branch checked out |
| GET `/:id/worktrees` | Paginated. How each repository of the task stands: the fields of `/:id/landing` plus `worktreeId`, `repository`, `own`, `first` and `worktreePath`. Sort `repository` with `asc\|desc` (default `repository,asc`, worktree id tiebreaker); `size` 1–100, default 20 |
| POST `/:id/worktrees/:worktreeId/commit` | `{message}`. Commits that repository's changes on its recorded task branch and returns how it stands. A switched or detached worktree returns 409 with `branch_switched` in `reasons` |
| POST `/:id/worktrees/:worktreeId/merge` | No body. Merges that repository's branch into its base branch in the checkout the repository is listed with; returns the merge fields plus `repository` and `taskFinished`. The task stays open while another repository is |
| POST `/:id/worktrees/:worktreeId/pull-request` | `{remote}`, one of that repository's remotes; returns `{task, repository, prUrl, remote}` |
| POST `/:id/worktrees/:worktreeId/close` | No body, or `{deleteIgnored}` as for `/:id/close`. Closes that repository of the task; returns `{task, repository, branchKept, unmergedCommits, taskFinished, terminalsClosed, terminalsNotClosed}` |

The task-level `/:id/landing`, `/commit`, `/merge` and `/pull-request` act on the worktree the task
started in. An unknown `worktreeId` is 404.

The pull-request action calls a remote host with explicit timeouts (90 seconds for the push
and for the request) and reports failure as 503. It has no circuit breaker: it is a single
owner-initiated action, not a path other requests depend on.

Coverage: `server/__tests__/task-store.test.js`, `task-service.test.js`, `task-landing.test.js`
(real throwaway repositories), `task-adoption.test.js`, `tasks-api.test.js`, and
`client/src/utils/__tests__/tasksApi.test.js`.

## Project repositories

A project's own repository is its `path`; the others are a list in CodeDeck's configuration,
returned on each project of `GET /api/projects` as `repositories: [{name, path}]`. Paths are
under `/api/projects/:name`; the router owns a 4 KB JSON parser. Errors are RFC 9457 problem
documents with `message`, field `errors` on 400, `traceId` and a matching `X-Trace-Id`; a
refused request is logged once with its route and field names. Unknown body and query fields
are 400. All four answer 404 for an unknown project and 409 for a project on another host.

| Method and path | Contract |
| --- | --- |
| GET `/repositories` | Paginated. The own repository (`own: true`) and the others, each `{name, path, own, branch, head, dirty, usable, reason}` read from Git now; `usable` is false with `reason {code, message}` (and null `branch`, `head`, `dirty`) when the folder is not the top level of a Git working tree. Sort `name` with `asc\|desc` (default `name,asc`, path tiebreaker); `size` 1–100, default 20 |
| GET `/repository-candidates` | Paginated `{name, path, branch}`: Git repositories that are direct children of the own repository's parent folder and not listed yet, each with the branch its folder is on (`null` when none is checked out); the folder `worktrees` and hidden folders are skipped. Same sort and sizes. 409 when the project's own folder is not a repository |
| POST `/repositories` | `{path}`: an absolute path, at most 1024 characters, of a folder that is the top level of a Git working tree (it may be a worktree that holds the repository's main branch). The entry is named after the repository's own folder. Returns 201 with the entry. 409 for a repository already listed, a name already used, or more than 8 others. The same request twice stores one entry and answers 409 to the second |
| DELETE `/repositories/:repository` | Removes the entry by name and returns 204; the folder is not touched. 404 when the project does not list it |
| POST `/terminals` | `{repository}`, the name of the project's own repository or of one it lists. Opens a terminal in that repository's own checkout and returns 201 `{sessionId, project, repository, path}`. Each request opens a terminal. 400 for a name the project does not have, 409 when that folder is no longer a Git working tree, 503 when the terminal runtime is unavailable |

Coverage: `server/__tests__/project-repositories.test.js` and `project-repositories-api.test.js`
(real throwaway repositories), `client/src/utils/__tests__/projectRepositoriesApi.test.js`,
`client/src/components/__tests__/ProjectRepositoriesDialog.test.jsx`.

## Assistant

`GET /api/projects/:name/situation` returns one bounded, read-only situation document for a
local project. It accepts no query parameters. The response has `project`, `generatedAt`,
`repositories`, open tasks (`active`/`pr_open`) with their worktrees and open runs,
`todos`, `specifications`,
`skipped`, ordered `flags`, `truncated`, and an agent-readable `markdown` rendering. Dirty
paths are limited to 50 per repository; todo and specification files are limited to the
last 50 by file name per location. A docs file left out appears in `skipped` as `{path, location, size, reason}`: `too_large` (over 512 KiB) and `no_title` (a todo without a `# ` title) carry the file's size; `not_a_file` (a folder named `*.md`) and `missing` (a broken link) have `size: null`. One such file never fails the situation.
Every repository has `usable`; one the repository service cannot read as a Git working tree is `{name, own, path, usable: false, reason: {code, message}}` and no Git command runs in it. A readable repository also has `strayFiles` (untracked names that are blank or only whitespace, backslashes and escape letters). Dirty and untracked paths are kept untrimmed, so a file named `" "` is a valid path. A run whose progress file is missing or unreadable has `progress` with null `phaseCount`, `tasksDone` and `tasksTotal`. Missing locations report `missing: true`. Todos are keyed by repository and path. A task copy
identical in content to its repository's Main copy appears in Main's `alsoIn`; a changed copy is
listed separately. Run status passes through as `complete`.

The endpoint returns 404 for an unknown project, 409 for a remote project, and 400 with
field `errors` for any query parameter or invalid project name. Every response has
`X-Trace-Id`; errors are RFC 9457 `application/problem+json` documents with `timestamp`,
`status`, `error`, `message`, `path`, and `traceId`.

Coverage: `server/__tests__/assistant-*.test.js`, `client/src/utils/assistantApi.test.js`,
`client/src/components/assistant/AssistantPanel.test.jsx`, and
`client/src/components/assistant/AssistantChat.test.jsx`.

Phase 2 adds `GET /api/assistant/conversations/current?project=` (creates the current
conversation if absent), `POST /api/assistant/conversations` with `{project}` (ends the
old current conversation and creates another, 201), and paginated
`GET /api/assistant/conversations/:id/messages`. Messages use zero-based `page`,
`size` 1–100 (default 20), and `sort=createdAt,asc|desc` (default ascending),
with message ID as the stable tiebreaker. The response uses `{data,page}`.
Unknown body/query fields, malformed JSON, and invalid paging return 400 with field
`errors`; the router owns a 4 KB parser and returns 413 for a larger body. Unknown projects/conversations return 404,
and remote projects return 409. All responses carry `X-Trace-Id`; errors are
RFC 9457 problems with the matching `traceId`. SQLite permits one current
conversation per project and never edits or deletes messages.

`/ws/assistant?project=` uses exactly the same private access rules as
`/ws/terminal`: an allowed local or owner Serve origin and loopback connection are
required for an upgrade. Other upgrade paths are refused. Missing or malformed,
unknown, and remote projects close with 4400, 4404, and 4409 respectively;
a bridge start failure sends `spawn_error` then closes with 1011. One socket and ACP child may run per project; a new socket ends the
older one. Owner messages are saved before `session/prompt`, agent text once at
turn end, and each tool call once when it finishes or the turn ends, using its
latest title, status, and execute command summary. The browser reloads the paginated transcript
before opening the socket. The new agent session sends a restart notice when
that transcript already contains messages. Phase 2 uses ACP v1 as negotiated
by the pinned `claude-agent-acp` 0.106.0 adapter; MCP and assistant briefing
are introduced in Phase 3.
After `session/new`, the bridge requires the v1 `default` mode and successfully
calls `session/set_mode` before sending `ready` or accepting prompts. It closes
with `spawn_error` if the mode is unavailable or cannot be set. A later mode
change away from `default` blocks prompts until the bridge restores it.
ACP notifications whose method begins with `_` are extension notifications and
are ignored. Other unknown methods produce an `error` frame.

Browser to server frames are JSON objects with only these fields:

| Type | Fields |
| --- | --- |
| `prompt` | `text`: 1–20,000 characters |
| `cancel` | No other fields; valid only during a running turn. Each permission request still open is answered `{outcome:'cancelled'}` to the agent |
| `permission_response` | `requestId`: pending ACP string or integer ID; `outcome`: `{outcome:'cancelled'}` or `{outcome:'selected', optionId}` where `optionId` belongs to that request |

Server to browser frames are:

| Type | Fields |
| --- | --- |
| `ready` | `conversationId`: UUID; `restarted`: boolean |
| `notice` | `message`: text; `messageId`: stored positive integer ID (reserved for compatibility; current notices use `message`) |
| `message` | `message`: persisted `{id, conversationId, role, content, toolName, proposalId, createdAt}` |
| `update` | `update`: ACP session update with `sessionUpdate` and its type-specific fields; text chunks carry `content:{type:'text',text}`, tool calls carry `toolCallId` and `title` |
| `auth` | `state`: `authenticated` or `unauthenticated`; `label`: active account label or `null` |
| `permission_request` | `requestId`: ACP string or integer ID; `toolCall`: ACP tool call including `toolCallId` and `title`; `options`: ACP `{optionId,name,kind}` list |
| `turn_end` | `messageId`: saved agent message ID, or `null` for an empty or failed turn |
| `error` | `message`: recoverable error text; `turnRunning`: whether a turn is still running after it (when `true`, the turn's streamed answer is kept and ends with `turn_end`); the socket stays open |
| `spawn_error` | `message`: ACP process start failure text; the socket closes |
| `agent_exit` | `code`: integer or `null` after a signal; `signal`: signal name or `null`; `stderrTail`: text; the socket closes |

The bridge stores an owner message before sending the prompt and emits its `message`
frame only after storage succeeds. Notices also use persisted `message` frames.

Phase 3 adds per-session in-memory tokens (32 random bytes, hex, scoped to one project and
conversation, ended when the agent exits or the socket closes) and five token-authorised read
endpoints used by `server/assistant/mcp-server.js` over stdio:

- `GET /api/assistant/sessions/:token/situation` — returns `{project, generatedAt, flags, markdown, truncated, skipped}` for the token's project; no query parameters allowed.
- `GET /api/assistant/sessions/:token/tasks/:taskId/landing` — returns `{taskId, project, worktrees}` for a task of the token's project (404 for another project's task).
- `GET /api/assistant/sessions/:token/todo?location=&path=` — reads a `.md` file directly under `docs/todos/` or `docs/specifications/` inside `main:<repository>` or `task:<taskId>/<worktreeId>`, enforcing `realpath` containment and a 512 KiB limit (413 when exceeded).
- `GET /api/assistant/sessions/:token/runs/:runId/notes?stepIndex=` — returns `{runId, stepIndex, note}` (the latest written note for `stepIndex` 0–32, or `null`) for a run of the token's project.
- `GET /api/assistant/sessions/:token/runs` — paginated (`{data, page}`, `size` 1–100 default 20, `sort=createdAt,asc|desc` default `desc`, optional exact `taskId` UUID filter) scoped to the token's project.

Unknown, malformed, or ended tokens return 401 RFC 9457 problems; validation and path containment
failures return 400 with `errors`; oversized files return 413. On `session/new`, the ACP bridge
passes the `codedeck` stdio MCP server in `mcpServers` and the assistant brief with the current
situation `markdown` in `systemPrompt: {mode: 'append', content: [{type: 'text', text}]}`,
storing and emitting the briefed notice.

Phase 4 adds proposals and approval (`assistant_proposals`, `server/assistant/proposal-store.js`,
`server/assistant/proposal-payloads.js`, `server/assistant/proposal-executor.js`):

- `POST /api/assistant/sessions/:token/proposals` — `{kind, payload, summary, reason}` (16 KB JSON limit). Validates all fields per kind (`commit`, `merge`, `pull_request`, `close`, `new_task`, `start_run`), rejecting tasks of other projects, unknown worktrees, `deleteIgnored`, and over-long fields with 400 and all field `errors`. Returns 201 with the pending proposal, 401 for an invalid/ended token, or 409 when the conversation already has 10 pending proposals.
- `GET /api/assistant/proposals` — Paginated (`{data, page}`, `size` 1–100 default 20, `sort=createdAt,asc|desc` default `desc`). Requires exact `project` filter (400/404/409); optional `conversationId` UUID and `state` filters.
- `GET /api/assistant/proposals/:id` — Returns one proposal (200), 400 for a malformed UUID, or 404 when unknown.
- `POST /api/assistant/proposals/:id/approve` — Empty body only (4 KB JSON limit). Atomically transitions `pending → approved`, executes the matching CodeDeck service directly (using the proposal id as `requestId` for `start_run` and never passing `deleteIgnored: true` on `close`), and sets `done` (200) or `failed` (409 with `reasons`/`conflicts` and `proposal`, or 500 on unexpected error). Concurrent approvals execute the service once; the loser gets 409. A proposal still `approved` when the backend starts was being carried out when it stopped: it becomes `failed` with `{status: 500, message}` saying whether it finished is not known.
- `POST /api/assistant/proposals/:id/decline` — Empty body only. Transitions `pending → declined` without calling any service (200; 409 if already decided; 404 if unknown).
- `POST /api/assistant/conversations` expires all pending proposals of the ended conversation and revokes its session tokens.
- MCP adds `propose_commit`, `propose_merge`, `propose_pull_request`, `propose_close`, `propose_new_task`, and `propose_start_run`. Decisions since the previous prompt are prefixed to the next `session/prompt` as `[CodeDeck] Proposal <id> (<kind>): <state> — <one-line result>`. The WebSocket pushes `{type: 'proposal', proposal}` and refreshed `{type: 'situation', flags}` frames to the panel.

## Workflow location and branch creation

`POST /api/tasks/worktree-branch` accepts `project`, optional `host`, absolute
`worktreePath` and `branch`. It creates a local branch at the detached checkout's
current commit and returns 201 with `worktreePath` and `branch`. Only a registered,
readable, available worktree outside Main and open tasks qualifies. Git never
resets an existing branch. The task service serializes this action with adoption.
A repeated request after success returns 409. Validation failures return 400,
unknown targets 404 and state conflicts 409 through the task Problem Details
handler with `traceId`. Creating a branch and starting a run are separate actions.

## Workflow pipelines

All paths below are under `/api/pipelines`; the router owns a 512 KB JSON parser.
`POST /runs` also accepts `multipart/form-data` with one JSON `run` part (same 512 KB
bound) and 1–20 ordered `files` parts (20 MiB each, 100 MiB aggregate, 101 MiB total
with framing). Errors are RFC 9457 problem documents with `message`, field `errors`
when applicable (including indexed `files[n]`), `traceId`, and matching `X-Trace-Id`.
Lists use the pagination envelope above and a stable identity tiebreaker; unknown
filters and sorts are rejected.

| Method and path | Contract |
| --- | --- |
| GET `/worktree-matches` | Requires `project`, `workflowId`, `input` and accepts optional `host`. Returns paginated `path`, `progressFile` and normalized `input`, sorted by `path,asc` or `path,desc`. Relative inputs check all registered checkouts. An absolute path checks only its closest registered checkout. A specification and its paired todo must both exist there. Outside paths return 404 and missing pairs return an empty page. |
| GET/POST `/agents`, GET/PUT/DELETE `/agents/:id` | Named launch/reset definitions; PUT requires revision; referenced agents cannot be deleted |
| GET `/agent-reliability` | Read-only, one row per saved agent: `agentId`, `agentName`, `agentRevision`, `windowDays`, `passes`, `lostPrompts`, `lostPromptRate` (0–1, three places, null without passes), `unsentDrafts`, `restarts`, `runs`, `lastActiveAt` (null when none) and `verdict` (`no_runs`, `too_few_prompts` under 10 passes, `unreliable` at a rate of 0.10 or more, `reliable`). Counted per pass from the run audit, at the agent's current revision, eval runs excluded. Query `days` 1–90 (default 14), exact `agentId`, sort `agentName\|lostPromptRate` with `asc\|desc` (numeric, a null rate lowest, `agentId` tiebreaker). Every bad field is reported at once; other methods are 405 with `Allow: GET`. Its own router (`server/routes/agent-reliability.js`), mounted in front of the pipelines router |
| GET `/resume-causes` | Read-only, how often the owner resumed a run, one row per cause, zeroes included: `kind` (`error`, `limit_reached`, `needs_input`, `interrupted`, `stop`, or `unrecorded` for rows written before causes were recorded), `windowDays`, `resumes`, `runs` (distinct) and `lastResumedAt` (null when none). Counted from the `resume` rows of the run audit, eval runs excluded; a run CodeDeck started again by itself (`terminal_reopened`) is not a Resume. The window ends at the time of the request, both ends included; a row dated later is not counted. Query `days` 1–90 (default 14), exact `kind`, sort `resumes\|kind` with `asc\|desc` (default `resumes,desc`, `kind` tiebreaker). Every bad field is reported at once; other methods, HEAD included, are 405 with `Allow: GET`, and an error's `path` is the requested path without its query. Its own router (`server/routes/resume-causes.js`), mounted in front of the pipelines router |
| GET/POST `/teams`, GET/PUT/DELETE `/teams/:id` | A team has a name and 1–32 members with a unique case-insensitive role, a saved `agentId`, an optional distinct saved `fallbackAgentId`, an optional `effort` for the primary, and an optional `fallbackEffort` for a selected fallback. Each effort must be a 1–16 character single-line string supported by the assigned agent's launch preset. PUT requires revision. Omitting an optional assignment field on an existing role preserves it. Send null on PUT to clear an effort override. Clearing the fallback agent also removes its effort. Responses omit unset fields. List supports exact `name` and sorting by name or update time. Deleting an agent referenced as a primary or fallback returns 409. |
| GET/POST `/workflows`, GET/PUT/DELETE `/workflows/:id` | Optional `kind` (`build`, `bugfix`, `troubleshoot`, `review`, `other`; default `other`) and `description` (up to 280 characters on one line); each node may name a `role` (up to 32 characters). An explicit `agentId: null` with a role defers assignment until launch. Named ordered nodes, agent references, prompt and repeat rules (`once`, `until_complete` with `max`, or `loop_back` with `to` — the name of an earlier node — and `max` rounds; loops may not share a node) and `agentsDecide` (boolean, required); optional per-node booleans `readOnly`, `approval` and `askOwner` (the step's questions always go to the owner, also when agents decide) default to false; `approval: true` is invalid on a loop-closing node; optional `progressFile` is null or a 1–300 character relative POSIX Markdown path inside the run worktree; PUT requires revision |
| GET/POST `/templates`, GET/PUT/DELETE `/templates/:id` | Owner-saved workflow templates: a workflow body whose nodes name no `agentId` (naming one is 400). Same list, revision and name-conflict rules as workflows |
| GET/POST `/step-presets`, GET/PUT/DELETE `/step-presets/:id` | Owner-saved steps: `{name, role?, prompt, repeat, readOnly?, approval?}` with optional `askOwner` and `repeat` `once` or `until_complete`; `loop_back` is 400 |
| POST `/prompt-previews` | `{workflow, nodeIndex, input}` with `workflow` in template form (no agents). Returns 200 `{stepName, prompt, placeholders, skillRewrite}`: the prompt a run would send for that node, with placeholders for the task's folder, the run notes folder and the pass identifier. Saves nothing |
| POST `/run-plans` | `{workflowId, project, input}` (input 1–4096 characters; CRLF and CR become LF. When the workflow's Progress file uses `{input}` the input names a path and must be one line without control characters; otherwise it may hold line breaks but no other control characters). Returns 200 `{progressFile, input, foundIn, problem, repositories, uncommitted}` and saves nothing: `progressFile` is the path the input names (`null` when the workflow has no Progress file or the input completes no `.md` path), `input` what a run would be recorded with, `foundIn` the repository of the project whose current commit holds that file (`null` when none does). `uncommitted` is `null`, or, when no checkout has the file at its commit but one has it among its working files, `{repository, paths, more}`: that repository and its uncommitted paths (the first 50, sorted; `more` counts the rest), which a new task can take with `moveMainChanges`. `repositories` is `null`, or what the file's `**Repositories**:` line asks for, one `{repository, role, todo, input, listed, present}` each: `role` is `this`, `minor` or `todo`; `todo` and `input` are another repository's own todo and the input a run takes for it (`input` is `null` when its path does not fit the workflow's Progress file); `listed` says whether the project lists that repository; `present` whether that todo is committed there (`null` when not applicable). A line that cannot be read, or that puts the todo in another repository than it was found in, is `problem` with `repositories` `null`. 404 unknown workflow or project; 409 with `reasons` when the project cannot take a run |
| GET/PUT `/settings` | `{setupAgentId, defaultBaseBranch, timeouts, revision}`. `timeouts` is required on PUT, with every field an integer in range: `agentReadySeconds` 10–3600, `resetSettleSeconds` 5–600, `finalSignalIdleSeconds` 5–600, `lostPromptSeconds` 5–600, `stallWarningMinutes` 1–240 (defaults 120, 15, 24, 30, 15). A missing, unknown or out-of-range field is 400 with a field error naming `timeouts.<field>`; a stale `revision` is 409. Runs read the values while they work, so a change applies to the next poll, reset or handoff |
| GET `/preflight?project=...` | Eligibility reasons and dirty-checkout warning for a local Git repository root |
| GET `/worktrees?project=...` | Paginated working trees of the project's repository (sort `path,asc\|desc`); each says whether a run may use it and why not |
| POST `/runs` | JSON body or multipart (`run` JSON part plus `files`). `requestId` (1–128 letters, digits, underscores or hyphens), workflow, project and input. `input` is 0–4096 characters with CRLF and CR normalized to LF: one line without control characters when the workflow's Progress file uses `{input}`, otherwise descriptive text that may hold line breaks but no other control characters, recorded and sent to the agents as written. Optional attachments are staged server-side; the run view exposes ordered `{ name, path, sizeBytes }` only (no digests or staging paths). Optional `teamId` assigns named roles from the selected team. Roleless steps keep their saved agent. Optional `stepOverrides` maps exact workflow step names to agent IDs for this run. Overrides take precedence. Every step must resolve before launch. The run snapshots the resolved agents and both options participate in request replay. Workflow and task IDs are UUIDs. Where the run works is at most one of: `taskId` (an open task of that project: 404 unknown, 400 another project's, 409 finished, files gone or in use; no Setup), `newTask` (a task is created for the run only after every other check passed; the run starts with Setup and needs a setup agent. `{title}` is a title the owner typed, 1–80 characters on one line, and is never replaced. `{}` has the task called after the first 80 characters of the input and named later from the run's first step note by the session-naming CLI; a `title` that is present but blank is 400), or `worktreePath` of an existing worktree (404 unknown, 409 missing, unreadable by git, detached or in use). With none of them the run gets a worktree of its own that it removes when it completes, as before. A run never removes a task's worktree; snapshots definitions with `notesDir`; 400 on `input` when a configured progress file is absent from the repository's current commit or the chosen worktree. An `input` that is the progress file's whole path is accepted when the file as composed is absent and that path is present (`docs/{input}` with `docs/todos/x.md`): the run is then recorded with the part that replaces `{input}` (`todos/x.md`), which is the `input` the response returns; the refusal names both paths when neither is present. 400 on `input` also when the run's last step is a Test or Review & Test that loops back with no step but Setup before its loop, and the progress file has no `## Phase N` sections: such a run could never pass its closing check. The message names the Markdown files whose `**Spec**:` line is that file and the input to type for each. The `requestId` stays recorded with the input as sent; 400 on `project` when step guidance exceeds 4,000 characters; requestId replay is idempotent and conflicting reuse is 409. `startIn` (with `taskId` or `newTask`) names the repository of the task the run starts in: its working directory, and where its notes and progress file are; `newTask.repositories` lists the project's repositories a new task includes (1–9 names; `startIn`, when given, must be one of them and comes first). A `worktreePath` may also be the own checkout of one of the project's listed repositories. A task takes one unfinished run: a second start is 409 with reason `task_in_use`. The progress file of a new task is looked for in the checkout of the repository the run starts in. When it is not at that checkout's commit but is in its working files, the 400 on `input` says it is only in Main's uncommitted files. Optional `moveMainChanges: true` (only with `newTask`, else 400) accepts such a todo: nothing is pulled, the uncommitted changes of that checkout (ignored files excepted) are recorded as one commit on its HEAD, the new task's worktree is fast-forwarded to it, and only then is the checkout cleared, if it is still exactly as recorded. 409 when the checkout is not at the latest commit of the branch the task starts from (no task is made), when the changes cannot be read, when the task was made but could not take them (Main untouched), or when they are in the task but could not be removed from Main (the run is not started) `startIn` and `newTask.repositories` are part of what a `requestId` is recorded with: a replay that changes either is 409 |
| GET `/runs`, GET `/runs/:id` | `taskId` (null outside a task); `attachments` (ordered `{ name, path, sizeBytes }`, empty when none); `team` (`{ name, changed }`, or null for a run with no team: the team the run started with or was last given, `changed` once its lineup was changed after the start; a label only, separate from team scoring); persisted progress, steps (including `role`, `readOnly`, `approval`, and a looping step's `repeat.toStepIndex` and `roundsCompleted`, and `elapsedMs`, the milliseconds the step has worked over all its rounds and attempts), worktree state, allowed actions including `approve` and `sendBack`, `agentsDecide`, `decisionCount`, `notesDir`, and per-step `notePath` and latest `note`; `approvalRequest` is null except in `awaiting_approval`, when it contains `stepIndex`, `stepName`, and the latest note; `progress` is null or `{file, status, phaseCount, phase, tasksDone, tasksTotal}` (the last two count every phase, or are null) with status `in_progress`, `all_done`, `no_phases`, `missing`, or `unreadable`. A run started without a progress file follows the workflow's current setting; if its input does not compose a valid path, `progress` is null |

A matching start replay returns 200 with the same run, even after its task is renamed. The
comparison uses the original workflow, project, input, and place selector, with a typed title
trimmed. Changed parameters or reuse of an ID that predates start reservations returns 409.
A matching replay of an interrupted start can finish provisioning using its recorded open task.

A step the owner continued past its limit has status `limit_accepted`. With a queued agent on that step, Continue dispatches it on the selected agent as a new attempt. With no configured Progress file, a run's optional notes `plan.md` is read; a missing plan or one with no phase sections returns `progress: null`, while an unreadable plan retains its status. Configured files retain all existing statuses.
A loop step's `repeat` may carry `roundsPerPhase` (1–10, at most `max`). Each step adds `phaseBudgetState` (`off` without `roundsPerPhase`, `applied`, `no_plan` or `unreadable`), `phaseBudget` (null, or `{position, number, title, startRound, granted, allowance, used}`: `allowance` is `roundsPerPhase + granted`, `used` counts the round under way) and `limit` (null, `phase` or `overall`, the limit the step last paused at). `limitPause` adds `limit`, and at a phase limit `roundsPerPhase`, `phaseGranted`, `phaseTitle` and `phaseAllowance`.
`stopReason` also accepts `no_progress` when a looping run stops after two rounds without a newly ticked task. The run remains `stopped` and offers `resume` and `cleanup`.
A `complete` run view carries `afterRunChecks` when the run left something for its owner: `[{id, label, reason}]`, the checks no agent could settle and the ones the scope leaves to a person. None was counted as passed. The field is absent when there is nothing.
| GET `/runs/:id/decisions` | Paginated requests the run's agents settled themselves: step, pass, the questions listed, whether that list was cut, and the answer typed. Sort `createdAt,asc\|desc` (default `asc`); optional exact `stepIndex` filter; 404 for an unknown run |
| GET `/runs/:id/answers` | Paginated answers the owner gave when an agent asked: step, pass, the questions listed (null when the agent listed none) and the answer. Sort `createdAt,asc\|desc` (default `asc`); optional exact `stepIndex` filter; 404 for an unknown run |
| GET `/runs/:id/reviews` | Paginated owner reviews: step, attempt, `verdict` (`approved` or `sent_back`) and the send-back comment. Sort `createdAt,asc\|desc` (default `asc`); optional exact `stepIndex` filter; 404 for an unknown run |
| GET `/runs/:id/notes` | Paginated append-only notes: step, attempt, pass, status, summary and written content. Sort `createdAt,asc\|desc` (default `asc`, id tiebreaker); optional exact `stepIndex` filter; 404 for an unknown run |
| POST `/runs/:id/stop` | Stop automation; repeated Stop is idempotent |
| PUT `/runs/:id/team` | Send `expectedUpdatedAt` and one saved agent in `stepOverrides` to change an eligible node of an active run. Pending nodes use it on dispatch. An open pass keeps its agent and a completed node eligible for another round queues the choice until it is revisited. The run view reports the effective `agentId`/`agentName` and any queued `nextAgentId`/`nextAgentName`. Malformed or invalid fields return 400, a missing run returns 404, and stale requests return 409. Active runs accept a team, multiple overrides or both with `nextIteration: true`. Within a loop the current round keeps its agents, including steps still to come. The view marks these queued agents with `nextAgentRound: true` until loop-back or a granted round. Outside the loop an open step changes on its next pass and pending steps on dispatch. Active bulk/team edits without the flag and live automatic development changes return 409. Resumable runs still accept `teamId`, multiple overrides, or both. Assignments apply to the run and mark its existing team label changed. |
| POST `/runs/:id/resume` | Fresh attempt; refuses a missing worktree |
| POST `/runs/:id/continue` | Grant at a limit pause. The optional body `{ stepIndex, roundsCompleted, extraRounds, phaseGranted }` names the pause; `phaseGranted` (0–100) is the rounds already granted to the paused phase; at a phase limit a grant without it, or with a stale value, is refused with 409. A phase limit grants the phase its `roundsPerPhase` again; any other grants one round or pass. Bad fields return 400 each on its own field; a stale pause returns 409 |
| POST `/runs/:id/finish` | Finish a run paused at its closing verification step with items still open. No body fields; 409 when the run is not paused there. Needs the owner browser (`Origin` with `Sec-Fetch-Site: same-origin`), else 403. This stops callers that omit the headers, not a local process that forges them |
| POST `/runs/:id/answer` | Body `{ answer }` (1–4000 characters; new lines allowed, other control characters refused). Types the answer into the terminal of an agent that signalled NEEDS_INPUT and returns the run; 409 when the run is not waiting on such a request, the agent has stopped waiting, or another answer is being sent |
| POST `/runs/:id/approve` | Empty body or `{}`; append an approval review and advance the waiting run. Unknown fields are 400, unknown run is 404, and a run outside `awaiting_approval` is 409 |
| POST `/runs/:id/send-back` | Body `{ comment }` (1–4000 characters; new lines allowed, other control characters refused); append a send-back review and rerun the same step with a feedback file. Unknown fields are 400, unknown run is 404, and a run outside `awaiting_approval` is 409 |
| POST `/runs/:id/cleanup` | Close run. Remove a clean worktree without force; retain branch. For a run in an existing worktree it releases the worktree and removes nothing. Then closes the terminals the run's steps used, unless the run is still open because its worktree could not be removed. Returns the run with `terminalsClosed` and `terminalsNotClosed` (session ids); a terminal that could not be closed does not fail the request. A second call is 409 |

Agents/workflows filter by exact `name`, and runs by `status`, `project`,
`workflowId`, `taskId`, or `open=true|false`. A run is open until it is closed: a complete run
stays open while it sits finished in a task or in Main (worktree `external`), until the owner
closes it, another run starts in that worktree, or its task is finished. A complete run never
makes its worktree `in_use`. The task view filters by project; sidebar counts
page through all open runs. Definition conflicts and disallowed run actions return
409. Missing records return 404. Setup's clean-worktree guard and blocked cleanup
are represented in the returned run; clients must inspect run status even on HTTP 200.

Coverage: `server/__tests__/pipelines-api.test.js`, `pipeline-run-progress.test.js`, `pipeline-run-notes.test.js`, `pipeline-note-store.test.js`, `pipeline-review-store.test.js`, `pipeline-run-engine.test.js`,
`pipeline-run-store.test.js`, and client pipeline settings, run-hook and sidebar tests.

## Team improvements

CodeDeck serves these resources under `/api/pipelines/improvements/teams`. List responses use the shared pagination envelope, zero-based pages, size 1–100 (default 20), and the record ID as the stable sort tiebreaker. Invalid filters and sorts return a traced 400 problem detail.

| Resource | Contract |
| --- | --- |
| GET /scorecards | Scores grouped by team configuration and policy version. Filter by teamId and sort by name. Metric values can be null. |
| GET /runs | Attributed run summaries including mixed assignments. Filter by teamId or cardId and sort by at. |
| GET /runs/:id | Request, criteria, evidence excerpts, correction revision, delivery signature, and executed assignments. An unattributed or missing run returns 404. |
| GET /runs/:id/history | Page through the saved reviewer assessments and owner corrections, sorted by at. |
| POST /runs/:id/corrections | Supply the reviewed signature and revision, criterion text, verdict, and reason. A concurrent correction or changed delivery returns 409. |
| GET /trials | Recommendations, assignment progress, observed results and approval-time results. Filter by teamId and sort by at. |
| POST /trials/:id/decision | Supply revision and one of start, dismiss, stop, or adopt. Stale decisions return 409. Start enrolls up to five matching future runs. Adoption changes one saved team role. |

## Workflow quality

`GET /api/pipelines/improvements/quality` returns terminal workflow summaries across revisions.
Filter by `workflowId` and `taskId` (UUID), positive `revision`, and `verdict` (met, missed, unverified).
Use zero-based `page`, `size` 1–100 (default 20) and `sort=completedAt,desc` (default) or
`completedAt,asc`. The run ID breaks ties. The response contains `data` and `page`.
Each summary keeps workflow assessment state separate from team delivery scores. Only matching
completed, attributable, unmixed team deliveries have requirement counts, coverage and a verdict.
Other rows return null for these fields. Older records may have a null task ID. Confirmed link
counts remain null until attribution is available. No note text or review quotes are included.
Invalid fields return a single traced 400 problem. Unavailable scoring returns 503.
Controller coverage lives in the workflow improvement quality summaries group in
`server/__tests__/pipelines-api.test.js`.

### Later findings in Improvements

Under `/api/pipelines/improvements/quality`, GET accepts an optional `sourceRun` UUID to
restrict summaries to plausible origins and include the reason, candidate digest and eligible checks.
Optional `windowDays` (1–365) adds metrics across all matching deliveries with a pinned delivery
capability. Reviewer costs cover calls filtered by workflow and revision, including multi-run reviews.

GET `/links` filters by `sourceRun`, `originRun` (UUIDs) and `status` (proposed, confirmed,
rejected, retracted). Use the same paging as summaries and sort by createdAt, descending by
default. The response adds `gaps` with IDs on this page whose evidence no longer applies.

POST `/links` requires the private owner browser with same-origin provenance. Send operationId,
originRun, sourceRun, findingKey, expectedRevision (starting at zero for that triple), action
(propose, confirm, reject, retract), reason, proof, candidateDigest, checkId, severity and failure.
Include phase, risk, cause and prevention as text or null. See `shared/quality-links.mjs`.
A new revision returns 201 and exact replay returns 200. Correct by rejecting or retracting
then proposing again. Traced problems cover invalid fields (400), forbidden writes (403),
missing runs (404), conflicting replay, stale revision or evidence (409), and unavailable
history (503). HTTP tests are in the A12 cases of `server/__tests__/pipelines-api.test.js`.

### Reviewer benchmark comparisons

GET `/api/pipelines/improvements/quality/benchmarks` requires the evaluation UUID in
`evaluation`. Optionally filter by `class` (A04, A05, A06, A07, unknown, control).
Use zero-based page, size 1–100 (default 20), sort by id ascending (default) or descending.
Each data row contains the check ID, synthetic evidence, rubric revisions and expected,
current and candidate labels for workflow and delivery. Invalid filters return 400,
missing evaluations 404 and unavailable history 503 with traced Problem Details.

POST `/api/pipelines/improvements/proposals/:id/evaluation` with an empty JSON object
requires the owner browser. It spends up to two calls per reviewer within the daily budgets.
A separate owner approval on the decision route adopts the replacement for both reviewers.
Missing browser provenance returns 403. A stale result or insufficient budget returns 409.
See A13 in server/__tests__/pipelines-api.test.js and workflow-improvements.test.js.

### Launch and evidence contracts

Paths here use the `/api/pipelines` prefix. The existing GET `/preflight` checks repository eligibility. Dependency preview uses POST `/runs/preflight`.

| Operation | Request and result |
| --- | --- |
| POST `/runs/preflight` | Send the proposed start as `intent` plus `decisions` and `additions` arrays, empty for initial discovery. Filter by `critical` and `available` (true or false), sort by ID with `sort=id,asc` or `id,desc`. The response includes `data`, `page`, `digest`, `ready` and `pendingCount`. Readiness spans all dependencies even on a filtered page. |
| POST `/runs` | Optional `preflight` contains the reviewed SHA-256 digest and both arrays. An unchanged accepted request returns 200 on replay, a new start 201. Changed request identity, a stale digest or missing critical decision gives 409. Refresh the preview before submitting a changed request with a fresh request ID. Clients can omit preflight when no decision is needed. |
| GET `/runs/:id/quality` | No query fields. Returns the run summary, linked scope, coverage and current decision. `deferrableChecks` lists what the owner can defer in a delivery run: each open or deferred ID with `kind`, the latest `outcome` and `note`, and `deferred`. A missing run returns 404. |
| GET `/runs/:id/quality/records` | Filter by `kind`, `checkId` (1–128 characters), `status` (1–64) and `includeLinked` (true by default). Sort by `seq` (default ascending) or `createdAt` with asc or desc. Returns `data`, `page` and `corruptRecords`. Inspect incomplete evidence before treating a check as verified. |
| POST `/runs/:id/quality/dispositions` | The owner defers one check: `{checkId, reason}` (1–200 and 1–500 characters), no query fields, unknown fields refused. `checkId` is a requirement, a dependency or a check a Test step reported, among those `deferrableChecks` lists on `GET /runs/:id/quality`. Returns 201 with `{id, runId, seq, kind, checkId, action, reason, createdAt}`; an identical request replays with 200. Only the owner's browser may call it (`Origin` with `Sec-Fetch-Site: same-origin`); anything else gets 403. An unknown ID gives 400 on `checkId`, a check that failed 409, a missing run 404. |

Both collections use zero-based pages and size 1–100, default 20. Up to 100 distinct addition names (1–500 characters) and 500 decisions are accepted. Each decision has a unique dependency `id`, `action` (provide, replace, narrow or defer), `reason` and `value` (both 1–1000 characters on one line). Invalid fields produce a traced 400 problem. Unavailable checkout inspection returns 503. See `server/__tests__/pipelines-api.test.js` and `server/__tests__/pipelines-quality-api.test.js`.

Launching with owner decisions requires the private same-origin browser. Programmatic callers cannot supply a decision on the owner's behalf. Missing browser provenance returns 403.

### Saved built-in updates

GET `/api/pipelines/workflows/:id/builtin-update` returns a single review document with saved revision, target version, digest, nullable conflict and field differences (field, before, after). A renamed copy keeps its display name. Only an unchanged definition with a recorded baseline may be updated. POST the same path with just the reviewed digest from the owner browser to apply it. Success returns the new revision and version. Neither operation accepts query parameters. Invalid input returns 400, denied writes 403, a missing workflow 404 and stale, conflicting or unavailable updates 409. See the A09 explicit built-in update cases in `server/__tests__/pipelines-api.test.js`.

## Objective accounting

Measures the effort and the result of one objective over its retries and repairs. It is opt-in per run. The routes are served by `server/routes/objectives.js`, mounted in front of the pipelines router. Errors are traced Problem Details with `X-Trace-Id`; unknown query and body fields are 400 with every bad field listed, and other methods are 405.

**Start field.** `POST /api/pipelines/runs` accepts `objective: { "version": "objective-v1", "continuesRunId": <run UUID or null> }`. Without it nothing is recorded and the start behaves as before. With it, the run and its objective are written in one transaction; the objective ID is the reserved run ID of the first run. `continuesRunId` keeps the predecessor's objective and must name a run of the same project and purpose that has one, otherwise 400 on `objective.continuesRunId` before anything is kept.

| Route | Answer |
|---|---|
| GET `/api/pipelines/runs/:id/adaptive` | 200, the objective of that run: identity and run IDs, `revision`, `asOf`, scope and criteria counts, times in milliseconds, roles, coverage, tokens, costs, `complete`, `gaps` and `outcome` (verification, owner decision, reopenings). `ready` and `held` are null, except in an adaptive run whose board has reported: see [blocked repairs](#blocked-repairs). 404 for an unknown run or one without an objective. |
| GET `/api/pipelines/runs/:id/adaptive/records` | 200, a page of the objective's records. `kind` is `decision`, `work`, `hold`, `hypothesis`, `measurement`, `proof` or `progress` (`work` is empty for now; see [board records](#board-records)). Optional filters: `state` (a state of the given `kind`), `criterionId`, `memberId` and `round`. `page` 0 to 100000, `size` 1 to 100 (default 20), `sort=seq,asc` (default) or `seq,desc`. The answer repeats `throughSeq`; send it back to page one snapshot. |
| POST `/api/pipelines/runs/:id/adaptive/acceptance` | The owner's decision `{ operationId, verificationId, revision, decision: "accepted"\|"withdrawn", reason? }`. `reason` (up to 1,000 characters) is required to withdraw. 201, or 200 for a replay of the same operation, with `{ verificationId, revision, decision }`. 403 unless the request comes from the owner's browser. 409 for an operation ID reused with other values, a stale revision, a superseded or unverified result, or withdrawing what is not accepted. It never changes the run or the verification. |
| POST `/api/pipelines/runs/:id/adaptive/answers` | The owner's answer to a blocked repair, or decision about one protected question: see [blocked repairs](#blocked-repairs) and [owner decisions](#owner-decisions). |
| GET `/api/pipelines/improvements/objectives` | 200, `{ asOf, windowDays, summary, data, page }`. Filters `project`, `workflowId`, `purpose` (`work` by default, or `eval`), `from` (included) and `to` (excluded) on the intake time, and `windowDays` 0 to 365 (default 30). `sort=registeredAt,desc` (default) or `registeredAt,asc`. `summary` covers the whole filtered cohort, not the page. |

**Owner check.** The acceptance and answers routes check only that `Origin` is present and `Sec-Fetch-Site` is `same-origin`. It keeps ordinary agent and script requests out. A local process can send both headers, so it is no authentication: CodeDeck has no owner sign-in.

## Adaptive workflow

A workflow saved from the built-in source `adaptive-workflow` starts under `adaptive-v2`. One member starts development, Crew evaluates parallel work from the plan, and an independent agent verifies. Resume preserves the saved policy, including `adaptive-v1` for older runs. Availability follows [its release proof](#offering-the-workflow). Every other workflow keeps the behaviour described above. Paths use the `/api/pipelines` prefix.

| Route | For an adaptive workflow |
|---|---|
| POST `/runs/preflight` | Also accepts `attachments: [{ name, sizeBytes, digest }]`, up to 20, with the SHA-256 of each file. For another workflow the field is 400. The answer adds `adaptive: { policy, intent, progressFile, phase, obligationCount, obligations, attachments, profile, verifier }`. `intent` is `deliver` or `diagnose`; `progressFile` and `phase` (`{ number, heading }`) can be null; `obligations` holds the first 50 as `{ id, text, phase }`; `profile` is `{ name, limits }` and `verifier` is `{ name }`. A request that names phases of its todo ("Phase 2 of docs/todos/x.md", "only phase 2", "phase 2 and nothing more") is limited to them; a remark about a phase ("use two agents for phase 2") is not a limit, and neither is anything doubtful. `obligations` then holds their tasks alone and `phase` is the first open one among them. A named phase that has no tasks, or none open in all of those named, is 400 on `input`. |
| POST `/runs` | `preflight` is required. Without it, or when its digest is not the current one, the answer is 409 with the code `dependency_review_required` and the preview path. The digest also covers the intent, the obligations, the profile revision, the verifier and the attachments, whatever their order. |

**Refusals.** The preview and the start refuse the same things, before a task, worktree, run or terminal exists:

- 400 on `input`: a contradictory request, a todo that is missing or has no open task, more than one todo, or the internal plan of another run.
- 400 on `host`, `repositories`, `disabledSteps`, `verifier`, `developmentOptOut` or `workspace`: what one member and an independent verifier cannot do, all problems in one answer. `workspace` is a diagnosis of a checkout with uncommitted changes.
- 400 on `files`, at the start only: an attached `.md` or `.txt` file that is over 1 MiB or is not UTF-8.
- 409: automatic development is off, has no saved profile, or its profile does not use self staffing.

**What a start keeps.** The run's definition pins the reviewed obligations, their digest, the intent and the profile. Items found in attached `.md` and `.txt` files are added at the start; the digest covers those files by their bytes. The start is always measured: without an `objective` field it gets `{ "version": "objective-v1", "continuesRunId": null }`. The same `requestId` and body return the same run, also after the workflow was edited or deleted. A start that fails after its task was made answers with its `reservation` and can be sent again with the same ID and body.

**Team changes.** PUT `/runs/:id/team` keeps the one-member developer of the pinned intent on a stopped run. It answers 409 to `developmentOptOut: true` and 400 on `stepOverrides` for a verifier that also develops.

### Offering the workflow

`ADAPTIVE_RELEASE_PROOF` in `server/pipelines/adaptive-definition.js` names a local proof for each required safeguard, or null. While one is null the workflow is withheld. Every one is named now; `localReleaseEvidence` is `docs/reports/2026-12-28-adaptive-workflow-release.md`. To withdraw the workflow, set the entry that no longer holds back to null.

| Route | Withheld | Offered |
|---|---|---|
| GET `/builtin-workflows` | Not in the list | A row like any other built-in, `new` until the owner adds or dismisses it |
| POST `/builtin-workflows/adaptive-workflow/additions` and `/dismissals` | 409, naming the missing safeguards | 201 and 204; an addition is 409 when it is already saved |

It is not in `WORKFLOW_TEMPLATES`, so startup never saves it and never links a workflow to it by name. Withholding it later changes no saved workflow and no run: a saved copy shows `source.shipped: false` and can still be started until its owner deletes it.

### Board records

For a run with the pinned adaptive block, CodeDeck reads the staffing and investigation records of its members every 10 seconds into the journal of the run. GET `/runs/:id/adaptive/records` then lists:

| `kind` | From the board |
|---|---|
| `decision` | A staffing decision with its estimate, the projected times with and without the peer, and later its result; a stop that was requested, confirmed (with `stopLagMs`) or not confirmed |
| `hypothesis` | A proposed cause, its evidence and its state |
| `proof` | A focused check: its result, and whether it was reused |

A feed that cannot be read adds one `proof` record with the state `blocked` and `missing: [{ field: "staffing" \| "reuse" }]`, without the cause of the failure. Reading goes on where it stopped. The task view shows these records under **Adaptive activity**, with a filter by kind.

### Independent verification

These rules are for an adaptive run that delivers; the rules of every workflow still apply.

- Verify needs an agent and a terminal that did not develop in the run. This is checked at the start, at each dispatch and again at closing.
- Verify judges the candidate before it is shown the earlier conclusions. Without that first judgement on record the run does not close.
- Verify may change tests only. Its change is refused as a whole when it touches product code, deletes or switches off a test, or changes a link or another path whose content CodeDeck does not compare.
- A fault of a test or its evidence stays with Verify and is no round of Develop. Two such rounds in a row pause the run. A product `REPAIR` goes to Develop only with a failing `PROOF` of the same ID on this candidate.
- The run closes only when each pinned item has current proof, or is recorded as deferred, and no question to the owner is open.

### Trusted reviewers, trials and rollback

A proposed change to a saved Adaptive workflow needs an independent review, a trial the owner starts and the owner's approval. Paths use the `/api/pipelines/improvements` prefix. The PUT and POST routes take a request from the owner's browser only, otherwise 403.

| Route | Contract |
|---|---|
| GET `/trusted-agents` | `{ revision, agents: [{ agentId, agentRevision }] }`, in order. `revision` is 0 and the list empty until it is saved |
| PUT `/trusted-agents` | The same shape, up to 32 different saved agents. 409 for an old `revision`, or for an agent that is missing or was changed since |
| GET `/proposals/:id/corroboration` | `status` (`pending`, `corroborated`, `disputed`, `insufficient`, `stale` or `withdrawn`), `reviewer`, `selection` (`different_model` or `same_model`), `judgement`, `reason`, the `assessment` and the evidence for and against; after an adoption also `adoption`. 404 for an unknown proposal or one of another workflow |
| PUT `/experiments/plan/:id` | The plan of an Adaptive workflow also takes `developerId`, a saved agent. `agentId` is then the independent verifier. They must be different agents with different launch commands, and `challengerId` is refused beside it |
| POST `/experiments/start` | `{ proposalId, operationId }`, both UUIDs; answers `{ experiment }`. The same operation returns the same trial. 409 without a current corroboration, for a second trial of the same reviewed proposal, or when a holdout case was used before in this workflow |
| POST `/experiments/:id/approve` | `{ proposalId }`. Applies the change once, as a new revision, after a completed trial that recommends it. 409 when the workflow or the corroboration changed since |
| POST `/proposals/:id/rollback` | `{ revision, operationId }`, with the adopted revision. Restores the earlier instruction as another new revision: `{ operationId, revision }`. A replay gives the same answer. 409 when the workflow was changed after the adoption or it was rolled back already |

An experiment of an Adaptive workflow carries `team: { developer, verifier }`, each `{ id, name, revision }`. Both arms use this pair; a change of either agent voids the trial. `/experiments/:id/retry` is 409 for such a trial.

### Blocked repairs

When the members cannot repair a product rule, they hold it and ask the owner. The routes are those of [objective accounting](#objective-accounting).

**Reading.** GET `/runs/:id/adaptive` adds three fields once the board has reported: `ready` and `held` (how much unfinished work can go on and how much waits, or null when not reported) and `holds`. A run without any repair record has null counts and no `holds` field. While a hold is `open` or `answered`, the verification reads `blocked` and the run is not shown as complete. Each hold has:

| Field | Meaning |
|---|---|
| `questionId`, `boardId`, `boardQuestionId` | The question. `questionId` is `<boardId>:<boardQuestionId>` |
| `ruleId`, `key`, `risk` | The rule; `risk` can be null |
| `generation`, `revision` | What an answer has to name. The generation goes up each time the rule is held again |
| `reason` | `specialist_failed`, `no_specialist` or `owner_attempt_failed` |
| `question`, `options`, `remaining` | The text, suggested answers and the cases that still fail |
| `attempts` | `{ n, stage, assignee, approach, result, evidence }`; unknown values are null |
| `scope` | `{ pieces, dependants, free }`: blocked, waiting on it, going on. Null when not reported |
| `state`, `answer` | `open`, `answered` (stored, not yet taken by the board), `applied` or `superseded`; the answer or null |
| `seq`, `createdAt` | Its record in the journal |

**Records.** GET `/runs/:id/adaptive/records` lists `hold` records (`blocked`, `answered`, `applied`, `superseded`), the attempts and their results as `decision`, and the ready and held counts as `progress`.

**Answering.** POST `/runs/:id/adaptive/answers` takes `{ operationId, questionId, generation, revision, answer }`, all required. `answer` has 1 to 1,000 characters; line breaks are allowed.

| Status | When |
|---|---|
| 201 | Stored: `{ questionId, revision, state: "answered" }` |
| 200 | The same operation and values again, with the first reply |
| 400 | Bad or unknown fields, all listed |
| 403 | Not from the owner's browser, checked before the body is read |
| 404 | An unknown run, one without an objective, or an unknown question |
| 409 | An old generation or revision, a question that is not open, or an operation ID used for another answer |
| 413 | A body over 16 KB |

The answer is stored first and the reply does not wait until the members have it, so 201 does not say that it was applied: read the hold's `state`. One answer allows one attempt. A stopped, failed or complete run is handed nothing; the answer waits for Resume.

### Owner decisions

A new adaptive work run pins `definition.adaptive.decisions: "owner-v1"`, also written to `obligations.json`. Each question for the owner is then stored and decided by itself. A run without the field, and an eval run, keeps the older rules, and its responses have none of the fields below.

**Reading.** GET `/runs/:id/adaptive` of such a run adds:

| Field | Meaning |
|---|---|
| `clarifications` | Every open or answered question, and the latest 20 settled ones |
| `openQuestions`, `nextQuestionId` | How many nobody has answered, and the first of them or null |
| `delivery` | `working`, `waiting` (for the owner), `complete`, `failed` or `stopped` |
| `requested` | The number of required criteria |
| `deferred`, `extraVerified` | 0 for now |
| `held` | As reported by the board, or else the number of items an undecided question affects |
| `work` | What the members go on with and what waits, as their board last reported it, or null before it did |

Each clarification has:

| Field | Meaning |
|---|---|
| `questionId`, `boardId`, `boardQuestionId` | As for a hold. In a step without a board `boardId` is the run's ID |
| `generation`, `revision` | What a decision has to name. Other words raise the generation; every change raises the revision |
| `kind` | `intake`, `behaviour`, `acceptance`, `permission`, `conflict` or `expansion` |
| `state` | `open`, `answered` (stored, not yet taken by the board or step), `applied` or `superseded` |
| `prompt`, `options`, `evidence` | The text, up to 6 suggested answers, and what was checked |
| `recommendation`, `acceptable` | The advice or null, and whether it can be accepted as it stands. Never for a `permission` or an `expansion` |
| `targets`, `dependants` | The items it decides, at least one, and those that follow from it |
| `action`, `answer` | What was decided, or null |
| `seq`, `createdAt` | The record of its current version |

`work` has:

| Field | Meaning |
|---|---|
| `boardId`, `recordedAt` | The board that reported it, and when |
| `waiting`, `asked` | Why nothing more can go on: `answers`, `limit` or `service`, with the board's IDs of the questions. Null and an empty list while there is work |
| `items`, `total` | Items as `{ id, text, state, questionIds, ruleIds, after }`, and how many there are when not all are listed. `id` is the board's own (`T1`), not a requirement's |
| `items[].state` | `ready`, `building`, `held` (by the questions and blocked rules named), `later` (after the items in `after`), `stuck` or `built` |
| `budget` | `minutesUsed`, `minutesLimit`, `tokensUsed`, `tokensLimit` (null without a limit) and `unknownTurns`: with any of these the tokens are a minimum |

The board reports a change, not the passing of time, so `budget` is as of `recordedAt`. An idle wait adds no record.

GET `/runs/:id/adaptive/records` lists every version as a `hold` record with `type: "clarification"`. Its `state` is `blocked`, `answered`, `applied` or `superseded`, and `criterionId` finds it by any item it affects.

**Deciding.** POST `/runs/:id/adaptive/answers` takes one decision about one question:

- `{ operationId, questionId, generation, revision, answer }`, optionally with `action: "answer"`
- `{ operationId, questionId, generation, revision, action: "accept_recommendation" }`, without `answer`. The recommendation of that revision is stored as the answer.

The statuses are those of a blocked repair. A changed version, a question that is no longer open, a recommendation that cannot be accepted, a complete run, and an operation ID used for another question or other values are each 409 and store nothing. Another question may change without affecting this one. A question that its step withdraws or changes after the decision gets nothing: it becomes `superseded`, or `open` again when only its scope or evidence changed. That holds until the answer is sent: one that already stands in the terminal's input is taken out again. A decision grants no access: permissions keep their own mechanism.

**The older answer route.** POST `/runs/:id/answer` is 409 while the terminal shows a protected question, a request that names no declared question, or a technical question that also asks for access or for leave to delete, share or change something kept. The last one is settled by no answer: stop and resume the run, so that the permission is put as a question of its own. A request with only plain technical questions is answered there as before. It is 409 as well when the request changes while the answer is being typed; nothing is stored then.

## Workflow performance

The pipelines router serves read-only snapshots at `GET /api/pipelines/improvements/performance` and `GET /api/pipelines/improvements/performance/runs`. Both use the standard page envelope with an additional ISO timestamp `asOf`, zero-based `page` and `size` from 1 to 100 (default 20). The group filters `workflowId` (UUID), `revision` (positive integer) and `purpose` (work or eval) are optional for cards and required for run evidence.

Cards also accept `level` (action, watch, deferred, learning or stable) and sort by `level,asc` in that priority order by default or by name. The `deferred` level identifies completions whose only quality issue is checks the owner deferred or the run left for them. Those runs still count toward `risks` and remain unverified. Group identity breaks ties after name. Runs sort by `updatedAt,desc` by default or by ID. Both accept asc and desc. Unsupported parameters receive traced 400 Problem Details through the pipelines handler. A failed collection returns 503 until the next successful tick. The [response validators](../../shared/workflow-performance.mjs) cover both page types.

Both collections accept an optional period, `from` (included) and `to` (excluded), matched against a run's `updatedAt`. Each is a UTC time as `Date.prototype.toISOString` writes it, and either may be left out. A `to` that is not after `from` is a 400 on `to`. With a period the groups are scored again from its runs, the response repeats it as `period: { from, to }` with null for a missing side, and `settled` may exceed 10: every settled run of the period counts, medians cover all its timed completions, `baselineMs` is null, and each settled run has the window `current`. `kaizen.bottleneck`, `hypothesis`, `target` and `followUp` keep their windows of ten and five within the period. Without `from` and `to` nothing changes and there is no `period` field. See [time frames](../workflow-performance.md#time-frames-in-revision-history).

The cards collection accepts an optional `runId` UUID, combined with the other filters. It returns the card for the revision pinned to that run or an empty page if no group matches. It never substitutes the latest definition. Each card includes a `kaizen` object. Its `previousRevision` is an earlier positive revision or null, `escapes` and `loopRounds` are revision-wide counts, and `bottleneck`, `hypothesis`, `target`, `assessment` and `followUp` are nonempty text. The `verdict` is baseline, learning, improved, regressed, mixed or steady. See [revision comparisons](../workflow-performance.md#continuous-improvement-for-one-workflow) for the evidence windows.
