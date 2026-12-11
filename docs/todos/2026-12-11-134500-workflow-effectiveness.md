# Workflow Effectiveness

**Spec**: `docs/specifications/2026-12-11-134500-workflow-effectiveness-spec.md`
**Status**: In Progress
**Last completed**: Phase 1: Agent reliability where agents are chosen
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

- [ ] Red tests: resume after error, limit, needs input, interrupted and stop writes that kind and detail
- [ ] Write the detail on Resume
- [ ] Red API tests, then a paginated resume-cause summary
- [ ] Show the cause on the step's timeline in the task view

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
