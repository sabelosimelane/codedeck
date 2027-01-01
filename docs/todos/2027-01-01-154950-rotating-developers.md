# Rotating Developers and Planned Checks

**Spec**: `docs/specifications/2027-01-01-154950-rotating-developers-spec.md`
**Schema**: `docs/schemas/schema.dbml` (section "Proposed rotating developers and planned checks")
**Status**: In Progress
**Last completed**: Phase 2: A planned check knows what it covers and what it found
**Created**: 2027-01-01

Every task starts with a failing test. Tests use in-memory SQLite, scripted agents and invented projects, paths,
branches and agent names. Run Vitest with `--maxWorkers=1` and Node 22 on `PATH`, and only the files a phase touches
until the last phase. Never start the backend from a run: another instance owns the ports.

## Phase 1: Develop hands over after every N phases
> The owner sets N on the workflow and in Run workflow, and the engine ends Develop after N built phases.
> **Inputs:** a phased todo; a workflow of the shape `paced`
> **Outputs:** `definition.checks`, recorded turns, planned handovers
> **Closed when:** B1 and B2 hold for a run with one developer, from the dialog to the handover

- [x] Red tests, then `plannedCheckShape` and the field rules of `checks` in `shared/pipeline-definitions.mjs` (Spec §3.1, §4.2 — enabled steps only; 0, 1, 20, 21, text, null)
- [x] Red tests, then a new pure module `server/pipelines/developer-turns.js`: built and reopened phases, and the handover decision (Spec §2, §7.1 — every row of the table, phases finished before the start, several phases in one pass, no phased plan, `once`)
- [x] Red store tests, then `server/pipelines/run-turn-store.js` with both tables (Spec §4.5, §4.6 — a guard per field on write and read, one open turn, rollback together with the run transition)
- [x] Red tests, then the `checks` column and its round trip in `workflow-store.js`, templates and packages (Spec §4.2 — old rows, omitted keeps, null removes)
- [x] Red tests, then `definition.checks` and `checksPassed` in `run-store.js` (Spec §4.3, §4.4 — old runs hydrate unchanged, each bad field is named)
- [x] Red engine tests, then the planned handover in `run-engine.js` at the boundary between passes (Spec §7.1 — no pause or stop, the steps in between run, also after a restart)
- [x] Red route tests, then `checks` on workflows, `POST /runs`, `POST /runs/preflight` and the run view in `server/routes/pipelines.js` (Spec §10, §11, AC E1 — defaults, partial object, replay with other values gives 409, Crew and Adaptive give 400)
- [x] Red component tests, then the N field in the workflow builder and `RunWorkflowDialog.jsx`, and the next check in `TaskView.jsx` (Spec §12 — hidden for other shapes, text for Crew, server errors shown)
- [x] Integration test over the real store, routes and engine with scripted agents: the handovers of seven phases with N of 1, 3 and 20 (AC B1, B2)

## Phase 2: A planned check knows what it covers and what it found
> The check step covers the phases since the last passed check, states its result, and a pass costs no round.
> **Inputs:** Phase 1's handovers
> **Outputs:** recorded checks of kind `planned` and `final`, the result line, limits that ignore passed checks
> **Closed when:** B3 and B4 hold

- [x] Red tests, then the kinds `planned` and `final` in `review-scope.js`, `review-protocol.js` and `test-protocol.js` (Spec §7.2 — a planned check names the phases it covers, not the next open one)
- [x] Red tests, then the result line and its corrections (Spec §7.3 — missing, doubled, other attempt, contradicted by the todo or note, COMPLETE while phases are open)
- [x] Red tests, then the limits after a passed check in `run-machine.js` and `loopLimitReached` (Spec §7.4 — twenty passed checks, a failed one, a check that covered nothing)
- [x] Red tests on the composed prompt, then the guidance for Develop and the check step in `step-guidance.js` (Spec §7.5 — a saved prompt that says "you run once" is overruled, the saved text is unchanged)
- [x] Red route tests, then `GET /runs/:id/turns` and `/checks` in a router of their own, mounted before the pipelines router (Spec §10, §11, AC E1 — pages, filters, sorts, unknown run, every bad field at once)
- [x] Integration test: a run of seven phases whose planned checks pass and fail, with a restart during a check (AC B3, B4)

## Phase 3: Verify repairs before the next phase
> A failed check leads to a repair round and a recheck, or to repairs together with the next phase, as the owner chose.
> **Inputs:** Phase 2's checks with result `repairs`
> **Outputs:** turns of kind `repair` and `repair_and_build`, checks of kind `recheck`, the switch in the UI
> **Closed when:** C1, C2 and C3 hold for both shapes

- [ ] Red tests, then the repair rules in `developer-turns.js` (Spec §8 — both settings, repairs again, no unbuilt phase left, after a final check)
- [ ] Red engine tests, then the repair round as one pass that does not count towards N (Spec §8.1 — COMPLETE and CONTINUE both hand over)
- [ ] Red engine tests, then `repair_and_build` (Spec §8.2 — reopened phases do not count, the next planned check covers both)
- [ ] Red tests, then the scope and brief of a `recheck` from the recorded input files (Spec §7.2 — changed files only, whole change so far when the record is missing or too large)
- [ ] Red tests, then the repair guidance for Develop (Spec §7.5, §8 — overrules "make the repairs, then build the next phase")
- [ ] Red tests, then the same rules for the shape `each_phase` (Spec §3.1, §7.1 — `everyPhases` is 400, an unfinished phase stays with its turn)
- [ ] Red component tests, then the switch in the builder and Run workflow, and the kind of check in the task view (Spec §12)
- [ ] Integration test over both shapes and both settings, with a restart during a repair round (AC C1–C3)

## Phase 4: Developers take turns
> A team's Developer role holds several agents, and each phase and repair round goes to the next one.
> **Inputs:** teams with a `rotation`; the turns of Phases 1 to 3
> **Outputs:** a drawn order on the run, one attempt and terminal per turn, the team editor
> **Closed when:** A1, A2, A3 and A5 hold

- [ ] Red tests, then the field rules of `rotation` in `validateTeamBody` and `library-store.js` (Spec §4.1 — 1, 7 and 8 entries, same pair twice, same agent with another effort, other role, with a fallback, omitted, null, empty)
- [ ] Red tests, then every other reader of team members: agent deletion and effort checks, `agent-effort-migration.js`, packages, the Assistant's team list and team trials (Spec §4.1, §9.3 — merged agents cannot leave a duplicate pair)
- [ ] Red tests, then the draw and the cursor in `developer-turns.js` (Spec §5.1 — injected random source, going round, one agent, repairs move the same cursor)
- [ ] Red run-store tests, then `steps[i].rotation` with a guard per field (Spec §4.3)
- [ ] Red route tests, then the rotation at the start of a run (Spec §5.1, §5.3, §10 — replay keeps the order, a verifier in the rotation is refused before a task is made, an override means one agent, Crew launcher refused)
- [ ] Red engine tests, then the switch through `nextAgent` and `switchAgentBeforeDispatch` (Spec §5.2 — only between phases, own terminal, a new attempt per turn, none for a single agent)
- [ ] Red tests, then `mixed` attribution and the refused team trial (Spec §9.3)
- [ ] Red component tests, then **Add another developer**, order and removal in `TeamList.jsx`, the developers in Run workflow and whose turn it is in the task view (Spec §12)
- [ ] Integration test: six phases, three agents, a failed check, and a restart in the middle of a phase (AC A1–A3, A5)

## Phase 5: Interruptions and changes of agent
> A rotation goes on when an agent reaches its limit, and follows the owner when they change the agent or team.
> **Inputs:** a running rotation
> **Outputs:** quota handover inside the rotation, rules for reassignment
> **Closed when:** A4 holds, and every row of Spec §6 has a test

- [ ] Red tests, then the choice of the next available agent in `developer-turns.js` (Spec §6.5, §6.6 — one left, none left, available again after Resume)
- [ ] Red engine tests, then the quota takeover inside a rotation in `recoverUsageLimit` (Spec §6.5 — same phase, same repair round, once only, a late signal of the replaced agent is ignored)
- [ ] Red tests, then the owner's change of agent, before and during a turn (Spec §6.3 — the rotation ends, the finished turn keeps its agent, a check agent from the rotation is refused)
- [ ] Red tests, then another team on a stopped run (Spec §6.4 — the current agent stays when it is listed, otherwise a draw)
- [ ] Red component tests, then the exhausted agents and the end of a rotation in `ChangeRunAgent.jsx`, `ChangeRunTeam.jsx` and the task view (Spec §6, §12)
- [ ] Integration test: limits during a build and during a repair round, all agents at their limit, then Resume (AC A4)

## Phase 6: Who built what, and how it held
> The owner sees who built and repaired each phase, and compares agents over several runs.
> **Inputs:** the recorded turns and checks
> **Outputs:** the Phases list of a run, `GET /api/pipelines/developer-results`, figures in Teams
> **Closed when:** D1, D2 and D3 hold

- [ ] Red tests, then the pure figures in `server/pipelines/developer-results.js` (Spec §9.1, §9.2 — built by A, reopened, repaired by B, reopened again; finished before the run; four and five checked phases; eval runs excluded)
- [ ] Red route tests, then `server/routes/developer-results.js`, mounted before the pipelines router (Spec §10, §11, AC E1 — pages, filters, both sorts, null rates, every bad field at once)
- [ ] Red component tests, then the **Phases** list in the task view (Spec §12 — loading, empty and failed states, a run from before this release)
- [ ] Red component tests, then the figures per developer in `TeamList.jsx` (Spec §9.2, §12 — rotating and solo apart, too little to compare)
- [ ] Integration test from a run with scripted agents to the figures of both endpoints (AC D1–D3)

## Phase 7: Final verification and documentation
> Local checks only.

- [ ] Compatibility tests: an older client saves a team and a workflow and starts a run, the phone's run parser reads the new fields, and the Assistant's `start_run` works without `checks` (AC E3)
- [ ] Register the new operations and premises in `docs/workflow-audit/`; `npm run audit:workflow` passes (Spec §15)
- [ ] Run the full server and client suites, the client build, `npm run check:catches` and `npm run check:crew`; compare failures with `main` before blaming this branch
- [ ] Browser check with the local harness and invented data: set up three developers, start a run with both settings, follow the turns and a failed check
- [ ] Update `docs/steering/api-standards.md`, `product.md`, `structure.md` and the README, and move the two tables in `schema.dbml` out of "Proposed"
- [ ] Review the whole change against Spec §13 and §14, and name the test that proves each criterion

## Session notes

### Session — 2027-01-01 (Phase 1)
**Completed**: Phase 1: Develop hands over after every N phases
**Key files**: `server/pipelines/developer-turns.js`, `run-turn-store.js`, `run-engine.js` (`settleDevelopment`, `passGate`, `turnAtStart`), `run-view.js` (`plannedChecksView`), `shared/pipeline-definitions.mjs`, `server/routes/pipelines.js` (`checksForRun`), `client/src/components/pipelines/RunWorkflowDialog.jsx`, `WorkflowEditor.jsx`, `server/__tests__/planned-checks-journey.test.js`. Architecture and gotchas: `.workflow/2027-01-01-154950-rotating-developers.md` (ignored by Git, local only).
**Next**: Phase 2: A planned check knows what it covers and what it found — start with the kinds `planned` and `final` in `review-scope.js`, `review-protocol.js` and `test-protocol.js`.
**Bug fixes** (from the review of this phase): a todo that cannot be read at the start no longer credits earlier phases to the run; a tab in a phase title no longer fails the run; the view no longer promises a planned check when only the final one is left.
**Checked**: 22 server and 62 client test files around the change, the client build, `check:catches` and `check:crew`. Not run: the full suites, a browser, `npm run audit:workflow` (Phase 7).

### Session — 2027-01-01 (Phase 2)
**Completed**: Phase 2: A planned check knows what it covers and what it found
**Key files**: `server/pipelines/planned-checks.js` (`checkAtStart`, `checkResult`, `reopenedBy`), `run-engine.js` (`checkAtStep`, `statedResult`, `endOfCheck`), `review-scope.js`, `review-protocol.js`, `test-protocol.js`, `step-guidance.js` (`pacedGuidance`, `checkGuidance`), `run-machine.js` (`checkPassed`), `shared/pipeline-definitions.mjs` (`countedRounds`, `restartPhaseBudget`), `server/routes/run-turns.js`.
**Next**: Phase 3: Verify repairs before the next phase — start with the repair rules in `developer-turns.js`. `pacedGuidance` still tells Develop to repair and then build in one pass; Phase 3 replaces that. Kind `recheck` exists in the check table, but `STEP_CHECK` in `run-turn-store.js`, `checkResult` and the guidance accept only `planned` and `final` so far.
**Quirk**: `roundsCompleted` in the run view leaves passed checks out (`countedRounds`); the stored field counts every round. Continue compares with the view's figure.
**Checked**: the server test files around the change, `RunQualityPanel.test.jsx`, `check:catches` and `check:crew`. Not run: the full suites, the client build, a browser, a started backend, `npm run audit:workflow` (Phase 7).

### Session — 2027-01-01 (Phase 2, repairs after Verify)
**Completed**: three repairs to Phase 2; no task of Phase 3 was started
- REPAIRS without a named repair needs a phase that was finished when the check began and has an unticked task now. A renamed, removed or renumbered phase is no such proof, and still blocks PASSED (`checkResult`).
- The result, the check's row, the reopened phases and the credit come from one reading of the plan, made when the check ends (`settledResult`). When that reading contradicts the note or fails, nothing is stored and the same pass is opened again for a correction (`reopen` in `server/terminal-workflow.js`, within the existing correction limits).
- A planned check that covers no phase has the reason `planned` and an empty list. Its briefs speak of the work and repairs since the last passed check, never of the next open phase (`selectReviewScope`, `plannedCheckTarget`).

**Next**: unchanged, Phase 3. Its `recheck` needs the same single reading: `settledResult` and the guard in `endOfCheck` act on kind `planned` only.
**Checked**: the test files of these rules. Not run: what the Phase 2 session left to Phase 7.

### Session — 2027-01-01 (Phase 2, second repairs after Verify)
**Completed**: three more repairs to Phase 2; no task of Phase 3 was started
- REPAIRS without a named repair needs an unticked task in a phase this check covers. A reopened phase from before the run, or one an earlier check settled, is recorded and still blocks PASSED, but is no such proof (`checkResult`). This replaces the wider rule of the session above.
- A planned check is stored on a reading made after the last wait: receipts, the source fingerprint and the look at open work at the limit come first. When note or plan no longer support the accepted result, nothing is stored and the same pass is corrected (`settledResult`, `isAtWork`, `roundAfter` in `run-engine.js`).
- The guidance of a planned check fits for any number of phases: titles, then number ranges, then a reference to the one exact list in the brief of the step (`phaseNumbers`, `coveredNames`, `coveredList` in `review-scope.js`; `coveredForms` and `LARGEST_PLANNED_CHECK` in `step-guidance.js`).

**Next**: unchanged, Phase 3. Its `recheck` needs the same order: wait first, read last, then store without waiting.
**Checked**: the test files of these rules. Not run: what the Phase 2 session left to Phase 7.

### Session — 2027-01-01 (Phase 2, third repairs after Verify)
**Completed**: two more repairs to Phase 2; no task of Phase 3 was started
- A planned check reads the plan first and its note second, so a note that was withdrawn or replaced during the last reading of the plan is no longer stored (`statedResult`). On a local run both files are also looked at before and after that reading, without waiting; when one changed, it is read again (`settledResult`, `statCheckSupport` in `run-notes.js`).
- The command of an ordinary check step is measured with its whole list of covered phases. A list that does not fit goes, complete, to the pinned brief of the step, and the command names that file with its SHA-256; a restart looks at the file again (`pinCoverage` in `handoff-channel.js`).

**Limits**: on a remote host a plan edit during the very last reading of the note is not seen. A command that has no room left even without the list is still refused by the terminal, with an error.
**Next**: unchanged, Phase 3. Its `recheck` needs the same order: wait first, then plan, then note, then store without waiting.
**Checked**: the test files of these rules. Not run: what the Phase 2 session left to Phase 7.

### Deviations
- **[Phase 2 / repair time limit] — A passed check starts the 90-minute repair budget again**
  - **Planned**: spec silent; left open by Phase 1
  - **Found**: one budget for all checks of a long run would stop a healthy one
  - **Did**: `repair-budget.js` sets the time spent to zero at `check_passed`. A check that covered no phase does not (`check_empty`)
  - **Follow-up**: none
- **[Phase 2 / result line] — PASSED is also refused for an earlier phase the check itself reopened**
  - **Planned**: Spec §7.3 names only covered phases
  - **Found**: a check can untick a task of a phase that an earlier check settled, and PASSED would hide it
  - **Did**: such a phase counts as unfinished for the result line and is recorded as reopened
  - **Follow-up**: none
- **[Phase 2 / stored check] — The check under way is kept on the step's progress, and `turn` may be null**
  - **Planned**: Spec §4.4 has no such field; §4.6 and §11 show a turn for each phase
  - **Found**: after a Stop or restart the plan no longer shows what was finished when the check began; a phase finished before the run has no turn
  - **Did**: `steps[i].check` holds kind, covered and finished phases until the check ends; `turn` is null for a phase from before the run. An older backend refuses a run that holds the field
  - **Follow-up**: name both in the Phase 7 documentation and `schema.dbml`
- **[Phase 2 / no notes folder] — Such a run keeps the old rules**
  - **Planned**: spec silent
  - **Found**: without a note the check cannot state its result. Runs started through the API always have the folder
  - **Did**: no check is recorded there, and its rounds count as before
  - **Follow-up**: none
- **[Phase 1 / release order] — Do not merge Phase 1 alone**
  - **Planned**: each phase closes by itself; limits and result lines come in Phase 2 (Spec §7.3, §7.4)
  - **Found**: until then a passed check costs a loop round, and in a run with closing evidence COMPLETE from a check with open phases is an error. Planned checks are on by default (N = 3) for every `paced` workflow
  - **Did**: built Phase 1 as specified and left those limits as they are
  - **Follow-up**: done in Phase 2: a passed check costs no round, and COMPLETE with PASSED goes on building
- **[Phase 1 / repair time limit] — The spec does not mention the 90-minute repair budget** (logged at handoff)
  - **Planned**: spec silent
  - **Found**: `server/pipelines/repair-budget.js` stops repairs after 90 minutes in all; frequent checks can mean more repair rounds
  - **Did**: nothing changed
  - **Follow-up**: decided in Phase 2, see above: a passed check starts it again
- **[Phase 1 / turn store] — `finished_before` added, and the store sits inside the run store** (logged at handoff)
  - **Planned**: Spec §4.5 had no record of what was finished when a turn began; a store module of its own
  - **Found**: a phase finished before the run cannot be told from one built in it without that record, and a turn must roll back with its run
  - **Did**: added the column (null = the plan could not be read), exposed the store as `runStore.turns`, and made every run update transactional
  - **Follow-up**: none; `schema.dbml` is updated
- **[Phase 1 / saved settings] — Changed steps refit saved checks** (logged at handoff)
  - **Planned**: omitted keeps, null removes
  - **Found**: kept values can be invalid after the steps or a role name change
  - **Did**: omitted `checks` are refitted to the new shape, or dropped when it takes none
  - **Follow-up**: none
- **[Phase 1 / `each_phase`] — The switch is refused at a start until Phase 3** (logged at handoff)
  - **Planned**: Spec §11 allows `checks.verifyRepairs` for both shapes
  - **Found**: its behavior is built in Phase 3
  - **Did**: such a run pins nothing, and a start that sends it gets 400 on `checks.verifyRepairs`. No shipped template is `paced`, so the number shows only for workflows the owner made
  - **Follow-up**: lift the refusal in Phase 3
- **[Phase 1 / Stop in the middle of a pass] — The check can come one phase later** (logged at handoff)
  - **Planned**: a handover at every pass boundary
  - **Found**: a pass that was stopped has no boundary of its own
  - **Did**: the resumed pass goes on, and the decision is made when it ends
  - **Follow-up**: none
- **[Phase 1 / TDD] — The first tests of `developer-turns.js` were never seen red** (logged at handoff)
  - **Planned**: a failing test first
  - **Found**: module and tests were written in one step
  - **Did**: later additions to it were red first
  - **Follow-up**: none
- **[Phase 1 / going back] — An older backend refuses runs with `definition.checks`** (logged at handoff)
  - **Planned**: spec silent
  - **Found**: its validator rejects unknown definition fields
  - **Did**: left as it is
  - **Follow-up**: name it in the Phase 7 documentation
