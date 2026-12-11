# Workflow Effectiveness — Feature Specification

**Version:** 1.0
**Date:** 2026-12-11
**Status:** Draft

## 1. Overview

Workflow runs mostly end **Complete**, but the owner's hand is on them more and more. The run
history in SQLite (`pipeline_run_audit`, `pipeline_run_reviews`, `pipeline_runs`) shows where:

| Signal | Observation (owner's database, 22 Nov – 11 Dec 2026) |
|---|---|
| Resumes per run, by week | 1.2 → 1.1 → 3.2 |
| Prompts an agent never took | two agents lost 31% and 19% of theirs since 28 Nov; five others lost none |
| Run errors since 28 Nov | mostly handoff-format refusals (handoff timeout, verification note, Test fingerprint, REPAIR/VERDICT/SUITE lines), not failed work |
| Approval gates | every one approved, none sent back, about 1.3 minutes each |
| Waits for an answer | average 12.6 minutes; a few over 30 minutes, the longest 17.6 hours |
| Role evals | no case ever created |
| Improvement proposals | nine pending, the oldest two and a half weeks |
| Reason for a Resume | never recorded (`detail` is empty on every `resume` row) |

This specification groups seven changes that act on those findings. Each is a phase of the todo
and lands on its own. Phase 1 is specified in full here; the others name their goal, behaviour and
acceptance, and are detailed further when they start.

## 2. Phase 1 — Agent reliability where agents are chosen

### 2.1 Goal

The owner sees, wherever an agent is picked for a role, how often that agent recently failed to
take a prompt and how many errors its steps had, so an agent that loses one prompt in three is not
put into a loop unknowingly. Nothing is chosen or changed automatically.

### 2.2 Source of truth

Read-only, composed on request, never stored:

- `pipeline_run_audit` rows of kind `prompt_submitted`, `prompt_unclaimed`, `agent_restarted` and
  `error`, each keyed by `runId`, `stepIndex`, `attempt` and `createdAt`.
- `team_run_attempts.assignment.agentId` for the same `run_id`, `step_index`, `attempt`: the saved
  agent that ran the attempt. The audit's `agentName` is not used, because an agent can be renamed.
- `pipeline_runs.purpose`: runs with `purpose = 'eval'` are excluded, as for team observations.
- `pipeline_agents`: one result row per saved agent, by its current name. An agent that was
  deleted is not listed.

An audit row with no matching attempt is not counted.

### 2.3 Measures (per saved agent, within the window)

| Field | Meaning |
|---|---|
| `agentId` | the saved agent's UUID |
| `agentName` | its current name |
| `windowDays` | the window, in days, ending now |
| `prompts` | `prompt_submitted` rows |
| `lostPrompts` | `prompt_unclaimed` rows |
| `lostPromptRate` | `lostPrompts / prompts`, 0–1 rounded to three places; `null` when `prompts` is 0 |
| `restarts` | `agent_restarted` rows |
| `errors` | `error` rows in attempts it ran |
| `runs` | distinct runs it worked in |
| `lastActiveAt` | the latest of those rows' `createdAt`, or `null` |
| `verdict` | see 2.4 |

### 2.4 Verdict

- `no_runs` — `prompts` is 0.
- `too_few_prompts` — `prompts` is 1–9.
- `unreliable` — `prompts` ≥ 10 and `lostPromptRate` ≥ 0.10.
- `reliable` — otherwise.

The thresholds live in one pure function (`shared/agent-reliability.mjs`) used by the backend.

### 2.5 API

`GET /api/pipelines/agent-reliability`

- Query: `page` (from 0), `size` (1–100, default 20), `sort` = `agentName|lostPromptRate` with
  `asc|desc` (default `agentName,asc`; the agent id is the tiebreaker; a `null` rate sorts as the
  lowest), `agentId` (UUID, exact match), `days` (integer 1–90, default 14).
- 200: `{ data: [row], page: { currentPage, size, totalElements, totalPages, hasNextPage } }`.
- 400: RFC 9457 problem details with `errors[]`, one entry per bad field, and a `traceId`;
  unknown query fields are refused.
- The route lives in its own module, `server/routes/agent-reliability.js`, not in
  `routes/pipelines.js`.

### 2.6 Interface

One short phrase, in the existing `pipeline-item-meta` style:

| Verdict | Words |
|---|---|
| `unreliable` | `Lost 31% of prompts (43 of 138) · 14d`, in the warning colour |
| `reliable` | `Took 118 of 118 prompts · 14d` |
| `too_few_prompts` | `6 prompts · 14d` |
| `no_runs` | `No runs · 14d` |

` · N errors` is added when `errors` > 0, and ` · N restarts` when `restarts` > 0.

Shown in:
1. **Settings → Agents**, on each agent row, beside its eval results.
2. **Settings → Workflows → Teams**, beside each member's agent and fallback, next to its qualification.
3. **Change team** on a run, beside each step's chosen agent.

A failed read shows `Reliability unavailable` in place of the phrase and an error toast, once per
open screen.

### 2.7 Acceptance

- The measures in 2.3 for a fixture history with two agents, a renamed agent, an eval run and an
  audit row with no attempt.
- Each verdict boundary: 0, 9 and 10 prompts; a rate of 0.099 and 0.100.
- The API's envelope, sort across a page boundary, each 400 field, and unknown fields.
- Each of the three screens shows the phrase for its agent, and the warning style only for
  `unreliable`.

## 3. Phase 2 — Record why a run was resumed

**Goal.** Every `resume` audit row says what the run was resuming from, so the causes behind the
rise in Resumes can be counted.

**Behaviour.** When the owner resumes a run, the `resume` row's `detail` holds the run's status,
`stop_reason`, the current step's name and the latest `error`, `limit_reached`, `needs_input` or
`interrupted` detail of that step (bounded to the audit's 2,000 characters). A summary endpoint
counts resumes by the kind of the event that preceded them, over a window, paginated.

**Acceptance.** A resume after each preceding kind writes that kind; the summary counts a fixture
history correctly; no existing audit reader breaks on the new detail.

## 4. Phase 3 — Handoff refusals are sent back once

**Goal.** A step whose handoff is refused for its form (a missing or malformed verification note,
REPAIR/VERDICT/SUITE line, fingerprint or outcome) gets one chance to correct it before the run
errors.

**Behaviour.** The refusal text is typed into the step's terminal as a correction prompt, with
the rule it broke. The pass's handoff deadline restarts. A second refusal in the same pass errors
the run as today. Commit `c33ea50d` already does this for the closing note; this phase applies the
same path to every handoff check. It is built after, or together with, the Step Outcome Files
todo (`docs/todos/2026-12-09-133653-step-outcome-files.md`), which removes the screen-scraped
outcome itself.

**Acceptance.** For each refusal class: first refusal → correction prompt and an audit
`evidence_correction`; corrected handoff → the run goes on; second refusal → error.

## 5. Phase 4 — Approval gates that ask only when there is something to decide

**Goal.** Unattended runs do not wait for an approval that has always been given.

**Behaviour.** **Wait for my approval** gains a second mode, **Only when flagged**. In that mode
the step waits only when its note has a `Scope warning:` line or lists **Owner checks**;
otherwise it is approved by itself and recorded as such (`approve` with a detail saying why).
Existing workflows keep the mode they have.

**Acceptance.** Note with and without each flag → wait or not; the self-approval is visible on
the step under **Your reviews**.

## 6. Phase 5 — One list of what is waiting for the owner

**Goal.** Nothing waits for the owner unseen for hours.

**Behaviour.** One panel, across projects, oldest first: run questions, approvals, limit
decisions, interrupted, failed and stalled runs, pending assistant proposals and pending
improvement proposals. Each item opens where it is answered. A paginated endpoint composes it from
the existing stores; nothing is stored.

**Acceptance.** Each source appears; answering an item removes it on the next poll; the sidebar
count agrees with the list.

## 7. Phase 6 — Use or retire the measurement that sits idle

**Goal.** Evals, team trials and the improvement loop either produce decisions or stop costing
attention.

**Behaviour.** The pending improvement proposals reach the owner through Phase 5. The
improvement-loop todo is brought in line with what is built. Three eval cases per used role are
made from finished steps with **Make an eval case…** (an owner task). Whatever is still unused
after that is a candidate for removal, decided by the owner.

**Acceptance.** No improvement proposal older than seven days is pending without the owner having
seen it; the todo's ticks match the code.

## 8. Phase 7 — Smaller context for every agent working on CodeDeck

**Goal.** Agents spend less of their context on documentation and on the three largest files.

**Behaviour.**
- `CLAUDE.md` names `README.md` instead of importing it (`@README.md` adds about 11,000 words to
  every session).
- `server/routes/pipelines.js` (≈2,350 lines) is split into route groups under
  `server/routes/pipelines/`, as `CLAUDE.md` already asks past ~400 lines.
- `server/pipelines/run-engine.js` (≈2,300 lines) moves launch, handoff and verification into
  their own modules.
- `client/src/components/TerminalArea.jsx` (≈2,100 lines) moves layout persistence and the
  maximize state into hooks.

Pure refactors: no behaviour changes, existing tests stay green unchanged.

**Acceptance.** The server and client suites pass before and after each move with no test edits
other than import paths.
