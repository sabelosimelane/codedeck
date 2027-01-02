# Workflow Pipelines — Feature Specification

**Version:** 1.0
**Date:** 2026-11-13
**Status:** Draft

## 1. Overview

CodeDeck's terminal workflow is a proof of concept: one command plus one reset command, repeated in a
terminal where an agent is already running, with state held only in backend memory
(`server/terminal-workflow.js`). This feature develops it into configurable **workflow pipelines**.

The owner defines **agents** (how to launch an agent CLI) and **workflows** (an ordered line of
**nodes**, each a prompt handed to one agent) in Settings, then triggers a **run** of a workflow on a
project. For each run CodeDeck:

1. creates a dedicated git worktree for the run,
2. prepares it with an automated **Setup** step performed by a small-model agent,
3. runs each node in the terminal tab of its agent inside that worktree — launching the agent CLI
   when it has no tab there yet, otherwise clearing it — submitting the prompt, and waiting for the
   agent's completion signal (§8.15),
4. removes the worktree when the run completes, provided nothing in it is uncommitted.

The existing loop engine (`createTerminalWorkflow`) becomes the per-step building block; the pipeline
is a layer above it. The per-terminal **Workflow** bar and its browser control messages were removed;
only pipeline runs use the loop engine.

### 1.1 Decisions this spec encodes

| Topic | Decision |
|---|---|
| Where a node runs | In the terminal tab of its agent in the run's worktree: a new tab with the agent CLI launched in it only when that agent has none there yet, otherwise the existing tab after the agent's reset command (§8.15; v1.0 opened a new tab for every node) |
| Agent | Named entry: name + interactive launch command written by the owner (it owns model, effort and permission flags) + reset command |
| Node | Name + agent + prompt text (may contain `{input}`) + repeat mode |
| Repeat | `once`, or `until_complete` with a maximum pass count; a repeat clears context with the agent's reset command and re-submits the same prompt in the same terminal |
| Workflow shape | A line of nodes. A node may loop back to an earlier node, repeating that group of nodes (§8.13, added after v1.0). No branching, no parallel nodes; loops do not nest or overlap |
| Who decides | Per workflow, `agentsDecide` (off by default): agents go with their own recommendations instead of pausing the run, and each such decision is recorded (§8.14, added after v1.0) |
| Pass limit | A repeating node that reaches its maximum without COMPLETE pauses the run; the owner chooses Continue or Stop |
| Persistence | Runs are stored in SQLite. A backend restart marks an unfinished run `interrupted` |
| Resume | Manual, on any unfinished run (`interrupted`, `stopped`, `error`): re-runs the current step in its own terminal, after clearing the agent there with its reset command, and carries on. An agent that has exited there is started again in the same terminal. A new tab is opened only when that terminal was closed (changed after v1.0, which always opened a fresh tab) |
| Worktree | Every run works in its own git worktree. There is no switch to turn this off |
| Worktree setup | Automated by a small LLM: a built-in Setup step run by the owner's chosen setup agent |
| Cleanup | On completion the worktree folder is removed only if nothing in it is uncommitted. The branch is always kept |
| Settings | The modal is widened and split into tabs; one tab is Workflows |

### 1.2 Out of scope for this version

- Remote projects and projects that are not the top level of a git working tree (§8.1).
- Branching, parallel nodes, and loops that nest or overlap (one loop back per group of nodes is supported, §8.13).
- Merging or deleting the run's branch.
- Automatic recovery of a run after a backend restart by reading the terminal screen.
- Agent CLIs without a screen profile in `server/agent-profiles/` (§8.4).
- Naming a node's tab after the node, pruning run history, limiting concurrent runs per project.

## 2. Domain Hierarchy

```mermaid
graph TD
  Settings[Pipeline settings<br/>setupAgentId] -.names.-> Agent
  Agent[Agent<br/>name, launch command, reset command]
  Workflow[Workflow<br/>name] --> Node[Node 1..32<br/>name, prompt, repeat]
  Node -.uses.-> Agent
  Project[Project<br/>existing: name, path, host] --> Run
  Workflow -.snapshotted into.-> Run
  Run[Run<br/>input, status, worktree] --> Step0[Step 0: Setup<br/>built-in prompt, setup agent]
  Run --> StepN[Steps 1..n: one per node]
  Step0 --> Session[Terminal session<br/>existing: project-N in tmux]
  StepN --> Session
```

A run owns a **definition snapshot** taken at start, so later edits or deletions of the workflow,
its agents or the setup agent never change a run in flight, and history shows what actually ran.

## 3. Feature Toggle

None. Workflow pipelines are always available. A run cannot start until a setup agent is chosen
(§8.1); that is a precondition, not a toggle.

## 4. Entities

All rows are validated **per field** when written and again when read back from SQLite. A row that
fails a read guard makes the operation throw, naming the table, row id and field (never a command's
or prompt's content). Each store module creates its own table with `CREATE TABLE IF NOT EXISTS`,
following `server/terminal-waiting-store.js`.

Shared text rule **single-line**: no character in `[\x00-\x1f\x7f]`. Shared text rule **multi-line**:
no character in `[\x00-\x08\x0b-\x1f\x7f]` (tab and line feed allowed) — the class the engine already
applies to its command (`server/terminal-workflow.js:19-20`).

### 4.1 Agent — table `pipeline_agents`

| Field | Type | Constraints | Default |
|---|---|---|---|
| `id` | TEXT PK | UUID v4, server-generated | — |
| `name` | TEXT | 1–64 chars after trim, single-line, unique case-insensitively | — |
| `launch_command` | TEXT | 1–2048 chars, non-blank, single-line | — |
| `reset_command` | TEXT | 1–256 chars, non-blank, single-line | UI pre-fills `/clear` |
| `revision` | INTEGER | ≥ 1, incremented on every update | 1 |
| `created_at`, `updated_at` | TEXT | ISO-8601 UTC | now |

The launch command is the interactive command for the CLI, e.g.
`codex --model gpt-6-sol -c model_reasoning_effort="high"`. CodeDeck does not parse it.

### 4.2 Workflow — table `pipeline_workflows`

| Field | Type | Constraints | Default |
|---|---|---|---|
| `id` | TEXT PK | UUID v4 | — |
| `name` | TEXT | 1–64 chars after trim, single-line, unique case-insensitively | — |
| `nodes` | TEXT (JSON array) | 1–32 nodes, order is execution order | — |
| `revision` | INTEGER | ≥ 1 | 1 |
| `created_at`, `updated_at` | TEXT | ISO-8601 UTC | now |
| `agents_decide` | INTEGER | 0 or 1; API field `agentsDecide` (boolean, required in request bodies). Added with `ALTER TABLE` to databases created before it; those workflows read as `false` | 0 |

**Node** (element of `nodes`); unknown fields are rejected:

| Field | Type | Constraints |
|---|---|---|
| `name` | string | 1–64 chars after trim, single-line, unique within the workflow case-insensitively |
| `agentId` | string | UUID of an existing agent |
| `prompt` | string | 1–8192 chars, non-blank, multi-line rule. `{input}` may appear zero or more times |
| `repeat` | object | `{ "mode": "once" }`, `{ "mode": "until_complete", "max": 1–100 }` or `{ "mode": "loop_back", "to": "<name of an earlier node>", "max": 1–100 }`. `max` is forbidden for `once` and required otherwise; `to` is allowed only for `loop_back`, matches a node name trimmed and case-insensitively, and is stored as that node's name. Two loops may not share a node (§8.13) |

### 4.3 Pipeline settings — table `pipeline_settings` (single row, `id = 1`)

| Field | Type | Constraints | Default |
|---|---|---|---|
| `setup_agent_id` | TEXT | null, or UUID of an existing agent | null |
| `revision` | INTEGER | ≥ 1 | 1 |

### Run notes

Every run created after this change snapshots `notesDir` as `.codedeck/runs/<first eight hex characters of run id>`; older rows are upgraded to `notesDir: null` and keep their previous behavior. At every step start, CodeDeck idempotently prepares the folder in the run worktree, writes `.codedeck/.gitignore` containing `*` and a newline only when absent, and writes a deterministic README. It verifies that Git ignores the README before launching an agent. Setup is told not to copy `.codedeck/` from the home checkout. Node guidance names the README and that step's `NN-<slug>.md` note path; Setup has no note. A guidance length over 2,000 characters rejects start before creating a run or worktree.

The README lists the workflow, input, ordered steps, agent names and note paths. It instructs each agent to read earlier notes and to write a note with a one-line `#` summary, completed work, decisions and reasons, remaining work, and relevant paths before its final signal. The folder is ignored by Git, belongs to the run, and may be deleted after the run. CodeDeck keeps the folder in worktrees it does not own.

The README also names `<notesDir>/plan.md`: if work has phases, steps keep `## Phase N: <title>` sections with `- [ ]` and `- [x]` tasks there. With no configured Progress file, a run with notes reads this plan as an optional progress source. Missing plans and plans without phase sections produce `progress: null`; unreadable plans retain the existing `unreadable` status. A snapshot Progress file wins over the workflow's current setting, which wins over the notes plan. Older runs with `notesDir: null` retain their prior behavior.

The shared Bug fix and Feature build templates have no saved server state or agent IDs. The owner chooses agents and saves through the normal workflow create path. Bug fix has Analyse and Specify read-only approval gates, followed by Develop, Review, Test looping to Develop for at most five rounds, and Commit. Feature build has a read-only Plan approval gate, followed by Develop, Review, Test looping to Develop for at most twelve rounds, and Commit; Plan writes the notes plan and Test ticks or unticks its tasks. Feature from requirements has the same build loop behind three steps: Requirements (read-only, always asks the owner), Specify (writes the specification file in the repository, so it is not read-only; approval gate) and Plan (read-only approval gate, writes the notes plan from the specification). It has no Progress file, because its input is a description and the file it would name does not exist when the run starts. Duplicate opens an unsaved new workflow with copied settings, nodes, and agents. Template and duplicate names receive a numeric suffix when already taken.

`pipeline_run_notes` is an append-only SQLite table with `id`, `run_id`, `step_index`, `step_name`, `attempt`, `pass`, `status`, `summary`, `content`, and `created_at`. At the end of each node pass, CodeDeck reads only a regular file whose resolved and real path stay inside the worktree, with a 262,144-byte limit. It records `written` for changed content, `unchanged` for identical content, or `missing`, `unreadable`, or `too_large`. Only `written` rows carry summary and content. Errors are warned once and do not change run state. Before cleanup, a final sweep stores any newly changed note.

All run responses include `notesDir`, each step's `notePath`, and the latest note status, summary, attempt, pass, and timestamp. `GET /api/pipelines/runs/:id/notes` returns paginated notes, sorted by `createdAt,asc|desc` with id tiebreaker and optional exact `stepIndex` filter. Unknown runs return 404; invalid pagination, filters, and sorts return a problem document. The runs bar shows a newest-first notes panel and warns when a step's latest pass left no new readable note.

### Step options and owner approval

Each workflow node stores and returns `readOnly` and `approval` booleans. Requests may omit either, which means false; a present non-boolean value is a field error. A node with `repeat.mode = loop_back` cannot have `approval: true`, though `once`, `until_complete`, and nodes inside a loop can. Stored older workflows and run snapshots backfill both fields to false; present invalid stored values fail validation. Setup always has false for both options.

A read-only node receives the instruction to write only inside its run notes folder: its note, and a plan when its instructions ask for one. A run without a notes folder is told to change nothing in the worktree. This is guidance, not filesystem enforcement.

When an approval node completes its single pass or reports COMPLETE in `until_complete`, the engine records its note, then sets both run and step to `awaiting_approval`. The step index and worktree remain in place. At the pass limit without COMPLETE, `until_complete` still becomes `limit_paused`; Continue grants one more pass on the same step. Actual step success still requests owner approval. A gated node inside a loop pauses on each round. Let agents decide does not approve a gate.

The runs bar shows the latest note and its full content for the waiting step. **Approve** records an `approved` review and advances or completes and cleans up. **Send back** requires a 1–4000 character comment, records `sent_back`, resets the step's agent, and starts a new attempt in its terminal (replacing a closed terminal). The step guidance directs the agent to `NN-<slug>.feedback.md` immediately after the notes sentence. At each start, CodeDeck deterministically rewrites that file inside the ignored notes folder from all send-back reviews for that step, in time order. It writes no file or sentence when there are none.

`pipeline_run_reviews` is append-only: `id`, `run_id`, `step_index`, `step_name`, `attempt`, `verdict` (`approved` or `sent_back`), `comment` (null for approval), and `created_at`; the `(run_id, id)` index preserves review order. Both owner endpoints serialize with other run actions and reject unknown runs (404), invalid bodies (400), and runs outside `awaiting_approval` (409). Run responses include `approvalRequest: null` except while waiting, when it is `{ stepIndex, stepName, note }`, and `actions.approve` and `actions.sendBack` are true only while waiting. This state survives restart, can be stopped, and keeps its terminal reserved. Mobile attention and the sidebar treat it as waiting for the owner; an input-requested phone notification takes precedence if completion and the new input need are observed together.

### 4.4 Run — table `pipeline_runs`

| Field | Type | Constraints |
|---|---|---|
| `id` | TEXT PK | UUID v4 |
| `request_id` | TEXT UNIQUE | `^[\w-]{1,128}$`, client-generated idempotency key |
| `workflow_id` | TEXT | UUID (the workflow may later be deleted; the snapshot is authoritative) |
| `project` | TEXT | project name at start |
| `input` | TEXT | 0–4096 chars, single-line |
| `status` | TEXT | run status enum (§5.1) |
| `stop_reason` | TEXT | `user`, `terminal`, `no_progress`, or `active_time_budget` when `status = stopped`. Null otherwise. |
| `current_step_index` | INTEGER | 0 ≤ index < number of steps |
| `error` | TEXT | non-null exactly when `status = error`; ≤ 2000 chars |
| `definition` | TEXT (JSON) | definition snapshot (below), re-validated on read |
| `steps` | TEXT (JSON array) | one progress record per step; length equals the snapshot's step count |
| `home_path` | TEXT | absolute path of the home repository |
| `worktree_path` | TEXT | absolute path chosen at start |
| `worktree_branch` | TEXT | branch name chosen at start |
| `base_commit` | TEXT | null until the worktree is created, then a 40-hex commit id |
| `worktree_state` | TEXT | worktree state enum (§5.3) |
| `worktree_detail` | TEXT | null, or ≤ 2000 chars explaining a blocked removal |
| `created_at`, `updated_at` | TEXT | ISO-8601 UTC |
| `finished_at` | TEXT | null until the status is `complete`, `stopped` or `error` |

**Definition snapshot:**

```json
{
  "workflowId": "…", "workflowName": "Feature", "workflowRevision": 3,
  "steps": [
    { "kind": "setup", "name": "Setup", "prompt": "<built-in setup prompt, §8.5>",
      "repeat": { "mode": "until_complete", "max": 3 },
      "agent": { "id": "…", "name": "haiku", "launchCommand": "…", "resetCommand": "/clear" } },
    { "kind": "node", "name": "Develop", "prompt": "/feature-dev docs/todos/x.md",
      "repeat": { "mode": "until_complete", "max": 20 },
      "agent": { "id": "…", "name": "codex-sol-high", "launchCommand": "…", "resetCommand": "/clear" } }
  ]
}
```

Node prompts in the snapshot are already composed: every `{input}` is replaced by the run's input in
a single pass (`replaceAll`), so an input containing `{input}` is not expanded again.

**Skill prefix (added after v1.0).** A prompt names a skill as `/name` at its start. When a step's
agent becomes ready, the engine reads `skillPrefix` from the agent profile that matched the screen
(`$` for Codex, `/` for Claude, Cursor, agy and Muse) and sends a leading `/name` (name of letters,
digits, `_` and `-`, followed by white space or the end) with that prefix. Nothing else in the
prompt changes, and the snapshot keeps the prompt as written. A ready profile without a valid
`skillPrefix` fails the run.

**Step progress record:**

| Field | Type | Constraints |
|---|---|---|
| `status` | string | step status enum (§5.2) |
| `sessionId` | string or null | `^<project>-\d+$` once a terminal exists |
| `priorSessionIds` | string[] | terminals of earlier attempts, oldest first |
| `attempt` | integer | ≥ 0; incremented each time the step is (re)started |
| `iteration` | integer | ≥ 0; passes made in the current attempt |
| `detail` | string or null | ≤ 2000 chars, e.g. the last readiness reason |
| `startedAt`, `finishedAt` | string or null | ISO-8601 UTC |

## 5. Enums

### 5.1 Run status

| Value | Meaning |
|---|---|
| `pending` | Accepted; the worktree is being created or the first terminal is being opened |
| `running` | A step is launching or working |
| `needs_input` | The current step's agent is waiting for the owner (a dialog of its CLI, at launch or during a pass, or a NEEDS_INPUT signal) |
| `awaiting_approval` | A gated step finished and is waiting for the owner's Approve or Send back action |
| `limit_paused` | A repeating step reached its maximum pass count without COMPLETE; waiting for Continue or Stop |
| `interrupted` | The backend restarted while the run was `pending`, `running` or `needs_input` |
| `stopped` | Stopped by the owner (`user`), by the terminal or loss of its attachment (`terminal`), by the loop guard (`no_progress`), or at the active verification and repair budget (`active_time_budget`). |
| `error` | The run could not continue; `error` says why |
| `complete` | Every step finished |

```mermaid
stateDiagram-v2
  [*] --> pending: POST /runs
  pending --> running: worktree created, step 0 terminal attached
  running --> needs_input: CLI dialog or NEEDS_INPUT signal
  running --> awaiting_approval: gated step finished
  awaiting_approval --> running: Approve or Send back
  awaiting_approval --> complete: Approve last step
  needs_input --> running: owner answers in the terminal
  running --> running: step done, next step starts
  running --> limit_paused: repeat maximum reached without COMPLETE
  limit_paused --> running: Continue (more steps remain)
  limit_paused --> complete: Continue (it was the last step)
  running --> complete: last step done
  pending --> error
  running --> error
  needs_input --> error
  pending --> stopped: Stop
  running --> stopped: Stop
  needs_input --> stopped: Stop
  awaiting_approval --> stopped: Stop
  limit_paused --> stopped: Stop
  interrupted --> stopped: Stop
  pending --> interrupted: backend restart
  running --> interrupted: backend restart
  needs_input --> interrupted: backend restart
  interrupted --> running: Resume
  stopped --> running: Resume
  error --> running: Resume
  complete --> [*]
```

`limit_paused` and `awaiting_approval` survive a backend restart unchanged: nothing in memory is needed to act on them.

### 5.2 Step status

`pending`, `launching`, `running`, `needs_input`, `awaiting_approval`, `complete`, `limit_reached`, `failed`, `stopped`,
`interrupted`. A step is finished when it is `complete` or `limit_reached`.

### 5.3 Worktree state

| Value | Meaning |
|---|---|
| `not_created` | The worktree does not exist yet |
| `present` | The worktree exists on disk |
| `removed` | Cleanup removed it (or there was nothing to remove) |
| `removal_blocked` | Git refused to remove it; `worktree_detail` says why |
| `external` | An existing worktree the owner chose for the run. CodeDeck did not create it and never removes it |
| `released` | The run no longer uses its `external` worktree (run complete, or dismissed); nothing was removed |

**Existing worktrees (added after v1.0).** `GET /worktrees?project=` lists the working trees git
reports for the project's repository (`path,asc` by default; `page`/`size` as other collections).
Each item has `path`, `name`, `branch` (null when detached), `head`, `current` (the project's own
checkout), `dirty` (null when the directory is missing or git cannot read it), `selectable` and `reason`
(`missing`, `unreadable`, `detached` or `in_use`, else null). `unreadable` is a directory git lists
but cannot open as a working tree, for example after its repository moved. `POST /runs` accepts an optional absolute `worktreePath` that
must equal one of those paths: unknown → 404, not selectable → 409. Such a run starts in
`external` with the worktree's branch and HEAD as `worktree.branch` and `baseCommit`, has no Setup
step and needs no setup agent. Completion and the cleanup action move it to `released` without
calling git; Resume is allowed from `external` and refused when the directory is gone. A worktree is
`in_use` while an open run (§6.1) references its path, whichever run created it.

## 6. API Endpoints

One router, `server/routes/pipelines.js`, created by `createPipelinesRouter(deps)` and mounted with
`app.use(...)` like `server/routes/terminal-waiting.js`. Base path `/api/pipelines`. The prefix is
added to the list that bypasses the global JSON parser in `server/index.js`; the router owns its own
`express.json({ limit: '512kb' })`, a per-request trace id returned as `X-Trace-Id`, a catch-all 404,
and one RFC 9457 error handler for every route under the base path.

| Method | Path | Action | Success |
|---|---|---|---|
| GET | `/agents` | List agents | 200 |
| POST | `/agents` | Create an agent | 201 |
| GET | `/agents/:id` | Get an agent | 200 |
| PUT | `/agents/:id` | Replace an agent (requires `revision`) | 200 |
| DELETE | `/agents/:id` | Delete an agent | 204 |
| GET | `/workflows` | List workflows | 200 |
| POST | `/workflows` | Create a workflow | 201 |
| GET | `/workflows/:id` | Get a workflow | 200 |
| PUT | `/workflows/:id` | Replace a workflow (requires `revision`) | 200 |
| DELETE | `/workflows/:id` | Delete a workflow | 204 |
| GET | `/settings` | Get pipeline settings | 200 |
| PUT | `/settings` | Set the setup agent (requires `revision`) | 200 |
| GET | `/preflight?project=<name>` | Report whether a run can start on the project | 200 |
| GET | `/runs` | List runs | 200 |
| POST | `/runs` | Start a run | 201 (200 on replay) |
| GET | `/runs/:id` | Get a run | 200 |
| POST | `/runs/:id/stop` | Stop a run | 200 |
| POST | `/runs/:id/resume` | Resume an unfinished run | 200 |
| POST | `/runs/:id/continue` | Grant one more round or pass at a limit pause; optional body `{stepIndex, roundsCompleted, extraRounds?}` | 200 |
| POST | `/runs/:id/cleanup` | Remove (or retry removing) the run's worktree | 200 |

### 6.1 Collections

Zero-based `page` (default 0, max 100000), `size` (default 20, max 100), `sort=field,asc|desc`, with
`id` appended as the stable tiebreaker. Unknown query fields, unknown sort fields and out-of-range
values return 400 with field errors. The response is `{ data, page: { currentPage, size,
totalElements, totalPages, hasNextPage } }`.

| Collection | Exact-match filters | Sort fields | Default sort |
|---|---|---|---|
| `/agents` | `name` | `name`, `updatedAt` | `name,asc` |
| `/workflows` | `name` | `name`, `updatedAt` | `name,asc` |
| `/runs` | `status`, `project`, `workflowId`, `open` (`true`/`false`) | `createdAt`, `updatedAt`, `status` | `createdAt,desc` |

A run is **open** while it still needs or allows an owner action: any status other than `complete`
with `worktree_state` in `not_created`, `present` or `removal_blocked`, or `complete` with
`worktree_state = removal_blocked`.

### 6.2 Errors

Every failure is `application/problem+json` with `type`, `title`, `status`, `detail`, `timestamp`,
`error`, `message`, `path`, `traceId`; every 400 also carries `errors: [{ field, message }]` listing
all failed fields at once. A 500 never exposes its cause; the cause is logged with the trace id.
Commands and prompts are never logged.

| Condition | Status |
|---|---|
| Validation failure, unknown body field, malformed JSON | 400 |
| Body over 512 KB | 413 |
| Unknown agent, workflow, run, or (for `/preflight` and `POST /runs`) project | 404 |
| Duplicate agent or workflow name | 409 |
| `revision` does not match the stored revision | 409 |
| Deleting an agent used by a workflow, or the current setup agent | 409 |
| `POST /runs` with a `requestId` already used with a different body | 409 |
| `POST /runs` when a start precondition fails (§8.1) | 409 |
| An action not allowed in the run's current state (§8.8) | 409 |

No endpoint makes an outbound network call (git and tmux run locally; remote projects are refused),
so the circuit-breaker rule of the global API standard does not apply.

## 7. Request/Response Schemas

**Agent** — `POST /agents` body is `{ name, launchCommand, resetCommand }`; `PUT` adds `revision`.

```json
{ "id": "6f1c…", "name": "codex-sol-high",
  "launchCommand": "codex --model gpt-6-sol -c model_reasoning_effort=\"high\"",
  "resetCommand": "/clear", "revision": 1,
  "createdAt": "2026-11-13T11:00:00.000Z", "updatedAt": "2026-11-13T11:00:00.000Z" }
```

**Workflow** — `POST /workflows` body is `{ name, nodes }`; `PUT` adds `revision`.

```json
{ "id": "a2d0…", "name": "Feature", "revision": 3,
  "nodes": [
    { "name": "Develop", "agentId": "6f1c…", "prompt": "/feature-dev {input}",
      "repeat": { "mode": "until_complete", "max": 20 } },
    { "name": "Test", "agentId": "9b77…", "prompt": "/feature-test {input}",
      "repeat": { "mode": "once" } }
  ],
  "createdAt": "…", "updatedAt": "…" }
```

**Settings** — `PUT /settings` body is `{ setupAgentId, revision }`.

```json
{ "setupAgentId": "c410…", "revision": 2 }
```

**Preflight**

```json
{ "project": "codedeck", "eligible": false,
  "reasons": [ { "code": "setup_agent_missing", "message": "Choose a setup agent in Settings → Workflows." } ],
  "branch": "main", "head": "15b9b47…", "dirty": true }
```

`reasons[].code` is one of `project_remote`, `not_git_toplevel`, `setup_agent_missing`. `branch` is
null on a detached HEAD; `branch`, `head` and `dirty` are null when the project is not eligible for a
git reason. `dirty` is a warning, never a reason.

**Start a run** — `POST /runs`

```json
{ "requestId": "run-3f2a9c", "workflowId": "a2d0…", "project": "codedeck",
  "input": "docs/todos/2026-11-13-134947-workflow-pipelines.md" }
```

**Run view** (returned by every run endpoint)

```json
{ "id": "0d9e4b1a-…", "requestId": "run-3f2a9c", "workflowId": "a2d0…", "workflowName": "Feature",
  "project": "codedeck", "input": "docs/todos/…", "status": "running", "stopReason": null,
  "error": null, "currentStepIndex": 1,
  "steps": [
    { "index": 0, "kind": "setup", "name": "Setup", "agentName": "haiku",
      "repeat": { "mode": "until_complete", "max": 3 }, "status": "complete",
      "sessionId": "codedeck-7", "priorSessionIds": [], "attempt": 1, "iteration": 1,
      "detail": null, "startedAt": "…", "finishedAt": "…" },
    { "index": 1, "kind": "node", "name": "Develop", "agentName": "codex-sol-high",
      "repeat": { "mode": "until_complete", "max": 20 }, "status": "running",
      "sessionId": "codedeck-8", "priorSessionIds": [], "attempt": 1, "iteration": 4,
      "detail": null, "startedAt": "…", "finishedAt": null }
  ],
  "worktree": { "path": "/Users/me/git/worktrees/codedeck-feature-0d9e4b1a",
    "branch": "workflow/feature-0d9e4b1a", "baseCommit": "15b9b47…", "state": "present", "detail": null },
  "inputRequest": null,
  "actions": { "stop": true, "resume": false, "continue": false, "cleanup": false, "answer": false },
  "createdAt": "…", "updatedAt": "…", "finishedAt": null }
```

`actions` is computed by the backend from §8.8 so the client never decides which buttons are valid.
Launch commands, reset commands and prompts are not part of the run view.

**Problem document**

```json
{ "type": "about:blank", "title": "Validation Error", "status": 400,
  "detail": "One or more fields failed validation.", "error": "Validation Error",
  "message": "One or more fields failed validation.", "timestamp": "2026-11-13T11:00:00.000Z",
  "path": "/api/pipelines/workflows", "traceId": "4bf92f35-…",
  "errors": [ { "field": "nodes[1].repeat.max", "message": "Use a whole number from 1 to 100" } ] }
```

## 8. Behavioral Rules

### 8.1 Starting a run

`POST /runs` validates the body, then checks, in this order:

1. `requestId` replay: the same `requestId` with the same `workflowId`, `project` and `input` returns
   the existing run with 200; with a different body, 409.
2. The workflow and the project exist (404 otherwise).
3. The project is local — it has no `host`, or its `host` is `local`, the same test
   `server/host-runtime-resolver.js` applies (409 `project_remote`).
4. The project path is the top level of a git working tree: `git -C <path> rev-parse
   --show-toplevel` equals the real path of the project (409 `not_git_toplevel`).
5. A setup agent is chosen (409 `setup_agent_missing`).
6. `input` is non-empty when any node prompt contains `{input}` (400 on `input`).
7. Every composed node prompt is at most 16384 chars, the engine's command limit (400 on `input`).

It then stores the run as `pending` with its definition snapshot, chosen worktree path and branch,
`worktree_state = not_created`, and returns 201. Creating the worktree and everything after it
happens after the response. `GET /preflight` evaluates checks 3–5 and reports the checkout's branch,
HEAD and whether `git status --porcelain` is non-empty.

**Names.** With `shortId` = the first 8 hex characters of the run id and `slug` = the workflow name
lower-cased with every run of characters outside `[a-z0-9]` replaced by `-`, trimmed of `-`, cut to
32 chars:

- home repository = the parent directory of `git rev-parse --path-format=absolute --git-common-dir`
- worktree path = `<parent of home repository>/worktrees/<home repository folder name>-<slug>-<shortId>`
- branch = `workflow/<slug>-<shortId>`

When `slug` is empty the `<slug>-` part is omitted from both.

### 8.2 Worktree lifecycle

Implemented in `server/pipelines/run-worktree.js` with an injected `execFile` (argument arrays, no
shell), each call with an explicit timeout.

- **Create** (first engine action of a run whose `worktree_state` is `not_created`): record
  `git rev-parse HEAD` of the project checkout as `base_commit`, then run
  `git -C <home> worktree add <worktree_path> -b <branch> <base_commit>`. Success sets
  `worktree_state = present`. Failure sets the run to `error` with git's message.
- **Terminals** for every step are created with the worktree path as their working directory while
  keeping the project's `${project}-N` session id, so they are tabs of the project.
- **Cleanup** runs automatically when a run becomes `complete`, and on demand through
  `POST /runs/:id/cleanup`. It runs `git -C <home> worktree remove <worktree_path>` — never with
  `--force`. Verified behaviour of git this relies on: the command succeeds and discards ignored
  files when only ignored files remain; it exits non-zero with "contains modified or untracked
  files" when a tracked file is modified, a new file is staged, or an untracked file exists; it
  succeeds and keeps the branch when the worktree is clean but its commits are unmerged.
  - Success → `worktree_state = removed`.
  - Refusal → `worktree_state = removal_blocked`; `worktree_detail` holds git's message followed by up
    to 20 paths from `git status --porcelain` (paths only, never file contents). The run's status does
    not change.
  - For a run whose `worktree_state` is `not_created`, cleanup makes no git call and sets `removed`.
- The branch is never deleted or merged by CodeDeck.
- The cleanup the owner asks for (`POST /runs/:id/cleanup`, **Close run**) closes the terminals the
  run's steps used once the run is closed: each step's `sessionId` and `priorSessionIds`, where the
  terminal is still open, was started in the run's worktree (a session id is given out again after a
  restart, so a recorded id can name a later terminal elsewhere) and is not recorded by another open
  run. The response adds `terminalsClosed` and `terminalsNotClosed`. A run left `removal_blocked`
  is still open and keeps its terminals. The automatic cleanup on `complete`, the release of a
  finished run when another starts in its worktree, and a task being finished do not go through
  this: the first two leave the terminals open, the last closes all of the task's terminals.

### 8.3 Running one step

```mermaid
sequenceDiagram
  participant E as Run engine
  participant S as Session starter
  participant W as ws-handler (background attach)
  participant T as tmux terminal
  participant L as Loop engine (createTerminalWorkflow)
  E->>S: start(project, cwd = worktree)
  S-->>E: sessionId
  E->>W: attachBackgroundSession(sessionId)
  W-->>E: write / observe / release
  E->>T: type launch command, Enter after 100 ms
  loop every 1 s, up to 120 s of "waiting"
    E->>T: read execution state and visible screen
  end
  E->>L: start({ requestId, command: prompt, resetCommand, maxIterations })
  L->>T: paste prompt + signal instruction, Enter
  T-->>L: output containing the signal
  L-->>E: state (complete / needs_input / stopped + limitReached / error)
  E->>W: release()
```

- A step always gets a **new** terminal. Repeats of a step reuse that step's terminal.
- The engine never advances inside the loop engine's `notify` call stack; each run's transitions are
  serialised on a promise chain.
- The loop-engine `requestId` for a step attempt is `run-<runId>-<stepIndex>-<attempt>`.
- When a step finishes, the engine releases its attachment. The tmux session and its tab stay.

### 8.4 Launch and readiness

The launch command is typed through the attachment followed by `\r` 100 ms later. The engine then
polls the runtime directly every second (not through the 2.5 s status cache) and classifies:

| Result | Condition | Effect |
|---|---|---|
| `ready` | execution reason `agent_prompt_idle` **and** the matched profile's `promptVisible(lines)` is true | start the loop engine |
| `needs_input` | execution reason `agent_needs_input` (trust or permission dialog) | run `needs_input`; the 120 s clock pauses; polling continues |
| `exited` | the foreground command was not a shell and is now a shell prompt | run `error`: "The launch command for agent <name> exited." |
| `closed` | the session entry is gone or not alive | run `error`: "The terminal closed while launching agent <name>." |
| `waiting` | anything else | keep polling |

After 120 s of accumulated `waiting` the run becomes `error`, naming the agent, the last execution
reason and the foreground command. There is no quiet-timer or other fallback: an agent CLI without a
screen profile, or a dialog the profile does not recognise, always ends in this error.

The limit is on a launch. When a step returns to a terminal where its agent already runs (§8.13,
§8.8 Resume and send back) and that agent is still in a turn (execution reason `agent_working` or
`agent_delegated`), the clock does not run: the engine waits until the agent is at its prompt,
however long that takes, and only Stop or the terminal closing ends the wait. Any other `waiting`
reason there still counts towards the 120 s, and so does everything after the agent had to be
launched again in that terminal.

`promptVisible(lines)` is a new export on each profile in `server/agent-profiles/` because a profile
matched by its foreground command reports idle before its prompt is drawn.

**Dialogs during a pass.** A CLI can show a dialog after the prompt was sent (Codex shows "Hooks need
review" a moment after its prompt appears; a permission or question form can appear at any time), and
no signal follows until it is answered. While a step's loop is running the engine therefore reads the
same execution state every 2 s: `agent_needs_input` puts the run in `needs_input` with a `null`
`inputRequest`, and the run returns to `running` when the dialog is gone or the loop reports
anything. The dialog is answered in the terminal; it is never answered for the owner, also when the
workflow lets agents decide. A request the agent signalled is left as it is while a dialog is shown.

### 8.5 The Setup step

Step 0 of every run. It uses the snapshot of the setup agent, `repeat = { until_complete, max 3 }`,
and this fixed prompt (with the two paths substituted):

```
You are preparing a fresh git worktree so that work can be built and tested in it.
Home checkout (read-only source of local files): <home_path>
Worktree (your current directory, the only place you may change): <worktree_path>

1. Work out how this project installs its dependencies (lock files, build files, README, agent
   instruction files) and install them in the worktree.
2. Find files in the home checkout that git ignores and that the project needs locally to build,
   test or run (for example .env.local, local.properties, service-account files). Copy each one to
   the same relative path and the same name in the worktree. Do not copy dependency or build output
   directories; install or build those in the worktree instead.
3. Never print, summarise or log the contents of a copied file. Copy with file operations only.
4. Do not create, modify or delete tracked files, do not commit, and change nothing in the home
   checkout.
5. Finish by running `git status --short` in the worktree. It must print nothing.

If you cannot tell what the project needs, or a step fails, report NEEDS_INPUT and say what is missing.
```

When the Setup step finishes, the engine runs `git status --porcelain` in the worktree. Any output
makes the run `error`: "Setup left uncommitted changes in the worktree", followed by up to 20 paths.

### 8.6 Repeat and the pass limit

`createTerminalWorkflow.start` accepts an optional `maxIterations` (integer 1–100). When a CONTINUE
signal arrives on pass number `maxIterations`, the loop engine finishes with status `stopped` and
`limitReached: true` instead of resetting. `snapshot()` gains `iteration` and `limitReached`. No new
status value is added. The per-terminal bar and its browser control messages were removed; only
pipeline runs start the loop engine.

| Step repeat | `maxIterations` | COMPLETE | Limit reached |
|---|---|---|---|
| `once` | 1 | step `complete`, advance | step `complete`, advance |
| `until_complete`, max N | N | step `complete`, advance | step `limit_reached`, run `limit_paused` |

From `limit_paused`, **Continue** grants the pause on screen exactly one more round (or pass)
and the run goes back to work; it never advances past the capped step and never completes the
run. **Stop** stops the run with the pause preserved. A grant names its pause (`stepIndex`,
`roundsCompleted` and the grants already taken, `extraRounds`); a missing grant means the current
pause, and a grant for any other pause is refused with 409. Each grant raises the step's
`extraRounds` by one. A loop counts the capped round as done and resumes at its target; an
`until_complete` step keeps its pass count and runs one pass more. Either way the cap pauses again
after exactly one extra round or pass instead of completing unfinished work. A pass limit is never
raised past 100.

### 8.7 Signals that end or pause a step

| Event | Run effect |
|---|---|
| Loop engine `needs_input` | run `needs_input`; an answer typed in the terminal returns it to `running` (existing engine behaviour) |
| Loop engine `error` | run `error` with the engine's message |
| Loop engine `stopped` without `limitReached`, not requested by the run engine | run `stopped`, `stop_reason = terminal` (Stop in the terminal's own bar, or the attachment exited) |
| The step's terminal is deleted or pruned | run `error`: "The terminal for step <name> was closed." |

Session delete (`server/routes/terminal-delete.js`) and session GC (`onPruned` in `server/index.js`)
each notify the run engine with the session id.

**Input requests (added after v1.0).** The loop instruction tells the agent to print, before a
NEEDS_INPUT signal, a questions marker (`[[CDW:<identifier>:QUESTIONS]]`, built like the signal), then
a numbered list of questions, each with `Recommended:` and its recommended answer. When the loop
reports `needs_input`, the engine reads up to 400 lines of the step's terminal (the visible screen when the CLI uses tmux's alternate screen) and takes the lines
between that marker and the signal of the same iteration (`server/pipelines/input-request.js`): leading
bullets and indentation are dropped, a wrapped line joins the one above, and the text is cut at 4000
characters. The run stores it as `inputRequest`:

Node steps create, change and delete files only in their run worktree. They may read outside files
referenced by instructions, skills or project documents. When the task's own files are absent from
the worktree, they ask for input instead of searching other repositories.

| `inputRequest` | Meaning |
|---|---|
| `null` | The run is not waiting on a signalled request (also while a dialog of the agent CLI is shown, at launch or during a pass) |
| `{ questions: null, truncated: false }` | The agent signalled NEEDS_INPUT without a questions marker or list |
| `{ questions: "<text>", truncated: <boolean> }` | What the agent asked; `truncated` when it was cut |

`inputRequest` is non-null only while the run is `needs_input`; every transition out of that status
and a backend restart clear it. It is persisted in the nullable column `pipeline_runs.input_request`
(JSON), added with `ALTER TABLE` to databases created before it. A failure to read the screen, or a
loop that cannot name the iteration it waits on, fails the run.

**Answer.** `POST /runs/:id/answer` with `{ "answer": "<text>" }` is allowed when
`actions.answer` is true (run `needs_input` and `inputRequest` non-null). The engine pastes the answer
into the step's terminal as one bracketed paste, sends Enter 100 ms later and tells the loop it was
answered, which returns the run to `running`. It answers 409 when the run is not waiting on a
signalled request, when this backend no longer drives the step's loop, or while another answer is
being typed, so the same answer sent twice is typed once. Typing the answer in the terminal has the
same effect.

### 8.8 Owner actions

| Action | Allowed when | Effect | Otherwise |
|---|---|---|---|
| Stop | `pending`, `running`, `needs_input`, `limit_paused`, `interrupted` | run `stopped`, `stop_reason = user`; aborts the readiness poll and stops the loop engine; does **not** interrupt the agent | already `stopped` → 200 unchanged; `complete` or `error` → 409 |
| Resume | `interrupted`, `stopped`, `error`, with `worktree_state` `not_created` or `present` | the current step gets `attempt + 1` and the run continues from that step (creating the worktree first when `not_created`). The step keeps its session id and returns to that terminal as a step does in a later round of a loop (§8.13): the engine waits until the agent is at its prompt, runs the agent's reset command, then submits the prompt again. If the agent has exited to the shell there, its launch command is typed into that terminal once and no reset is run. Only when the step has no terminal, or its terminal can no longer be attached to, does its session id move to `priorSessionIds` and the step start in a new terminal with the agent launched there | 409 |
| Continue | `limit_paused` | §8.6 | 409 |
| Answer | `needs_input` with a non-null `inputRequest` | §8.7 Input requests | 409 |
| Cleanup | status `complete`, `stopped`, `error` or `interrupted`, with `worktree_state` `not_created`, `present` or `removal_blocked` | §8.2 | 409 |

Resume returns 409 when `worktree_state` is `present` but the directory no longer exists. Resume does
not interrupt an agent that is still working in the step's terminal: it waits for the agent to reach
its prompt, within the readiness timeout of §8.4, before clearing it. If the agent is still busy when
that time is up the run becomes `error` with the readiness message and can be resumed again.

### 8.9 Restart

When the run store is constructed, every run in `pending`, `running` or `needs_input` becomes
`interrupted`, and its current step becomes `interrupted`. Nothing is re-attached automatically.

### 8.10 Background attachment

`server/ws-handler.js` changes:

- The block that lazily creates a session's loop engine (currently inside
  `registerSessionSocketHandlers`) is extracted into `ensureSessionWorkflow(entry, …)`, with `write`
  and `notify` unchanged, plus a call to each function in `entry.workflowObservers`. A browser that
  attaches later therefore gets the same engine and its `workflow_state`.
- A new export, `attachBackgroundSession(…)`, builds the same session entry and tmux attach client a
  browser attach builds, with no socket (`ws: null`, `wsAttached: false`). It handles the same three
  cases as a browser attach (no entry, live entry, dead recoverable entry), rejects a tombstoned
  session id, and returns `{ entry, workflow, write(data), observe(fn), release() }`.
- A hold counter, `entry.backgroundHolds`, is incremented on attach and checked in
  `detachTmuxClient`, so a browser that attaches and leaves while the agent is still launching does
  not kill the engine's attachment. `release()` decrements it and detaches when no browser is attached.
- The control model is untouched: engine writes go straight to the PTY as the loop engine's already
  do, and a browser claims control normally.

`createMobileSessionStarter(...).start` gains an optional, validated `cwd` (an absolute path) used in
place of `project.path`; its returned `cwd` reflects it.

### 8.11 Client

**Settings modal** (`client/src/components/SettingsPanel.jsx`)
- Width 880 px (max 90vw), fixed height 80vh, with a tab strip: **General** (default path, editor
  command, finish cooldown), **Session naming**, **Hosts**, **Workflows**.
- Every panel stays mounted and inactive panels are hidden, because the footer Save calls the naming
  panel's `save()` and its dirty state is local.
- The footer (Save / Revert, "unsaved changes") is shown on General and Session naming only. Hosts
  and Workflows save per item with their own toasts.
- Closing the modal with unsaved changes anywhere asks for confirmation.

**Workflows tab** (`client/src/components/pipelines/`)
- Agents: list with inline add, edit (name, launch command, reset command) and delete. The form builds the
  launch command from a provider (Claude Code, Codex, Cursor), model, effort and permission choice
  (`shared/agent-presets.mjs`), or takes a custom command; only the launch command is stored. A built
  command starts with `command`, so a shell alias or function named like the CLI does not change it.
- Setup agent: a select over the agents, saved on change.
- Workflows: list with add, delete, and an editor for name and nodes — add, remove, move up/down,
  agent select, prompt textarea, repeat mode and maximum. Field errors come from the shared validator
  and from the API's `errors` array. Save sends `revision`; a 409 tells the owner the item changed
  and reloads it.
- Every mutation shows a success or failure toast; error text comes from the API's `message`.

**Running**
- A **Run workflow** button beside New task, in the strip of Main and the project's tasks (it was
  beside Session search in the terminal tab bar until 2026-11-19), opens a dialog: workflow
  select, input field, the preflight result (ineligible reasons block Start; `dirty` shows the
  warning "Uncommitted changes in this checkout will not be in the run's worktree"), and Start.
- A **runs bar** above the tab bar lists the active project's open runs: workflow name, one chip per
  step with its status and pass `k/N`, the worktree branch, the error or blocked-cleanup detail, and
  the buttons the run's `actions` allow (Stop, Resume, Continue, Clean up worktree). Clicking a step
  chip activates that step's terminal tab. Resume asks for confirmation and names the step's
  terminal, saying that its agent is cleared and the step starts again there.
- Run state is polled: `GET /api/pipelines/runs?open=true&size=100` every 2 s with the same in-flight
  guard as the session poll in `client/src/App.jsx`, and refetched after each action. Status
  transitions produce toasts.

**Tab adoption**
- The single-session `resumedSessionId` special case (`client/src/App.jsx`,
  `client/src/components/TerminalArea.jsx`) is generalised to `adoptSessions: [{ sessionId,
  activate }]`. A pure planner in `client/src/utils/terminalAdoption.js` decides which sessions need
  a tab; `TerminalArea` applies the result in one state update.
- App supplies the session-resume request (`activate: true`) and the step sessions of the active
  project's open runs that are alive. Only the first step of a run started in this browser activates;
  later steps open in the background so they do not take focus.

**Per-terminal Workflow bar** — removed; only pipeline runs use the loop engine and display pass-limit state.

**Sidebar** — a project row shows the number of its open runs.

### 8.12 Behaviour worth stating

- The per-terminal Workflow bar and its browser control messages were removed; only pipeline runs use the loop engine.
- Each step is an ordinary terminal: finished styling, waiting marks, session naming and the existing
  per-terminal completion notification apply to it as to any terminal. There is no run-level push
  notification.
- Agent conversations started in a worktree are recorded by each CLI under the worktree path, so
  Session search does not list them under the project.

## 9. Acceptance Criteria

**Definitions**
- Agents, workflows and settings can be created, read, updated and deleted through the API; each list
  returns the `data` + `page` envelope, sorts deterministically across a page boundary, and rejects
  unknown query and sort fields with 400.
- Every validation rule in §4 is enforced on write, returns all failed fields in one `errors` array,
  and is enforced again when rows are read back (a corrupted row makes the read throw).
- A stale `revision` returns 409; deleting an agent used by a workflow or chosen as setup agent
  returns 409; duplicate names return 409.

**Engine**
- With no browser attached, a session created for a step can be written to and its output observed,
  and a browser attaching later sees the same loop-engine state.
- A browser attaching and leaving during launch does not end the engine's attachment.
- `maxIterations` ends the loop engine with `limitReached` on the Nth CONTINUE; existing engine
  tests still pass. Only pipeline runs start the loop engine; the per-terminal bar was removed.
- A run started through the API on a local git project creates its worktree and branch, runs Setup,
  runs every node in the terminal of its agent inside the worktree in order, and reaches `complete`.
- A `once` step advances after one pass on either signal; an `until_complete` step advances on
  COMPLETE and pauses the run at its maximum; Continue and Stop behave as §8.6.
- NEEDS_INPUT and a dialog of the agent CLI (at launch or during a pass) put the run in `needs_input`, and it returns to `running` when
  answered.
- Readiness never established within 120 s, a launch command that exits, a closed terminal, a failed
  `git worktree add`, and a Setup step that leaves uncommitted changes each put the run in `error`
  with the message in §8.
- Stop, Resume, Continue and Cleanup are accepted and refused exactly as §8.8, and `actions` in the
  run view matches.
- After the run store is rebuilt, `pending`, `running` and `needs_input` runs are `interrupted`;
  `limit_paused` runs are unchanged; Resume continues an interrupted run from its current step, in
  that step's terminal when it can still be used (§8.8).
- A second `POST /runs` with the same `requestId` and body returns the same run with 200 and creates
  no second worktree; with a different body it returns 409.
- `POST /runs` is refused with 409 for a remote project, a project that is not a git top level, and
  when no setup agent is chosen.

**Worktree**
- On completion a clean worktree is removed and its branch still exists.
- A worktree with a modified, staged or untracked file is not removed: the run is `complete` with
  `worktree_state = removal_blocked` and the blocking paths in `worktree_detail`; after the owner
  resolves it, Cleanup succeeds.
- Ignored files alone do not block removal.
- `git worktree remove` is never invoked with `--force`, and no branch is deleted.

**Client**
- The settings modal shows four tabs; saving General and Session naming works as before; Hosts and
  Workflows are fully manageable with toasts for success and failure.
- The Run dialog blocks Start with the preflight reasons and shows the uncommitted-changes warning.
- Each step's terminal gets a tab within one poll without a reload or project switch; later steps do
  not take focus.
- The runs bar shows step progress and only the actions the backend allows.

## 10. Integration Context

None. Everything this feature touches — SQLite, git and tmux — runs on the same machine and inside
this repository's test infrastructure. Agent CLIs are external programs; tests replace them with a
stub script that draws a screen one of the existing profiles recognises
(`server/__tests__/fixtures/agent-screens`).

### 8.13 Looping back to an earlier step (added after v1.0)

A node with `repeat.mode = "loop_back"` closes a loop: the nodes from the one it names up to itself
run in order, round after round. A run's snapshot stores the target as `repeat.toStepIndex`, the index
among the run's steps (Setup, when present, is step 0 and is never a target). Each step progress
object gains `roundsCompleted` (integer ≥ 0; non-zero only on a step that loops back, and always less
than its `max` plus its `extraRounds`) and `extraRounds` (integer 0–100; how many extra rounds past
`max` the owner granted, one per pause; 0 except on a capped repeat). Runs stored before these fields
existed are given `roundsCompleted: 0` and `extraRounds: 0` when the run store is constructed.

The closing step gets one pass per round (`maxIterations = 1`):

| Closing step's signal | Effect |
|---|---|
| COMPLETE | step `complete`; the run advances past the loop (or completes) |
| CONTINUE, and `roundsCompleted + 1 < max + extraRounds` | `roundsCompleted + 1`; every step of the loop becomes `pending` with `iteration` 0 and keeps its `sessionId`; the run continues at the loop's first step |
| CONTINUE, and `roundsCompleted + 1 = max + extraRounds` | step `limit_reached`, run `limit_paused`; **Continue** grants one more round at the loop's first step (the step's `extraRounds` grows by one) |

At a CONTINUE that allows another round, the engine compares total ticked tasks across all
`## Phase N` sections of the run's progress source with the previous measured round. Two
consecutive rounds without an increase raise `loop_back` and then stop with
`stop_reason = no_progress`, before the next round's first step starts. A missing or unreadable
source disables the guard and clears its baseline. Resume clears the baseline and gives two
more rounds. The guard does not apply to `until_complete` passes or the last allowed round.

When another repair is needed after 180 active minutes of verification and rework, the
engine stops before dispatch with `stop_reason = active_time_budget`. The step detail
gives the time spent. Resume records that reason and detail in the audit and grants
another 180 active minutes. The time waiting for the owner does not consume the grant.
From the second failed check in a row, a repair that is getting there has longer: 30 minutes more for
each check in a row that found fewer failures than the one before it, at most 60. A check that found
as many failures or more gives 30 minutes when all of them are new. There is nothing more when one
of them also failed in the check before.

Adaptive Verify takes a single slot per execution host before its step starts. Controllers
running as the same OS user with the same temporary directory share a SQLite writer lock.
Waiting for a slot does not consume the step budget. The audit records the wait as
`verifier_queued` and its end as `verifier_ready`. The controller releases the slot on
completion or process exit. It keeps the slot while a question waits for the owner, because an
answer typed in the terminal starts the agent at once. Until then no other Adaptive verifier
starts on that host; Stop frees the slot.
Stop leaves the terminal running, so the controller keeps the slot until the agent is idle,
awaiting input or gone. A controller crash releases the lock even if the terminal survives.
The verifier chooses suites after dispatch, so even lightweight Adaptive verification waits
its turn. Within a turn the instructions require serial PostgreSQL and Testcontainers suites.

For repair dispatch, the controller writes the findings, issues, cases, instructions and
recovery records to the same attempt's `handoff-brief-<step>-<attempt>.txt`. The terminal
receives the relative path and SHA-256. The controller verifies the file on reattachment
and before accepting the handoff. Independent verification receives its own brief. The
delivery manifest becomes available only when the verifier is allowed to read it.

A closing `Test` or `Review & Test` with a required plan finishes on COMPLETE after every
task is ticked. The current attempt's written note must contain `VERDICT <attempt> PASS`,
report any failed probes with current-attempt `REPAIR` lines, and record a passing full suite
for each changed repository as `SUITE <repository> | <full-suite command> | exit 0`. The
instruction names the run's repositories, so the agent need not guess them. The line carries no
revision: CodeDeck compares a fingerprint of HEAD and of the uncommitted source against what
Test started with.
The note is judged before COMPLETE is accepted. A note wrong in form (no or a stale verdict, a
malformed SUITE line, a changed repository without one) is sent back to the agent once. The
terminal receives a path to the complete report (audit `evidence_correction`), including when
the note changes after the agent submits its signal. After that the
signal is only declined while the note stays wrong; an agent that leaves it wrong fails at the
handoff deadline, and the error gives the last reason. A signal read again from the screen does
not push that deadline back. What the work shows (an open task, a failed probe or suite, changed
sources) fails the run as before. The configured checklist can change during Test. Existing Gradle worker
receipts are recorded in the audit and a failed receipt for a current check blocks completion.
A failed or missing check is shown on the run, which can be resumed at Test. A Test step
without a required plan keeps its ordinary completion rules.

A `complete` run with a `limit_accepted` step reads **Ended at limit**, never the green
completion: only `complete` steps count as successful steps done, while the audit and notes
stay preserved. Stored historical records are left intact. The green `Workflow complete`
banner is reserved for a verified run with no accepted step.

The steps inside the loop keep their own repeat (`once` advances on either signal, as before). The
closing step's agent is the only one that decides whether the loop runs again, so its prompt carries
one more sentence saying what the loop is and that COMPLETE means no step of it has work left
(`server/pipelines/step-guidance.js`).

A step that already ran in an earlier round **returns to its own terminal**: no new terminal is
created and the agent is not launched again. The engine attaches to the step's session, waits until
the agent is at its prompt, and starts the loop with `resetFirst: true`, so the agent's reset command
runs before the prompt is submitted. If the agent has exited to the shell in that terminal, its launch
command is typed there once and the loop starts without a reset; if it exits again the run becomes
`error`. If the terminal itself is gone, the run becomes `error` naming the step; Resume then gives
the step a new terminal (§8.8), and `roundsCompleted` is kept.

### 8.14 Agents decide (added after v1.0)

A workflow's `agentsDecide` is copied into the run's definition snapshot (`definition.agentsDecide`;
runs stored before it are given `false`). When it is true, every node step (not Setup):

1. is told in its prompt that the owner is not available: it should choose the option it would
   recommend, write the decision down where the project keeps such notes, and use NEEDS_INPUT only
   when it cannot continue at all;
2. is answered automatically when it signals NEEDS_INPUT **with a list of questions** (§8.7): the
   engine pastes `Proceed with your recommendations.` into the step's terminal, records the decision
   and submits it 100 ms later. The run stays `running`; it never enters `needs_input` for that
   request.

The owner is still asked (run `needs_input`, as in §8.7) when the agent listed no questions, when it
asks again in the same pass after an automatic answer, when Setup asks, and for a dialog an
agent CLI shows, at launch or during a pass. If the decision cannot be recorded, the answer is not submitted and the run
becomes `error`. Stop during the 100 ms before submission submits nothing and records nothing.

Each automatic answer is one row of `pipeline_run_decisions`:

| Field | Type | Constraints |
|---|---|---|
| `id` | INTEGER PK | autoincrement; also the order in which decisions were made |
| `run_id` | TEXT | UUID of the run |
| `step_index` | INTEGER | 0–32 |
| `step_name` | TEXT | 1–64 chars, single-line |
| `pass` | INTEGER | 1–100, the pass of the step in which it asked |
| `questions` | TEXT | 1–4000 chars, what the agent listed |
| `truncated` | INTEGER | 0 or 1, whether that list was cut at 4000 characters |
| `answer` | TEXT | 1–4000 chars; new lines are the only control characters allowed |
| `created_at` | TEXT | ISO-8601 UTC |

Rows are only ever added. A run view carries `agentsDecide` and `decisionCount`;
`GET /runs/:id/decisions` returns the rows paginated (`page`, `size` 1–100, default 20; sort
`createdAt,asc|desc`, default `asc`), 404 for an unknown run.

### 8.15 One terminal per agent (added after v1.0)

While a run is open, only its current step's terminal shows status during `pending`,
`running`, `needs_input`, `awaiting_approval` or `limit_paused`. All other terminals
of that run are status-muted, including when the current step has no terminal yet.
During `interrupted`, `stopped`, `error` and `complete`, all its terminals are muted.
Removing or releasing the run's worktree closes the run and unmutes its terminals.
The owner may change muting by hand; the next persisted run state change reapplies
the rule. Previous attempt terminals in `priorSessionIds` are outside this rule.

The original per-terminal workflow reused one terminal, clearing the agent between passes. Runs do
the same per agent: a terminal holds one agent CLI, so steps that use the same agent work in the
same terminal and only a step whose agent has no terminal gets a new one.

When a step is about to run and has no terminal of its own (`sessionId` null), the engine looks for
a terminal in which the same agent already runs, in this order:

1. the other steps of this run, the nearest earlier step first, then later steps;
2. the steps of runs in the same project and worktree path that are not `pending`, `running`,
   `needs_input` or `limit_paused`, most recent run first.

Two agents are the same when their `id` and `launchCommand` are equal in the run snapshots; an
agent edited between runs therefore starts in a terminal of its own. A candidate is taken only when
the backend can still attach to it (`backgroundSessionAvailable`). The step records that session id
and from there behaves as a step returning to its terminal (§8.13): the engine waits for the agent's
prompt, runs the reset command, and submits the prompt; an agent that exited to the shell is
launched again there. When no candidate exists a new terminal is started and the agent launched.

Consequences:

- Several steps of a run may carry the same `sessionId`; the client opens one tab for it.
- A run in a new worktree has no earlier runs to take from, so it opens one tab per distinct agent.
- The agent's conversation in a reused terminal is cleared, including anything the owner typed
  there after an earlier run ended. The terminal's scrollback is kept.
- The engine does not check which CLI is running in a reused terminal. If the owner replaced the
  agent there with another CLI, the step's prompt is sent to that CLI.

## 11. Known Limits

- Only CLIs with a screen profile (Claude, Codex, Cursor, agy, Muse) can run a step.
- Codex hides its `• Working (…)` line while it writes text, between tools and for its final
  answer. The Codex profile therefore also reads the run state in Codex's footer (`… · Working · …`),
  which Codex shows when its status line includes `run-state` and the pane is wide enough. Without
  that footer a step that returns to a Codex terminal can be started while Codex is still in a turn:
  the reset is then not applied and the prompt is queued behind the turn.
- For a full-screen CLI, CodeDeck can read only its visible screen. If a question list is longer than the screen, CodeDeck cannot read the full list and asks the owner instead.
- Local projects whose path is the top level of a git working tree only.
- The worktree contains committed files only; an uncommitted todo or spec in the checkout is absent
  from it. The Run dialog warns; it does not block.
- Setup quality depends on the chosen model. A wrong or incomplete setup surfaces when a later step's
  build or tests fail. The setup agent's launch command must carry permission flags that let it
  install and copy.
- Stop does not interrupt the agent. Resume waits for an agent that is still working in the step's
  terminal and clears it once it is at its prompt; whatever that agent was doing is finished first,
  and its conversation is then cleared.
- Completion relies on the agent printing the signal; that reliability is inherited from the engine.
- A loop ends only when the agent of its last step reports COMPLETE; an agent that reports COMPLETE
  after finishing its own pass, although other steps of the loop have work left, ends the loop early.
- With `agentsDecide`, an agent's own recommendation is acted on before the owner sees it. The
  record of decisions is the only check CodeDeck adds.
- The launch command is typed before the shell prompt is confirmed, and input is not blocked during
  launch (startup dialogs need it), so a keystroke at that moment can garble the command.
- The backend's `node --watch` restarts on edits to four server files; that interrupts runs, which
  are then recoverable with Resume.
