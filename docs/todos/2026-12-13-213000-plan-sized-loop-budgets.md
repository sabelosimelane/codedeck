# Plan-Sized Loop Budgets

**Spec**: `docs/specifications/2026-12-13-213000-plan-sized-loop-budgets-spec.md`
**Status**: Not Started
**Last completed**: —
**Created**: 2026-12-13

Tests use in-memory SQLite and invented runs, plans and paths. Run Vitest with `--maxWorkers=1` and
Node 22 on `PATH`.

## Phase 1: The engine budgets rounds per phase
> A loop step with `roundsPerTask` pauses only when a phase stops converging. A Continue there grants a phase-sized batch, and the repeated-findings guard covers every round.
> **Inputs:** `roundsPerTask` on a loop-back definition; the run's progress source
> **Outputs:** persisted `phaseBudget` and `limit`; `limit_reached` with its limit; `phaseGranted` on Continue

- [ ] Back-test spec 4.1 with a read-only query over loop runs whose plan is still on disk: rounds used per phase vs `k × tasks + 1` for k = 1, 2, 3. Record the result (aggregates only) in Session notes and fix `k`.
- [ ] Red tests for the definition validator: `roundsPerTask` absent, 1, 10, 0, 11, on `until_complete`, `max < roundsPerTask + 1`, each on its own field
- [ ] Red tests for `loopRoundAllowed`: phase allowance, Final checks, overall ceiling first, grants, no plan, unreadable plan
- [ ] Implement `loopRoundAllowed` in `shared/pipeline-definitions.mjs` and call it from `run-engine.js:1236`, `:1617` and `pipeline-definitions.mjs:509`
- [ ] Red run-store tests: hydration of each `phaseBudget` field and `limit` (wrong type, range, null), back-fill of old runs, allowed keys
- [ ] Persist `phaseBudget` and `limit` in `run-store.js`
- [ ] Red engine tests: the decision order of spec 4.2; a new phase resets the count; tasks added mid-phase raise the allowance; the tick guard is off while a budget applies and on without one; repeated findings stop a granted round
- [ ] Implement the decision in `run-engine.js` and move the fingerprint guard ahead of the limit checks
- [ ] Red tests: the Continue body validator and `run-machine.js` grant (phase batch, overall single round, stale `phaseGranted` gives 409)
- [ ] Implement the grant and the route change; RFC 9457 errors with `traceId`
- [ ] Red test: restart mid-phase, then Resume keeps `phaseBudget`

## Phase 2: The owner sees and sets the budget
> The rail, the limit pause and the editor say which budget applies, and the templates use it.
> **Inputs:** Phase 1's run view fields
> **Outputs:** rail text, limit-pause wording and buttons, the editor field, template defaults and the one-time migration

- [ ] Red tests for `run-view.js`: `roundsPerTask`, `phaseBudget` with `allowance` and `used`, `limit`, `phaseBudgetState`
- [ ] Implement the run view fields
- [ ] Red tests for `describeStepProgress`: phase wording, overall wording, no plan
- [ ] Red TaskView tests: phase and overall limit text; **Run N more rounds** sends `phaseGranted`
- [ ] Implement the rail and the limit pause
- [ ] Red editor tests: Rounds per task field, Overall ceiling label, preview text, validation shown on the field
- [ ] Implement the editor in the builder and the Settings form
- [ ] Red tests: templates carry `roundsPerTask: 2`, `max: 40`; the migration updates an unchanged saved copy once and leaves an edited one alone
- [ ] Implement templates and migration in `workflow-templates.mjs` and `workflow-seed.js`
- [ ] Phone run parser accepts the run view with and without the new fields (red test first)
- [ ] Browser check on a scratch instance with an invented plan; README and `docs/steering/api-standards.md`

## Session notes
