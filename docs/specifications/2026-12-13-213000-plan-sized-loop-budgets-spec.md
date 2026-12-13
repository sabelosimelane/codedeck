# Plan-Sized Loop Budgets — Feature Specification

**Version:** 1.1
**Date:** 2026-12-13
**Status:** Draft

## 1. Overview

A loop step (a Test that loops back to Develop) has one fixed limit, `repeat.max`, set when the
workflow is saved, before any plan exists. The built-in build and bug-fix workflows use 8. The
owner's run history shows that this limit does not do the job it was set for:

| Signal (owner's database, 27 Nov – 13 Dec 2026) | Observation |
|---|---|
| Loop runs | 34 runs, 152 loop-backs |
| Round-limit pauses | 29, in 11 runs; **all 29 were continued**, none stopped |
| Owner wait at those pauses | 31.0 hours in total; shortest 18 s, longest 6.7 h |
| "No progress" stops (no newly ticked task in two rounds) | 5; **all 5 were resumed**; 5.4 hours of waiting |
| The longest run | 15 tasks in 4 phases. Phase 1 (4 tasks) took 8 rounds, Phase 2 (3 tasks) 5. Rounds 8–13 each ended in a limit pause: 6 pauses for its last 6 rounds |

Three causes, all in the engine (`server/pipelines/run-engine.js` around line 1236):

1. **The limit does not know the plan.** It is the same for a plan of 3 tasks and one of 15.
2. **Each Continue grants one round, and the guards stop at the limit.** A round is allowed when
   `roundsCompleted + 1 < max + extraRounds`, and Continue adds 1 to `extraRounds`. Each granted round
   therefore ends at the limit again. Both stall guards sit inside the loop-back branch, so they
   never look at a granted round.
3. **The tick guard reads repair rounds as stalls.** REPAIR findings go in the Test note, not in
   `plan.md`, and a task is ticked only when it holds. A task that needs two repair rounds therefore
   trips `NO_PROGRESS_ROUNDS = 2`, even though the work is converging.

Rounds track phases, not tasks (section 4.1): Develop builds a whole phase per round, so most
phases take one round whatever their size. This feature gives each phase its own round budget, so a
pause means **this phase is not converging** rather than "the number typed into the workflow ran
out". A Continue grants a budget the owner can step away from, not a single round.

### 1.1 In scope

- An optional `roundsPerPhase` on a loop-back repeat. It turns on a per-phase budget.
- The engine applying that budget, persisting it, and stopping at it with its own reason.
- Continue at a phase pause granting a phase-sized batch of rounds.
- The repeated-findings guard running on every round, granted ones included. The tick guard is
  off while a phase budget applies.
- The task view and workflow editor showing and editing the budget.
- The built-in templates and their unchanged saved copies moving to the new budget.

### 1.2 Out of scope

- Changing how a run with no readable phased plan is limited (section 4.4 keeps today's behaviour,
  stated as a rule).
- `until_complete` steps (Setup), and loops whose closing step reads no plan (Quick change,
  Troubleshoot).
- Recording why a run was resumed (workflow-effectiveness Phase 2).

## 2. Definitions

- **Closing step**: the `loop_back` step whose CONTINUE starts another round.
- **Progress source**: the run's Progress file, or `plan.md` in its notes folder when it has none
  (`resolveRunProgressFile` in `server/pipelines/run-progress.js`).
- **Current phase**: the first `## Phase N` section with an unticked task (`parsePhaseProgress`).
  It is identified by the triple `(position, number, title)`.
- **Final checks**: the stretch after every task is ticked while the closing step still reports
  CONTINUE (the full suite is failing).
- **Round**: one completed pass of the closing step (`roundsCompleted`).

## 3. Data model

### 3.1 Workflow definition (`shared/pipeline-definitions.mjs`)

`loop_back` repeat gains one optional field:

| Field | Type | Rule |
|---|---|---|
| `roundsPerPhase` | integer or absent | 1–10. Allowed only when `mode` is `loop_back`. When present, `max` is the **overall ceiling** and must be at least `roundsPerPhase`. |

`REPEAT_FIELDS.loop_back` and `REPEAT_KNOWN` add `roundsPerPhase`. Each violation is reported on its
own field (`steps[i].repeat.roundsPerPhase`). A definition without the field validates and behaves
exactly as today.

### 3.2 Step progress (`server/pipelines/run-store.js`)

A closing step's persisted progress gains:

| Field | Type | Meaning |
|---|---|---|
| `phaseBudget` | `null` or object | `null` until a phase budget applies, and always for a step without `roundsPerPhase` |
| `phaseBudget.position` | integer ≥ 1 | the current phase's position in the plan |
| `phaseBudget.number` | integer ≥ 0 | its `## Phase N` number |
| `phaseBudget.title` | string ≤ 120 | its title (`''` allowed); `'Final checks'` for the final stretch, with position 0 and number 0 |
| `phaseBudget.startRound` | integer ≥ 0 | The rounds completed before this phase's first round |
| `phaseBudget.granted` | integer 0–100 | rounds the owner granted to this phase with Continue |
| `limit` | `null`, `'phase'` or `'overall'` | which limit the step stopped at; cleared when it runs again |

Hydration guards every field (type, range, and `null` where allowed). It throws naming the run id
and the field, like the existing `extraRounds` check at line 290. The allowed-keys list (line 267)
adds both fields. The back-fill for runs stored before this change (lines 681–689) sets
`phaseBudget: null` and `limit: null`. This state must be persisted because the existing
`handle.*` counters are in memory and do not survive a restart.

## 4. Behaviour

### 4.1 Phase budget

For a closing step with `roundsPerPhase = r`, when the progress source is readable and has phases:

```
phase allowance  = r + phaseBudget.granted      (each phase, and Final checks, alike)
rounds used      = roundsCompleted − phaseBudget.startRound
```

**Back-test (19 loop runs whose plan was still on disk, 13 Dec 2026).** Rounds used track the number
of phases, not tasks: 9 phases of 65 tasks took 10 rounds, 12 phases of 36 tasks took 13, and most
runs used about one round per phase. A per-task budget (`k × tasks + 1`, as version 1.0 of this
spec proposed) gave budgets of 27–164 rounds at k = 2 and 15–87 at k = 1 against 0–13 used, so it
would almost never pause. A flat `r = 3` per phase covers every run except one run's phase that took
8 rounds, which is the kind of phase this pause is meant to show. The owner chose the flat budget.

### 4.2 The decision on CONTINUE

When the closing step reports CONTINUE, the engine does the following, in this order:

1. **Repeated-findings guard.** This is today's fingerprint check at line 1238, moved ahead of every
   limit check so that it applies to every round, granted ones included. Identical findings on an
   unchanged source stop the run with `no_progress`, as today.
2. **Read the progress source and settle the phase.** If the current phase's
   `(position, number, title)` differs from `phaseBudget`'s, or `phaseBudget` is `null`, a new
   phase starts with `granted = 0`. The first budget a loop settles counts the closing round
   (`startRound = roundsCompleted`). A changed phase starts after it (`startRound =
   roundsCompleted + 1`), because the closing round finished the earlier phase. With every task
   ticked, the phase is Final checks.
3. **Overall ceiling.** If `roundsCompleted + 1 ≥ max + extraRounds`, the step stops with
   `limit_reached` and `limit: 'overall'`.
4. **Phase budget.** If `rounds used + 1 > phase allowance`, the step stops with `limit_reached` and
   `limit: 'phase'`.
5. Otherwise the run loops back. While `phaseBudget` is not `null`, the tick guard
   (`roundsWithoutProgress`) is not applied: the phase budget already bounds rounds without a new
   tick, and the repeated-findings guard catches rounds that change nothing.

`shared/pipeline-definitions.mjs:509` (which step the run is heading for) and
`run-engine.js:1617` use the same "may another round run" rule. All three call one exported pure
function, `loopRoundAllowed(step, progress, phase)`, so the rule exists once.

### 4.3 Continue at a limit

`POST /api/pipelines/runs/:id/continue` keeps its route and its idempotent grant matching
(`stepIndex`, `roundsCompleted`, `extraRounds`). The body gains an optional `phaseGranted` (an
integer 0–100: the grants already taken for the current phase). A mismatch is refused with 409, as
`extraRounds` is today. The validator at `shared/pipeline-definitions.mjs:644–659` reports each bad
field on its own, as an RFC 9457 problem with `traceId`.

- At a `'phase'` limit, Continue adds `r` to `phaseBudget.granted`. The button says how many:
  **Run 3 more rounds**.
- At an `'overall'` limit, Continue grants one round, as today. The button reads **Run one more
  round**.
- `run-machine.js:267–325` applies the grant to the field that matches the step's `limit`, and
  clears `limit`.

### 4.4 No readable phased plan (a stated rule, not a fallback)

If the progress source is missing or unreadable, or has no `## Phase` sections, a step with
`roundsPerPhase` behaves as a step without it for that decision: `max + extraRounds` alone, with the
tick guard on, exactly as today. `phaseBudget` keeps its last value and is not used. The read
failure is logged once per run, as `progressWarnings` already does. The task view says why the
phase budget is not applied (4.5). If the plan becomes readable later, the next decision starts a
phase as in 4.2 step 2.

### 4.5 Task view and phone

- **The run view (`server/pipelines/run-view.js`)** adds `roundsPerPhase`, `phaseBudget` (with
  `allowance` and `used` computed), `limit`, and `phaseBudgetState`. The state is one of `applied`,
  `off` (no `roundsPerPhase`), `no_plan` or `unreadable`.
- **The step rail (`describeStepProgress`)** reads `round 2 of 7 in Phase 2 · 10 of 40 overall`
  while a phase budget applies, and today's `round 4 of 8` otherwise.
- **The limit pause** explains which limit was reached: "Phase 2 used its 7 rounds (3 tasks, 2 per
  task)" or "Reached the overall limit of 40 rounds". Its buttons are **Run N more rounds** (or
  **Run one more round**) and **Stop with work remaining**.
- **The phone** reads the new fields as optional. The phone's run parser must accept a run view with
  or without them, because an installed phone build talks to older and newer backends.

### 4.6 Workflow editor

A loop-back step in the builder and in the Settings form gains **Rounds per phase (optional)**,
1–10. While it is set, the existing **Maximum rounds** field is labelled **Overall ceiling**. The
preview text says: "Each phase may use 3 rounds; the run pauses at 40 rounds in
all."

### 4.7 Templates and saved workflows

- **Built-in templates.** The Develop/Test loops of Bug fix, Feature build, Feature from
  requirements and Feature Build from Spec become `loop(40)` with `roundsPerPhase: 3`. Quick change
  and Troubleshoot keep `loop(3)`.
- **Saved workflows.** A saved workflow whose loop step still has the built-in's old repeat
  (`loop_back` to `Develop`, `max: 8`, no `roundsPerPhase`) and whose step prompts match the built-in
  is updated once at the next start. This is the same rule the Bug fix prompt migration uses, and
  it is recorded so that it runs once per database. A workflow the owner edited is left as it is.
- **Runs already started** keep the definition snapshot they started with. A run without
  `roundsPerPhase` behaves exactly as today, including the one-round Continue.

## 5. Acceptance

1. A definition with `roundsPerPhase` on a non-loop step, outside 1–10, or with `max <
   roundsPerPhase` is refused on that field. Definitions without it are unchanged.
2. With `r = 3`, a phase's 3rd round's CONTINUE pauses with `limit: 'phase'` instead of
   starting a 4th, no round pauses earlier, and a new phase resets the count.
3. Continue at a phase limit grants 3 rounds: the next 3 rounds run, and the 3rd one's CONTINUE
   pauses again. A stale `phaseGranted` is refused with 409.
4. Identical REPAIR findings on an unchanged source stop the run in a granted round.
5. Two repair rounds without a new tick do not stop a run whose phase budget applies. They do stop a
   run without `roundsPerPhase`, as today.
6. A missing, unreadable or phaseless plan behaves exactly as today, and the view says which.
7. After a backend restart, an interrupted run resumes with the same `phaseBudget`.
8. Hydrating a stored run with a malformed `phaseBudget` field throws naming the run and the field.
9. The back-test of 4.1 is recorded in the todo, and the templates use `r = 3`.

## 6. Touchpoints

| Area | File |
|---|---|
| Definition validation, round rule, continue body | `shared/pipeline-definitions.mjs` (260–310, 493–509, 644–659) |
| Engine decision and guards | `server/pipelines/run-engine.js` (1236–1295, 1617) |
| Grant transitions | `server/pipelines/run-machine.js` (246–325) |
| Persistence and hydration | `server/pipelines/run-store.js` (267, 290, 367, 681–689) |
| Progress read | `server/pipelines/run-progress.js` (`parsePhaseProgress`, `readProgressCount` wiring) |
| Run view | `server/pipelines/run-view.js` (28–29, 92) |
| Continue route | `server/routes/pipelines.js` (2105–2113, 2328) |
| Templates and migration | `shared/workflow-templates.mjs`, `server/pipelines/workflow-seed.js` |
| Rail text and limit pause | `client/src/utils/pipelineRunStatus.js`, `client/src/components/tasks/TaskView.jsx` |
| Workflow editor | `client/src/components/pipelines/builder/` and the Settings form editor |
| Phone run parser | the Android companion's run view parsing |
| Docs | README (Looping a group of nodes; Continue wording), `docs/steering/api-standards.md` |
