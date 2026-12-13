# Plan-Sized Loop Budgets

**Spec**: `docs/specifications/2026-12-13-213000-plan-sized-loop-budgets-spec.md`
**Status**: In Progress
**Last completed**: Phase 2 (partial): run view, rail, limit pause, editor and phone parser; templates and browser check open
**Created**: 2026-12-13

Tests use in-memory SQLite and invented runs, plans and paths. Run Vitest with `--maxWorkers=1` and
Node 22 on `PATH`.

## Phase 1: The engine budgets rounds per phase
> A loop step with `roundsPerPhase` pauses only when a phase stops converging. A Continue there grants a phase-sized batch, and the repeated-findings guard covers every round.
> **Inputs:** `roundsPerPhase` on a loop-back definition; the run's progress source
> **Outputs:** persisted `phaseBudget` and `limit`; `limit_reached` with its limit; `phaseGranted` on Continue

- [x] Back-test spec 4.1 over loop runs whose plan is still on disk; record the result and fix the budget (flat `roundsPerPhase`, 3)
- [x] Red tests for the definition validator: `roundsPerPhase` absent, 1, 10, 0, 11, on `until_complete`, `max < roundsPerPhase`, each on its own field
- [x] Red tests for `loopRoundAllowed`: phase allowance, Final checks, overall ceiling first, grants, no plan, unreadable plan
- [x] Implement `loopRoundAllowed` in `shared/pipeline-definitions.mjs` and call it from `run-engine.js:1236`, `:1617` and `pipeline-definitions.mjs:509`
- [x] Red run-store tests: hydration of each `phaseBudget` field and `limit` (wrong type, range, null), back-fill of old runs, allowed keys
- [x] Persist `phaseBudget` and `limit` in `run-store.js`
- [x] Red engine tests: the decision order of spec 4.2; a new phase resets the count; the tick guard is off while a budget applies and on without one; repeated findings stop a granted round
- [x] Implement the decision in `run-engine.js` and move the fingerprint guard ahead of the limit checks
- [x] Red tests: the Continue body validator and `run-machine.js` grant (phase batch, overall single round, stale `phaseGranted` gives 409)
- [x] Implement the grant and the route change; RFC 9457 errors with `traceId`
- [x] Red test: restart mid-phase, then Resume keeps `phaseBudget`

## Phase 2: The owner sees and sets the budget
> The rail, the limit pause and the editor say which budget applies, and the templates use it.
> **Inputs:** Phase 1's run view fields
> **Outputs:** rail text, limit-pause wording and buttons, the editor field, template defaults and the one-time migration

- [x] Red tests for `run-view.js`: `roundsPerPhase`, `phaseBudget` with `allowance` and `used`, `limit`, `phaseBudgetState`
- [x] Implement the run view fields
- [x] Red tests for `describeStepProgress`: phase wording, overall wording, no plan
- [x] Red TaskView tests: phase and overall limit text; **Run N more rounds** sends `phaseGranted`
- [x] Implement the rail and the limit pause
- [x] Red editor tests: Rounds per phase field, Overall ceiling label, preview text, validation shown on the field
- [x] Implement the editor in the builder and the Settings form
- [ ] Red tests: templates carry `roundsPerPhase: 3`, `max: 40`; the migration updates an unchanged saved copy once and leaves an edited one alone
- [ ] Implement templates and migration in `workflow-templates.mjs` and `workflow-seed.js`
- [x] Phone run parser accepts the run view with and without the new fields (red test first)
- [ ] Browser check on a scratch instance with an invented plan; README and `docs/steering/api-standards.md`

## Session notes

## Session notes

### Session — 2026-12-13 (Phase 1)
**Completed**: Phase 1: The engine budgets rounds per phase
**Key files**: `shared/pipeline-definitions.mjs` (validator, `phaseBudgetProblem`, `settlePhaseBudget`, `loopLimitReached`, `roundsPerPhaseOf`, Continue body), `server/pipelines/run-engine.js` (loop decision, `readLoopProgress`), `server/pipelines/run-machine.js` (`grantNamesPause`, phase grant), `server/pipelines/run-store.js` (persistence, back-fill), `server/pipelines/run-progress.js` (`loopProgressCount`), `server/routes/pipelines.js` (Continue route), `server/__tests__/loop-phase-budget.test.js`
**Decisions**: owner chose a flat budget per phase (`roundsPerPhase`, default 3) over the per-task formula, after the back-test: over 19 runs whose plan was still on disk, rounds tracked phases (about one each), not tasks; k×tasks+1 allowed 15–164 rounds against 0–13 used.
**Quirks**: `takes quick-change / Review & Test through the versioned update for an unchanged linked copy` (`pipeline-definition-store.test.js`) fails on a clean HEAD too (expects version 2, gets 3): pre-existing, not touched here.
**Next**: Phase 2: The owner sees and sets the budget — run view fields, limit pause copy, editor field, templates on `loop(40)` with `roundsPerPhase: 3`.

### Deviations
- **[Phase 1 / budget formula] — per phase, not per task**
  - **Planned**: allowance k × tasks in the phase + 1.
  - **Found**: back-test above; the per-task allowance almost never paused.
  - **Did**: `roundsPerPhase` (1–10); Continue at a phase limit grants r more. Spec v1.1 and this todo updated. Owner decision.
  - **Follow-up**: none
- **[Phase 1 / decision order] — findings guard not moved ahead of the limits**
  - **Planned**: move the repeated-findings guard ahead of the limit checks.
  - **Found**: at a limit round the pause already keeps everything for the owner; the code says so.
  - **Did**: limits first, then the findings guard. Granted rounds before the last still go through the guard (engine test "stops a granted round whose repair findings repeat").
  - **Follow-up**: none
- **[Phase 1 / call sites] — `run-engine.js:1617` left as it was**
  - **Planned**: call the new check from `:1236`, `:1617` and `pipeline-definitions.mjs:509`.
  - **Found**: `:1617` is the until_complete limit, which has no phases.
  - **Did**: `loopLimitReached` replaces the loop check and `liveAgentChangeTiming`; until_complete unchanged.
  - **Follow-up**: none
- **[Phase 1 / stores] — workflow and library stores carry the field**
  - **Planned**: spec silent.
  - **Found**: both stores' `normalizeRepeat` dropped `roundsPerPhase`, so a saved workflow lost it.
  - **Did**: both carry it (`roundsPerPhaseOf`), with round-trip tests.
  - **Follow-up**: none
- **[Phase 1 / progress reader] — `readProgressCount` gains `phase`**
  - **Planned**: spec silent on the reader contract.
  - **Did**: `loopProgressCount` in `run-progress.js` returns `{ tasksDone, tasksTotal, phase }` (`phase` null once all are ticked); `server/index.js` uses it.
  - **Follow-up**: none
- **[Phase 1 / review] — a changed phase starts after the closing round**
  - **Planned**: spec said `startRound = roundsCompleted`.
  - **Found**: that charged the round that finished the earlier phase to the new one, so every phase after the first got r − 1 rounds (r = 1 paused at once).
  - **Did**: a changed phase starts at `roundsCompleted + 1`; the first budget still counts the closing round. Spec wording fixed.
  - **Follow-up**: none
- **[Phase 1 / review] — absent `phaseBudget`/`limit` hydrate as null**
  - **Planned**: fail loud at the DB edge.
  - **Found**: the startup back-fill writes both fields to every stored step; `extraRounds` already hydrates an absent value the same way.
  - **Did**: kept the `extraRounds` pattern, so a stored run can never stop the server from starting.
  - **Follow-up**: say if you want absent fields rejected once the back-fill has run.
- **[Phase 1 / review] — a phase identity includes its title**
  - **Planned**: spec 4.2 compares `(position, number, title)`.
  - **Found**: an agent that renames the phase each round would reset its budget; only the overall ceiling then bounds it.
  - **Did**: kept the spec's identity.
  - **Follow-up**: decide whether to compare position and number only.

### Session — 2026-12-13 (Phase 2, partial)
**Completed**: Phase 2 run view, rail and limit-pause wording, Continue grant with `phaseGranted`, editor field, phone and workflow parsers, README and `api-standards.md`
**Key files**: `server/pipelines/run-view.js` (`phaseBudgetView`), `client/src/utils/pipelineRunStatus.js` (`describeLimitPause` now returns `words` and `grant`; `describeContinueToast`), `client/src/utils/pipelineRunRecords.js` (`checkPhaseBudget`), `client/src/utils/pipelineRecords.js`, `client/src/components/pipelines/WorkflowEditor.jsx`
**Next**: the two template tasks (once main's uncommitted `shared/workflow-templates.mjs` work lands), then a browser check on a scratch instance.
**Review fixes**: the client run parser now checks the same cross-field rules as the run store: a phase limit needs a budget, a budget needs rounds per phase, the budget state is `off` exactly when rounds per phase is absent, and the allowance equals rounds per phase plus grants. It reuses `phaseBudgetProblem` and `isRoundsPerPhase`. The allowance is computed once in the run view, and the editor uses `MAX_ROUNDS_PER_PHASE`.

### Deviations
- **[Phase 2 / templates and migration] — not started**
  - **Planned**: templates on `loop(40)` with `roundsPerPhase: 3`, plus a one-time migration.
  - **Found**: main's checkout holds uncommitted edits to `shared/workflow-templates.mjs`, `server/pipelines/role-migration.js` and the built-in versions fixture from other work.
  - **Did**: left both template tasks open so the two changes don't collide.
  - **Follow-up**: run them after that work is committed and merged.
- **[Phase 2 / limit pause words] — per-task wording dropped**
  - **Planned**: spec 4.5 says "Phase 2 used its 7 rounds (3 tasks, 2 per task)", written for the per-task budget.
  - **Did**: "Test paused: Phase 2 used its 3 rounds." with "(N granted)" after a grant, since the budget is flat per phase.
  - **Follow-up**: none
- **[Phase 2 / editor label] — the ceiling keeps its accessible name**
  - **Planned**: "Maximum rounds" is labelled **Overall ceiling** while rounds per phase is set.
  - **Did**: the visible caption changes to "Overall ceiling, then pause for me"; the field's accessible name stays "Node N maximum rounds".
  - **Follow-up**: none
- **[Phase 2 / no budget] — the rail says why**
  - **Planned**: spec 4.4 says the view says why the phase budget is not applied; silent on where.
  - **Did**: the step rail appends "no phased plan, so no phase budget" or "plan unreadable, so no phase budget".
  - **Follow-up**: none
- **[Phase 2 / toasts] — Continue toast names a phase grant**
  - **Planned**: spec silent.
  - **Did**: one `describeContinueToast` for desktop and phone: "started 3 more rounds" after a phase grant.
  - **Follow-up**: none
- **[Phase 2 / browser check] — left to feature-test**
  - **Planned**: browser check on a scratch instance.
  - **Did**: not run here; a worktree cannot run a second full instance on the default ports.
  - **Follow-up**: feature-test.

