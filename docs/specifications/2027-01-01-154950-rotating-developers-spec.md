# Rotating Developers and Planned Checks — Feature Specification

**Version:** 1.0
**Date:** 2027-01-01
**Status:** Draft

## 1. Overview

A workflow that builds a phased todo gives every phase to one agent and, when its Develop step repeats
until complete, checks the work for the first time after the last phase. This feature adds three things:

1. **Rotation.** The Developer role of a team can hold several agents. They take turns: one agent builds a
   phase, the next agent builds the next one.
2. **Planned checks.** The verification step runs after every N phases, 3 by default.
3. **Verified repairs.** After a failed check, the repairs are verified before the next phase starts. The
   owner can switch this off for a run where speed matters more.

N and the repair switch are chosen in Run workflow, because they depend on how critical the build is.

### 1.1 Why

Measured in the owner's database on 2027-01-01, over the 19 completed runs of a workflow with a repeating
Develop and one closing Verify:

| Signal | Observation |
|---|---|
| Runs that passed their first Verify | 1 of 19 |
| Verify rounds per run | median 6, highest 12 |
| Recorded Verify time per round | about 19 minutes on average |
| When the first of those rounds ran | after every phase was built |

The checks are already paid for, but late. Checking every few phases is expected to move many of them
forward, to a moment when less is built on a mistake. That is an expectation, not a measured result.
Section 9 records what is needed to judge it.

### 1.2 In scope

- Several agents on the Developer role, their order, and the agent that takes each turn.
- The two settings on a workflow and on one run.
- The engine ending Develop for a planned check, sending repairs to the next agent and rechecking them.
- A durable record of who built and repaired each phase and what each check found, shown per run and per agent.

### 1.3 Out of scope

- Crew and the Adaptive workflow. They keep their own staffing and starter rotation (section 3.2).
- Several agents working at the same time.
- Rotation of any other role.
- Criticality levels or presets. The owner sets the two values directly.
- Changing the two settings of a run that has started.
- Ranking agents, or replacing one automatically. The record informs the owner.
- Rewriting the prompts of saved workflows (section 7.5 says how the engine handles what they say).

## 2. Definitions

- **Develop step**: a step `isDevelopmentStep` accepts (`shared/pipeline-definitions.mjs`).
- **Check step**: the step that closes the loop back to the Develop step and for which `isVerifier` in
  `server/pipelines/run-engine.js` is true.
- **Progress source**: the run's Progress file, or `plan.md` in its notes folder when it has none
  (`resolveRunProgressFile`).
- **Phase**: a `## Phase N` section read by `parsePhaseBreakdown`, identified by `(position, number, title)`.
- **Finished phase**: a phase with at least one task and no unticked task.
- **Built phase**: a phase that became finished for the first time in this run. A phase already finished
  when the run started is never a built phase. A phase that was reopened and ticked again is not built twice.
- **Reopened phase**: a phase that was finished when a check started and has an unticked task when it ends.
- **Turn**: the stretch in which one agent holds the Develop step, for one phase or one repair round.
- **Rotation**: the ordered Developer agents of a run.

## 3. Domain Hierarchy

```mermaid
graph TD
  W[Workflow] -->|saves| CS[Check settings]
  T[Team] --> M[Developer member]
  M -->|first agent| A1[Saved agent]
  M -->|rotation| A2[More saved agents]
  R[Workflow run] -->|copies at start| CS2[Check settings of the run]
  R -->|copies at start| RO[Rotation of the run]
  R --> TU[Turn: who, which phase, build or repair]
  R --> CH[Check: planned, recheck or final]
  CH -->|covers| TU
```

### 3.1 Which workflows take the settings

| Shape of the workflow | Check after every N phases | Verify repairs first |
|---|---|---|
| Develop is `until_complete`, and a later check step loops back to it or to an earlier step | Offered | Offered |
| Develop is `once`, and a later check step with `roundsPerPhase` loops back to it or to an earlier step | Not offered: it already checks after every phase. The dialog says so | Offered |
| Anything else | Not offered | Not offered |

`plannedCheckShape(nodes)` in `shared/pipeline-definitions.mjs` is the only place that decides this. It
returns `paced`, `each_phase` or `null`, and counts enabled steps only. Rotation works in every shape.

### 3.2 Where neither applies

- **Crew builds the run.** When the Develop step is assigned to a Crew launcher (`developmentPolicy.owns`),
  the run has no rotation and no check settings. Where automatic development with Crew is on, the owner
  clears **Use Crew** in Run workflow to use this feature. Run workflow says so beside the switch.
- **Adaptive workflow.** Same rule.
- **Eval runs.** They measure one agent, so they never rotate and have no check settings.

## 4. Data model

### 4.1 Team member: `rotation`

Stored in the existing `members` JSON of `pipeline_teams`. No column changes.

| Field | Type | Rule | Default |
|---|---|---|---|
| `rotation` | array or absent | 1–7 entries after the member's own `agentId`, so at most 8 agents. Only on the role `Developer` (case-insensitive) | absent |
| `rotation[i].agentId` | UUID | an existing saved agent that is not a Crew launcher | — |
| `rotation[i].effort` | string or absent | same rule as the member's `effort`; supported by that agent | absent |

- `agentId` and `effort` of the member stay the first agent, so a client that does not know `rotation`
  keeps reading a valid team.
- Two entries may share an `agentId` only with different efforts. The same pair twice is an error.
- `rotation` and `fallbackAgentId` exclude each other: the list does the fallback's work (section 6.5).
- On PUT, omitting `rotation` on an existing role keeps it, `null` removes it, and an empty array is an error.
  This matches `fallbackAgentId`.
- Deleting a saved agent that a rotation names is refused, as for a primary or fallback agent.

### 4.2 Workflow: `checks`

New nullable column `checks TEXT` on `pipeline_workflows`, holding JSON:

| Field | Type | Rule | Default |
|---|---|---|---|
| `everyPhases` | integer | 1–20 | 3 |
| `verifyRepairs` | boolean | — | `true` |

`NULL` means the workflow saved no values of its own and uses the defaults. The column is added to existing
databases without changing any row. Both fields are required when `checks` is saved for the shape `paced`. A workflow whose shape
does not take `everyPhases` stores only `verifyRepairs`. On PUT, omitting `checks` keeps the saved values and `null`
removes them. Workflow templates and packages carry `checks` when it is set.

### 4.3 Run definition

The run copies what it will use. All fields are checked when written and again when read from the database.

| Field | Type | Rule |
|---|---|---|
| `definition.checks` | object or absent | `{everyPhases, verifyRepairs}`; `everyPhases` is 1 for the shape `each_phase`. Absent means the run behaves as before this feature |
| `steps[i].rotation` | array or absent | 2–8 agent snapshots in the order of their turns, each with the fields of a step's `agent`. Only on a Develop step |

Runs that started before this release have neither field and finish under the old rules.

### 4.4 Step progress

| Field | On | Rule |
|---|---|---|
| `checksPassed` | the check step | integer, 0 or more, at most `roundsCompleted`. Absent in older rows, read as 0 |

### 4.5 Table `pipeline_run_turns`

One row for each turn. Written for every run that has `definition.checks` or a rotation, also with one
developer, so that solo and rotating runs can be compared.

| Column | Type | Constraints |
|---|---|---|
| `id` | integer | primary key, autoincrement |
| `run_id` | text | not null, run UUID |
| `turn` | integer | not null, from 1, unique with `run_id` |
| `step_index` | integer | not null |
| `kind` | text | not null, `build`, `repair` or `repair_and_build` |
| `reason` | text | not null, `start`, `next_phase`, `repair`, `quota` or `reassigned` |
| `phase_position`, `phase_number`, `phase_title` | integer, integer, text | all null, or all set. Null for `repair`, and for a run without a phased plan |
| `agent_id`, `agent_name`, `agent_revision` | text, text, integer | not null |
| `agent_effort` | text | null when the agent has none |
| `rotation_size` | integer | not null, 1–8 |
| `built_phases` | text | JSON array of phases built in this turn, `[]` until it ends |
| `started_at` | text | not null, ISO timestamp |
| `ended_at` | text | null while the turn is open |
| `end_reason` | text | null while open, else `finished`, `check`, `quota`, `reassigned` or `run_ended` |

`run_ended` is written when the run completes or is closed. A stopped or failed run keeps its open turn for Resume.
A run has at most one open turn (partial unique index on `run_id` where `ended_at` is null).

### 4.6 Table `pipeline_run_checks`

One row for each check that ended with a result.

| Column | Type | Constraints |
|---|---|---|
| `id` | integer | primary key, autoincrement |
| `run_id` | text | not null, run UUID |
| `step_index`, `attempt` | integer, integer | not null, unique with `run_id` |
| `kind` | text | not null, `planned`, `recheck` or `final` |
| `result` | text | not null, `passed` or `repairs` |
| `covered` | text | not null, JSON array of `{position, number, title, turn}`: the phases it covered and the turn answerable for each (section 9.1) |
| `reopened` | text | not null, JSON array of `{position, number, title, turn, tasks}`; `tasks` is at least 1 |
| `created_at` | text | not null, ISO timestamp |

The turn or check row and the run transition it belongs to are written in one transaction.

## 5. Rotation

### 5.1 Who takes which turn

- **Start.** When the run is created, one agent of the list is drawn at random. The run stores the list
  starting with that agent, the others following in the saved order and going round. The draw happens once:
  replaying the same `requestId` returns the same run with the same order.
- **Next phase.** When the phase of a turn is finished and another phase is to be built, the next agent takes it.
- **Repairs.** A repair round always goes to the next agent in turn, whole, also for phases that agent did not build.
- **One cursor.** Builds and repairs move the same position in the list. After the last agent comes the first.
- **Never inside a phase.** When a pass ends and its phase still has an unticked task, the same agent gets the
  next pass. The existing limits for passes without progress still end a turn that goes nowhere.
- **No phased plan.** The whole work is one turn. Repairs still go to the next agent.
- **One agent.** Every turn goes to that agent, in the same terminal and without an extra attempt.

Example with A, B and C, `everyPhases` 3 and repairs verified first, where A was drawn:

```mermaid
sequenceDiagram
  participant D as Develop
  participant V as Check step
  Note over D: A builds phase 1, B phase 2, C phase 3
  D->>V: planned check of phases 1–3
  V-->>D: repairs needed
  Note over D: A makes all repairs
  D->>V: recheck of the repairs
  V-->>D: passed
  Note over D: B builds phase 4, C phase 5, A phase 6
  D->>V: final check
```

### 5.2 How the switch happens

The switch uses the existing queued agent: the engine sets `nextAgent` on the Develop step before the next
prompt, and `switchAgentBeforeDispatch` starts a new attempt with it. Each agent works in its own terminal,
found or opened by the existing rules, and is cleared before its prompt. The next agent reads the todo, its
session notes and the last check note. No conversation is handed over.

### 5.3 Who may verify

With a rotation of two or more, no agent of the rotation may be assigned to the check step, as its agent or
its fallback, whatever its effort. The start is refused before anything is created, and so is a later change
of that step's agent. With one developer, today's rules stay.

## 6. Turns and interruptions

| Event | Result |
|---|---|
| **6.1 Stop, error, restart, lost tmux server, then Resume** | The open turn goes on with the same agent. No turn is used |
| **6.2 The agent asks the owner** | The turn waits. The answer goes to the same agent |
| **6.3 The owner changes the agent of the Develop step** (at the start or during the run) | That is a choice for one agent: it builds and repairs the rest of the run, and the rotation ends. During a run the change takes effect under the existing timing rules, and the open turn ends as `reassigned` |
| **6.4 The owner gives a stopped run another team** | The run takes the rotation of that team. If the agent of the open turn is in it, that agent goes on. Otherwise one is drawn at random and the open turn ends as `reassigned` |
| **6.5 The agent reaches its usage limit** | The next agent that has not reached its limit takes over the same phase or repair round, as a new turn with reason `quota`. The exhausted agent is passed over for the rest of the run. When nobody is left, the run stops with the existing usage limit error, which names the last agent |
| **6.6 Resume after 6.5 stopped the run** | All agents count as available again, and the last one goes on |

The agents that reached their limit are derived from the turns that ended as `quota` since the last Resume.

## 7. Planned checks

### 7.1 When Develop hands over

After each pass of the Develop step the engine reads the progress source and decides, in this order:

| # | Situation | What follows |
|---|---|---|
| 1 | The turn is a repair round (section 8.1) | Hand over to the check step, whatever the agent signalled |
| 2 | No phase is open | Hand over: final check |
| 3 | The phase of the turn is still open | Same agent, next pass |
| 4 | `everyPhases` or more phases were built since the last check, whatever its result | Hand over: planned check |
| 5 | Otherwise | Next turn |

- Handing over completes the Develop step like a COMPLETE signal. It is never a limit, never pauses for the
  owner and never stops the run. The steps between Develop and the check step run as usual.
- An agent that finishes several phases in one pass is credited with all of them, and all of them count.
- COMPLETE while phases are open still ends the step, as today. The check is then a planned check of what was built.
- A Develop step with `approval` asks for it at each handover, because the owner set that on the step.
- The existing rule that raises the pass limit for a long todo stays. It prevents a pause and does not delay a check.
- A Develop step that is `once` hands over after every pass. When its phase was not finished and never had been,
  the same turn goes on after the check with the same agent. It is not a repair round.
- If the progress source cannot be read or has no phases, there are no planned checks. The step ends on COMPLETE, and one final check follows.

### 7.2 Kinds of check

| Kind | When | What it covers | Tests |
|---|---|---|---|
| `planned` | A phase is open, and the last Develop turn was not a repair round | The phases built since the last passed check, the repairs made since then, and what they touch | The tests of those phases, and the build or type check of each changed package. Not the full suite |
| `recheck` | A phase is open and the last Develop turn was a repair round | The repairs asked for and what changed since the check that asked for them | The failing checks that were named, and the tests of the files that changed |
| `final` | Every task is ticked | The whole change, under the existing closing and repair-round rules | The full suite, as today |

The files changed since an earlier check come from comparing the recorded input files of both, as
`repairBaseline` does. When that record is missing or too large, the check covers the whole change so far.

### 7.3 The result line

At a `planned` check or a `recheck` the agent writes one line in its note:

```
CHECK <attempt> PASSED
CHECK <attempt> REPAIRS
```

The engine refuses the signal, and tells the agent what to correct, when:

- the line is missing, appears twice or names another attempt;
- it says PASSED, but a covered phase has an unticked task or the note lists an open repair;
- it says REPAIRS, but the note names no repair and no covered phase was reopened.

This uses the existing handoff correction and its limits. COMPLETE with a valid `PASSED` line while phases are
open counts as a passed check, not as an error. A final check needs no such line: an accepted COMPLETE is `passed`, and a return to Develop is `repairs`.

### 7.4 What a passed check does to the limits

- A passed `planned` check or `recheck` increases `checksPassed` together with `roundsCompleted`. The overall
  ceiling compares `roundsCompleted - checksPassed`, so a long healthy build never reaches it by being checked.
- A check that covered no newly built or repaired phase is not a passed check for the limits: it counts as a
  round, as today. Otherwise a phase that never gets finished could go round without end.
- The round budget of a phase starts again after a passed check, and the counters for rounds without progress are reset.
- A check with result `repairs` counts as a round, as today.

### 7.5 What the agents are told

The engine adds the rules of this section to the prompt of the Develop step and the check step. The text
starts by saying that it replaces whatever the step's own instructions say about when the work is checked,
whether repairs and a new phase share a pass, and how much one check covers. Saved prompts can say the
opposite, such as "you run once, after every phase is built". The saved prompt itself is not changed.

## 8. Repairs after a failed check

### 8.1 Verify repairs first: on (default)

- The next agent gets a turn of kind `repair`. It is told to make the listed repairs, tick the tasks that hold
  again, and start no other phase.
- The repair round is one pass. It does not count towards `everyPhases`.
- The check step then runs as `recheck`, or as `final` when every task is ticked.
- Passed: the next agent builds the next phase, and the count towards `everyPhases` starts at 0.
- Repairs again: the agent after that gets the next repair round.

### 8.2 Verify repairs first: off

- The next agent gets a turn of kind `repair_and_build`: it makes the repairs, then builds the first phase
  that was never built.
- The turn ends when the reopened phases and that phase are finished. The new phase counts towards
  `everyPhases`. The reopened ones do not.
- The count starts at 0 after the failed check. The next planned check covers the repairs and the new phases.
- When no unbuilt phase is left, the turn is a `repair` turn.

### 8.3 Always

Repairs after a final check are verified before the run can complete, whatever the setting.

```mermaid
stateDiagram-v2
  [*] --> Build
  Build --> Build: phase finished, fewer than N since the last check
  Build --> Planned: N phases built
  Build --> Final: every task ticked
  Planned --> Build: passed
  Planned --> Repair: repairs, verified first
  Planned --> RepairAndBuild: repairs, not verified first
  Repair --> Recheck: a phase is open
  Repair --> Final: every task ticked
  Recheck --> Build: passed
  Recheck --> Repair: repairs
  RepairAndBuild --> Build: both finished, fewer than N
  RepairAndBuild --> Planned: N phases built
  RepairAndBuild --> Final: every task ticked
  Final --> Repair: repairs
  Final --> [*]: complete
```

## 9. What is recorded per agent

### 9.1 Who answers for a phase

The answerable turn of a phase is the last turn that left it finished: its builder, or the agent that repaired
it after it was reopened. A reopened phase is held against that turn only. A phase that was already finished when
the run started has no answerable turn: `turn` is null, and no agent's figures count it.

### 9.2 Figures

Per agent, effort and way of working (`rotating` true when `rotation_size` is 2 or more):

| Field | Meaning |
|---|---|
| `runs` | distinct runs with a turn of this agent |
| `phasesBuilt` | phases it built |
| `phasesChecked` | phases it answered for in at least one check, each counted once per turn |
| `phasesReopened` | those of `phasesChecked` that a check reopened |
| `tasksReopened` | the tasks reopened in them |
| `reopenRate` | `phasesReopened / phasesChecked`, three places, null when nothing was checked |
| `repairRounds` | its turns of kind `repair` that a check followed |
| `repairsPassed` | those whose next check passed |
| `enoughEvidence` | true from 5 checked phases |

These figures describe and do not judge. Phases differ in difficulty and later ones build on earlier ones. The
UI shows no verdict, and under 5 checked phases it says that there is too little to compare. Eval runs are not counted.

### 9.3 Existing team scoring

A run with a rotation of two or more is marked `mixed` in `team_run_attribution`, so that the existing
per-agent team scores never credit one developer with the work of several. A team trial cannot replace the
Developer of a team that rotates, and the reason is given.

## 10. API Endpoints

All errors use the RFC 9457 body with `timestamp`, `status`, `error`, `message`, `path`, `traceId`, and for a
400 an `errors` array that names every bad field. Lists use the `data` and `page` envelope, zero-based pages
and `size` 1–100 (default 20). No new endpoint calls an external service.

| Method | Path | Change | Status |
|---|---|---|---|
| GET/POST | `/api/pipelines/teams` | `members[].rotation` | 200, 201, 400, 409 |
| GET/PUT/DELETE | `/api/pipelines/teams/:id` | `members[].rotation` | 200, 204, 400, 404, 409 |
| GET/POST | `/api/pipelines/workflows`, and `/:id` with PUT | `checks` | 200, 201, 400, 404, 409 |
| POST | `/api/pipelines/runs`, `/api/pipelines/runs/preflight` | optional `checks` | 200, 201, 400, 404, 409 |
| PUT | `/api/pipelines/runs/:id/team` | sections 5.3, 6.3 and 6.4 | 200, 400, 404, 409 |
| GET | `/api/pipelines/runs`, `/api/pipelines/runs/:id` | `checks`, and `rotation` on the Develop step | 200, 404 |
| GET | `/api/pipelines/runs/:id/turns` | new list | 200, 400, 404 |
| GET | `/api/pipelines/runs/:id/checks` | new list | 200, 400, 404 |
| GET | `/api/pipelines/developer-results` | new list | 200, 400 |

| List | Exact filters | Sort (default first) | Tiebreaker |
|---|---|---|---|
| `/runs/:id/turns` | `kind`, `agentId` | `turn,asc`, `turn,desc` | `id` |
| `/runs/:id/checks` | `kind`, `result` | `createdAt,asc`, `createdAt,desc` | `id` |
| `/developer-results` | `agentId`, `rotating`; `days` 1–90 (default 30) | `agentName,asc`, `agentName,desc`, `reopenRate,asc`, `reopenRate,desc` (null lowest) | `agentId`, effort, `rotating` |

Rules for starting a run:

- Without `checks` the run takes the workflow's values, else the defaults. Released clients, such as the phone
  app and the Assistant's `start_run` proposal, send none and keep working.
- `checks` may hold one or both fields. A missing field is taken from the workflow, else the default.
- `checks` is 400 for a workflow without a fitting shape, a run built by Crew and an Adaptive run.
  `checks.everyPhases` is also 400 for the shape `each_phase`.
- `checks` is part of the recorded request. Reusing a `requestId` with other values is 409.
- An agent of the rotation on the check step is 400 on `stepOverrides` when an override put it there, else on `teamId`.

## 11. Request and response examples

Team member:

```json
{
  "role": "Developer",
  "agentId": "11111111-1111-4111-8111-111111111111",
  "effort": "medium",
  "rotation": [
    { "agentId": "22222222-2222-4222-8222-222222222222", "effort": "high" },
    { "agentId": "33333333-3333-4333-8333-333333333333" }
  ]
}
```

Added to a run start, and to a workflow:

```json
{ "checks": { "everyPhases": 1, "verifyRepairs": true } }
```

Added to the run view. `rotation` is on the Develop step and absent with one developer:

```json
{
  "checks": { "everyPhases": 3, "verifyRepairs": true, "builtSinceCheck": 2, "nextKind": "planned" },
  "steps": [{
    "name": "Develop",
    "rotation": {
      "current": 1,
      "agents": [
        { "id": "11111111-1111-4111-8111-111111111111", "name": "Agent A", "effort": "medium", "atLimit": false },
        { "id": "22222222-2222-4222-8222-222222222222", "name": "Agent B", "effort": "high", "atLimit": false }
      ]
    }
  }]
}
```

`nextKind` is `planned`, `recheck`, `final`, or null once the run has ended. `current` is the index of the agent that holds the turn.

`GET /api/pipelines/runs/:id/turns`, one row:

```json
{
  "id": 7, "turn": 4, "stepIndex": 1, "kind": "repair", "reason": "repair", "phase": null,
  "agent": { "id": "11111111-1111-4111-8111-111111111111", "name": "Agent A", "revision": 2, "effort": "medium" },
  "builtPhases": [], "startedAt": "2027-01-02T09:00:00.000Z", "endedAt": "2027-01-02T09:12:00.000Z", "endReason": "check"
}
```

`GET /api/pipelines/runs/:id/checks`, one row:

```json
{
  "id": 3, "stepIndex": 2, "attempt": 1, "kind": "planned", "result": "repairs",
  "covered": [{ "position": 1, "number": 1, "title": "Store", "turn": 1 }, { "position": 2, "number": 2, "title": "Routes", "turn": 2 }],
  "reopened": [{ "position": 2, "number": 2, "title": "Routes", "turn": 2, "tasks": 1 }],
  "createdAt": "2027-01-02T08:58:00.000Z"
}
```

`GET /api/pipelines/developer-results`, one row:

```json
{
  "agentId": "22222222-2222-4222-8222-222222222222", "agentName": "Agent B", "effort": "high", "rotating": true,
  "runs": 4, "phasesBuilt": 9, "phasesChecked": 9, "phasesReopened": 2, "tasksReopened": 3, "reopenRate": 0.222,
  "repairRounds": 3, "repairsPassed": 2, "enoughEvidence": true
}
```

## 12. User interface

- **Teams.** The Developer member gets **Add another developer**. Each developer has an agent and an effort, can
  be moved up or down and can be removed. The text says that a random one starts and then they take turns in this
  order. With a second developer the fallback selector is replaced by "The next developer takes over when one reaches its usage limit".
- **Run workflow.** Where section 3.1 offers them: a number field **Check after every … phases** with the hint
  "1 for critical work, 3 for normal, more for low risk", and a switch **Verify repairs before the next phase**.
  They start with the workflow's values. The Develop step lists its developers. A value changed here applies to this run only.
- **Workflow builder.** The same two fields, saved with the workflow. Values equal to the defaults are still saved once the owner sets them.
- **Task view.** The Develop step says whose turn it is, for which phase, and after how many more phases the next
  check comes. The check step names its kind. A list **Phases** shows who built each phase, who repaired it and which checks reopened it.
- **Teams, per developer.** The figures of section 9.2, rotating and solo apart.
- Every save and failure gives a toast with the server's message. Loading, empty and failed states are visible. Colors come from the existing CSS properties.

## 13. Acceptance Criteria

| ID | Observable result |
|---|---|
| A1 | A six-phase run with agents A, B and C gives each of them two phases, in turn, starting with the one drawn. An injected random source makes the draw repeatable |
| A2 | A run with one developer and no planned checks sends the same prompts to the same terminals, in the same attempts, as before. A run without `definition.checks` finishes under the old rules |
| A3 | A pass that leaves its phase open is followed by the same agent. Stop, a backend restart and Resume keep the agent and use no turn |
| A4 | A usage limit hands the same phase to the next available agent. When all have reached it, the run stops with the existing error, and Resume goes on |
| A5 | An agent of the rotation on the check step is refused at the start and on a later change, with nothing created or changed |
| B1 | With `everyPhases` 3, a seven-phase run is checked after phases 3 and 6 and at the end. With 1, after every phase. With 20, only at the end |
| B2 | A planned handover never produces `limit_paused`, `stopped` or `needs_input` |
| B3 | Twenty passed planned checks use no round of the overall ceiling. Failed ones each use one |
| B4 | A result line that is missing, doubled, for another attempt or contradicted by the todo or note is refused with a correction. COMPLETE with PASSED while phases are open goes on building |
| C1 | On: a failed planned check is followed by a repair turn of the next agent, a recheck, and only then a new phase |
| C2 | Off: the next agent repairs and builds one new phase in one turn, and the next planned check covers both |
| C3 | After a failed final check, the repairs are verified in both settings before the run completes |
| D1 | The turns and checks of a run name who built, who repaired and what was reopened, and survive a backend restart |
| D2 | The figures per agent follow section 9 for a phase that is built by A, reopened, repaired by B and reopened again |
| D3 | A rotating run is `mixed` in the existing team scoring |
| E1 | Each changed or new endpoint is tested on success, every bad field, limits just inside and outside, null and empty values, hostile text, and the same request sent twice |
| E2 | Each field of a team rotation, workflow checks, run definition, turn row and check row has its own guard, with a test that it rejects a bad stored value and names the row and field |
| E3 | A released client that sends neither `rotation` nor `checks` can read and save teams and workflows and start runs without losing either value |

## 14. Assumptions

Decided while writing, where the owner had not stated a rule:

| ASSUMPTION | Reason |
|---|---|
| At most 8 developers, and N at most 20 | Enough for every todo seen so far, and bounded |
| N counts built phases, not prompts | A phase that needs two passes should not bring a check forward in the middle of the work |
| Only a passed check restarts the coverage of the next planned check; the count towards N restarts after every check | Nothing that failed can drop out of the next check |
| Workflows that saved no values use 3 and on from the release | The owner asked for these defaults. Runs in progress are not affected |
| Choosing one agent for Develop in a run ends the rotation for that run | The existing control means "use this agent" |
| A repair round is one pass | It is always checked next, so a second pass without a check would add nothing |
| The list replaces the fallback agent only where it has two or more agents | A single developer keeps today's behavior |
| A reopened phase counts against whoever last finished it | The builder should not be blamed for a failed repair by someone else |
| The full suite is not run at a planned check | It is the slow part. The final check still requires it |

## 15. Error handling and observability

- Every rule in sections 5 to 8 is a pure function with no access to the database, Git or a terminal.
- A turn or check that cannot be stored fails the transition, and the run stops with an error that names the record. No run goes on without its record.
- Each drawn starter, turn, handover and check result is one audit event of the run, with IDs and fixed words only.
- New operations are registered in `docs/workflow-audit/`, so that `npm run audit:workflow` reports no drift.
