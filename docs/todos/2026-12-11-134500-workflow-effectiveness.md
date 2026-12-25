# Workflow Effectiveness

**Spec**: `docs/specifications/2026-12-11-134500-workflow-effectiveness-spec.md`
**Status**: In Progress
**Last completed**: Phase 2: Record why a run was resumed
**Created**: 2026-12-11

Each phase lands on its own. Tests use in-memory SQLite and invented agents, runs and paths. Run
Vitest with `--maxWorkers=1` and Node 22 on `PATH`.

## Phase 1: Agent reliability where agents are chosen
> The owner sees each agent's lost prompts, unsent prompts and restarts in Agents, Teams and Change team.
> **Inputs:** `pipeline_run_audit`, `team_run_attempts`, `pipeline_runs.purpose`, `pipeline_agents`
> **Outputs:** `GET /api/pipelines/agent-reliability`; a phrase on three screens

- [x] Red tests for the verdict in `shared/agent-reliability.mjs` (0, 9, 10 passes; 0.099 and 0.100)
- [x] Red tests for `server/pipelines/agent-reliability.js`: per-pass counting, resends, unsent drafts, older revision, renamed agent, eval run, orphan row, window
- [x] Implement the verdict and the service
- [x] Red API tests: envelope, sort across a page boundary, each 400 field, unknown field, empty/null values
- [x] Implement `server/routes/agent-reliability.js` and mount it in `server/index.js`
- [x] Client: `listAgentReliability` in a validated API client, `useAgentReliability` hook, `agentReliabilityWords`
- [x] Red component tests, then the phrase in AgentList, TeamList and ChangeRunTeam
- [x] Browser check on a scratch instance; README and steering docs

## Phase 2: Record why a run was resumed
> Every `resume` row says what preceded it; a summary counts resumes by cause.

- [x] Red tests: resume after error, limit, needs input, interrupted and stop writes that kind and detail
- [x] Write the detail on Resume
- [x] Red API tests, then a paginated resume-cause summary
- [x] Show the cause on the step's timeline in the task view

## Phase 3: Handoff refusals are sent back once
> A refused handoff gets one correction prompt before the run errors. Coordinate with Step Outcome Files.

- [ ] List every handoff refusal class in the engine with its current test
- [ ] Red tests: first refusal → correction prompt and `evidence_correction`; second → error, per class
- [ ] Route all classes through the correction path `c33ea50d` added for the closing note
- [ ] Restart the handoff deadline after a correction prompt

## Phase 4: Approval gates that ask only when flagged
> **Only when flagged** waits only for a Scope warning or Owner checks.

- [ ] Red tests for the definition validator's new gate mode, and old definitions unchanged
- [ ] Red engine tests: note with and without each flag
- [ ] Engine and workflow editor; the self-approval shown under Your reviews

## Phase 5: One list of what is waiting for the owner
> One panel, across projects, oldest first.

- [ ] Red tests for the composer over runs, assistant proposals and improvement proposals
- [ ] Paginated endpoint
- [ ] Panel and sidebar entry; each item opens where it is answered

## Phase 6: Use or retire idle measurement
> Evals, trials and the improvement loop produce decisions or stop costing attention.

- [ ] Bring `docs/todos/2026-11-21-234207-improvement-loop.md` in line with the code
- [ ] Pending improvement proposals appear in Phase 5's list
- [ ] Owner check: make three eval cases per used role from finished steps
- [ ] Owner decision on anything still unused

## Phase 7: Smaller context for agents working on CodeDeck
> Pure refactors; tests unchanged but for import paths.

- [ ] `CLAUDE.md` names `README.md` instead of importing it
- [ ] Split `server/routes/pipelines.js` into `server/routes/pipelines/`
- [ ] Split launch, handoff and verification out of `server/pipelines/run-engine.js`
- [ ] Move TerminalArea's layout persistence and maximize state into hooks

## Session Notes

### 2026-12-11 — Phase 1
- Counted per pass `(runId, stepIndex, attempt, pass)`: a resend writes a second `prompt_submitted` and one lost prompt can write `prompt_unclaimed` up to three times (retry, restart, end attempt).
- `Unsent draft` rows (CodeDeck pressed Enter) are counted apart; the engine and the counter share `UNSENT_DRAFT_OBSERVATION` from `shared/agent-reliability.mjs`. On the owner's data most of one agent's "lost" prompts were this.
- Only attempts at the agent's current revision count (an agent id spanned two models). Errors are not shown: most are handoff-format refusals (Phase 3).
- The route has its own router mounted before `pipelinesRouter`, whose catch-all would answer 404.
- Browser-checked on a scratch backend (isolated HOME, port 43111): Agents and Teams. Change team is covered by component tests only.
- Next: Phase 2 (record why a run was resumed).

### 2026-12-24 — Phase 2
- The `detail` of a `resume` row is JSON from `shared/resume-cause.mjs`: `{kind, status, stopReason, step, detail}`, at most 2,000 characters, only its `detail` shortened. `resumeCause` in `run-engine.js` writes it, on the owner's Resume only; `terminal_reopened` keeps a null detail.
- When the owner stops a run that waits at a limit, a question or an interruption and resumes it, that wait is the cause (`kind`); the stop is kept in `status` and `stopReason`. `WAIT_ENDS` in `run-engine.js` lists the events that settle a wait: a new audit kind that settles one must be added there.
- A `needs_input` row now holds the agent's questions; it was empty before.
- Resuming an old run whose review mapping is corrected no longer writes that note on the `resume` row; it is logged as `[pipeline-run]`. `parseResumeCause` returns null for that old text and for an empty detail, counted as `unrecorded`. Any other text on a `resume` row is an error: 500 from the summary, a failed audit timeline in the task view.
- `GET /api/pipelines/resume-causes` has its own router, mounted before `pipelinesRouter` like Phase 1's. No screen shows the counts; the phase did not ask for one.
- Repair of the build's own final check: a supertest request had reached another local process ("socket hang up"). `server/__tests__/helpers/bind-test-servers.js`, a Vitest setup file, now binds test servers started without a host to 127.0.0.1. The same helper and test are in the working tree of branch `claude/agitated-gould-52686a`; expect them to meet when that branch lands.
- The endpoint was checked live on a scratch backend. The timeline is covered by component tests, not in a browser.
- Next: Phase 3. Read the current code, not only `c33ea50d`: the correction path has grown since. `noteCorrection` and `confirmClosingForm` in `run-engine.js` answer `action: 'correct'`, and `sendCorrection` in `server/terminal-workflow.js` types the correction, writes `evidence_correction` and restarts the handoff deadline. It allows several corrections (`MAX_UNCHANGED_PROMPTS`, `MAX_HANDOFF_PROMPTS`), while the spec wants the second refusal to error. Settle that difference first; part of the phase may already be built.

### 2026-12-25 — Phase 2, repairs from Verify round 1
All three are in the paginated summary. No task was unticked for them, and no Phase 3 task was started.
- `resume.window.end`: `server/pipelines/resume-causes.js` counted rows dated after the request. It now reads the clock once and binds both ends of the window in the SQL, both included. The supplied patch was widened: its `BETWEEN` alone silently dropped a row whose `createdAt` cannot be read, so the SQL also fetches those rows and `checkedResume` refuses them (500).
- `resume.methods`: Express sends HEAD to a GET handler. `server/routes/resume-causes.js` now passes it on to the method guard before the query is read: 405 with `Allow: GET`, as for POST, PUT, PATCH and DELETE.
- `resume.problem.path`: an error's `path` is the requested path without its query (`req.path`), also for a nested path and a trailing slash.
- Every case Verify listed is a test in `resume-causes.test.js` or `resume-causes-api.test.js`.
- Seen by reading, not changed or run: Phase 1's `server/routes/agent-reliability.js` and `server/pipelines/agent-reliability.js` are written the way these were (HEAD reaches the GET handler, `path` is always the base, the window has no end). It is outside these repairs; a new route copied from it repeats the three defects, so copy `resume-causes.js` instead.
- Next: Phase 3, from the starting point in the entry above. These repairs change nothing for it.

### 2026-12-25 — Phase 2, repairs from Verify round 2
All three are one rule in `server/pipelines/resume-causes.js`: a stored time is read once, with `Date.parse` as `run-audit.js` does, and compared as an instant. The supplied patch was applied unchanged. No task was unticked for them, and no Phase 3 task was started.
- `resume.window.instants`: the window compared text, so a time without fractions or with an offset fell on the wrong side. This replaces the SQL window of the round 1 entry above: the query no longer filters by time.
- `resume.window.unreadable`: SQLite's `julianday` accepts `12:00:00`, `now` and `2451545`, which the audit refuses, so those rows were dropped silently. Every `resume` row of a work run now has its time checked, whatever its date: one unreadable time gives a traced 500. The `detail` is still checked inside the window only.
- `resume.window.latest`: `lastResumedAt` is the latest instant, given as it was stored.
- Every case Verify listed is a test in `resume-causes.test.js`; the unreadable times are tested through the API too, over a stored audit.
- Each request now reads all `resume` rows of work runs, not only those in the window. Its cost on a long history was not measured.
- Seen by reading, not changed or run: Phase 1's `server/pipelines/agent-reliability.js` compares its window and `lastActiveAt` as text, the same rule. It is outside these repairs.
- Next: Phase 3, from the starting point in the 2026-12-24 entry. These repairs change nothing for it.
