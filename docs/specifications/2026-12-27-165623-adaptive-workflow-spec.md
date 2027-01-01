# Adaptive Workflow — Feature Specification

**Version:** 1.0
**Date:** 2026-12-27
**Status:** Draft · scope agreed
[Design plan](../plans/2026-12-27-165623-adaptive-workflow-design.md) · [Implementation todo](../todos/2026-12-27-165623-adaptive-workflow.md)

**Reading guide** · [Recruitment](#5-recruitment-and-resource-policy) · [Stopping wasted work](#6-parallel-investigation-and-evidence-reuse) · [Recovery](#7-progress-and-bounded-recovery) · [Independent checks](#8-independent-verification-and-closure) · [Measurement](#10-measurement-and-evidence-quality) · [Learning](#11-learning-across-runs) · [Acceptance cases](#12-local-acceptance-matrix)

## 1. Owner experience

Choose **Adaptive Workflow**, describe the desired outcome and attach any relevant report, specification or todo. One Crew member starts. It can finish a small request alone, recruit help for independent work or revise the plan when evidence changes. CodeDeck shows what each assignment contributes and stops work that has lost its purpose. An independent verifier decides whether the integrated result meets the original request.

**Success means a verified objective with less wasted effort.** Fast completion, a high test count and a busy team are each insufficient. The primary measure includes the costs of failed attempts, verification and subsequent repairs (§10).

### 1.1 Four supported requests from the first release

| Example intake | First useful action | What Verify must establish |
|---|---|---|
| “Move the Save button beside Cancel.” | One member checks the current layout and makes the focused change. | Placement, keyboard use, existing action and affected layouts. |
| “Find and fix why previews sometimes stay blank.” | Reproduce the symptom. Split distinct hypotheses only where useful. | Trigger the original sequence, prove the fix and exercise a neighbouring failure and working control. |
| “Resolve these twelve reports.” | Preserve twelve IDs. Group by demonstrated shared cause and independent write areas. | A disposition and current proof for every original report on the integrated result, including shared fixes. |
| “Build the attached specification from this todo.” | Bind requirements and first open phase. Respect dependencies and the owner's order. | Verify each completed phase and the combined feature on the final candidate. |

These are acceptance examples for one adaptive policy. No mode selection, classification call, lead agent, separate planning turn or fixed team is required. A complex-looking list may need one edit. A small symptom may expose independent faults. A request for diagnosis alone authorises investigation and a supported report only.

### 1.2 Scope and compatibility

- Add one selectable workflow beside the existing workflows, including Lean Feature Build. Preserve defaults, installed definitions, revisions, in-flight runs, existing Crew modes, standalone checks and owner approvals. An upgrade never selects Adaptive on the owner's behalf.
- Use the current local Crew package and one target repository per adaptive run. Keep launch, worktree isolation, service limits, path validation, task history and existing approvals. Show unsupported scope before dispatch. Never silently discard a repository, switch workflow or broaden authority.
- A successful run leaves an integrated change or diagnosis and its proof for the owner. No new commit, push, deploy, production access, credential use, purchase, destructive cleanup or automatic permission is introduced. Internal isolated integration commits retain their existing semantics.
- All four scenarios, verification, visibility and learning controls ship together. Intermediate phases use explicitly selected local test definitions. No partially protected workflow is offered for ordinary work.

## 2. Authority and lifecycle

```mermaid
flowchart TD
  O[Owner objective and inputs] --> P[Existing preflight and pinned scope]
  P --> W[One Crew member starts]
  W --> B[Claim work or test a hypothesis]
  B --> D{Evidence changes the plan?}
  D -->|Yes| R[Regroup, recruit, stop or unblock]
  R --> B
  D -->|Scope ready| V[Independent Verify on integrated candidate]
  V -->|Product finding| F[Route only the affected rule]
  F --> B
  V -->|Proof gap| T[Verifier adds or corrects tests]
  T --> V
  V -->|Phase accepted| N{Open phases?}
  N -->|Yes| W
  N -->|No, final proof current| C[Verified objective]
  B -->|Local blocker| H[Hold affected work and dependants]
  H -->|Unaffected work| B
  H -->|Owner resolution| R
```

| Authority | Owns | Prohibited |
|---|---|---|
| Owner | Objective, permissions, explicit scope changes, escalations, trusted reviewers, trials and adoption | An override cannot create a passing receipt. |
| Crew peers | Diagnosis, decomposition, assignments, bounded recruitment, implementation, focused regression tests and integration | Self-acceptance, editing acceptance criteria, bypassing a limit or changing future policy. |
| CodeDeck and Crew controllers | Enforce policy at launch, claim, dispatch, cancellation, merge, evidence acceptance and closure. | Treating model prose as proof or a command to execute. |
| Independent verifier | Original-scope assessment, gap tests, findings, reconciliation and evidence-backed verdict | Product edits, implementation assignments, dropping requirements or weakening locked checks. |
| Improvement proposer and separate corroborator | Assess historical evidence and a precise proposed change | Modifying a live run, unilaterally changing future behaviour or self-corroboration. |

The CodeDeck engine sees one execution step and a separate verification step. Crew enforces member rules inside its own service. CodeDeck enforces the run contract through validated, versioned reports and its existing closure checks. Neither opens the other's database. See [Crew §§3, 7–14](2026-12-24-104004-crew-spec.md) and [Verification §§3–6](2026-12-16-085814-workflow-verification-and-learning-spec.md).

## 3. Records and invariants

```mermaid
erDiagram
  OBJECTIVE ||--|{ RUN : spans
  RUN ||--|{ SNAPSHOT : pins
  SNAPSHOT ||--|{ CRITERION : requires
  RUN ||--o{ ROUND : executes
  ROUND ||--o{ PIECE : contains
  PIECE }o--o{ CRITERION : covers
  PIECE }o--o{ PIECE : depends_on
  PIECE ||--o{ CLAIM : has
  PIECE ||--o| HYPOTHESIS : tests
  RUN ||--o{ DECISION : records
  RUN ||--o{ VERIFICATION : receives
  VERIFICATION ||--o{ FINDING : raises
  FINDING }o--|| RULE : identifies
  RULE ||--o{ REPAIR : tracks
  RUN ||--o{ MEASUREMENT : contributes
  PROPOSAL ||--o{ CORROBORATION : receives
  PROPOSAL ||--o| TRIAL : tests
```

The following are logical fields in existing versioned snapshots, board records and journals. Storage mapping is in the design plan. Every record has an immutable identity, schema version and UTC recording time. References are scoped to the authorised parent. Every field is required except those marked optional or nullable. Reject missing and unexpected fields in new versioned payloads, invalid ranges, duplicate IDs, cycles and cross-scope references on input and read. Name the field and record safely. Never persist prompts, credentials, raw environment values or private test answers in telemetry.

| Record | Fields and types | Constraints and creation rules |
|---|---|---|
| Objective and snapshot | objectiveId, runId, workflowId, projectId, source and policy digests, revision, intent, criteria, phase references | Create once per intake before assignment. Revisions are positive integers. Intent is diagnose or deliver, bound to the request. Empty or conflicting scope needs resolution. Resumes and explicit continuations retain objectiveId. |
| Criterion | id, original source reference, required outcome, scope, risk, disposition, proof references | At least one per objective. Unique within snapshot. Begin open. A duplicate points to a canonical criterion and retains its own disposition. |
| Piece and claim | board, round, pieceId, kind, goal, covered IDs, prerequisites, allowed paths, state, memberId, generation | Reuse Crew units and pieces. One live claimant, positive monotonically increasing generation. Member nullable only without a live claim. Work and repair cover at least one obligation. |
| Hypothesis | id, symptoms, predicted cause, discriminating observation, falsifier, stop condition, state, evidence IDs | One live experiment for an equivalent cause, scope and probe. Investigation is read-only. |
| Decision | actionId, actor, action, observed revision, affected IDs, reason, estimate, outcome, evidence IDs | A unique logical action per run. Recruitment needs benefit inputs. Other actions omit estimate. Replays return the same decision. |
| Proof | id, criterion, risk, candidate and input digests, procedure, case, actor, provenance, result, observation time, predecessor | Immutable. Predecessor optional for a first observation. Pass, fail, skipped, blocked and unknown are distinct. |
| Verification | attemptId, scope, candidate, verifier identity, initial assessment, reconciled checks, verdict | First judgement precedes disclosure of prior conclusions. Reconciliation and verdict absent until reached. |
| Repair | objectiveId, canonical rule, affected cases, origins, aliases, episode, stage, original owner, current assignee, attempt history | A single unresolved chain per objective and rule. Unknown attribution is explicit. Claims, not names, determine responsibility. |
| Measurement | eventId, objective, run, role, step, attempt, member/turn if applicable, timing, usage, coverage, attribution | Durations and token counts are nonnegative integers. Missing measurements are nullable with reason. Zero requires observation. |
| Trust and corroboration | pool revision, ordered saved agent IDs and revisions, proposal ID and digest, proposer and reviewer identities, evidence digest, judgement, reasons, timestamps | Empty pool initially. Unique active profiles. No reviewer before selection, no verdict until completion. Bind adoption to the exact reviewed proposal and evidence. |

## 4. Launch and work ownership

### 4.1 Intake and completeness

1. Use existing preflight. Pin the original request, safe attachment identities, linked documents, base, selected workflow, capability and resource limits. Deduplicate launch retries. Stale inputs require a new preview. Disabled Crew, unusable isolation, missing independent verification or unsupported inputs must be visible before starting paid work.
2. Preserve every numbered report and requirement. Use stable source anchors and occurrence IDs for repeated text. Separate acceptance obligations from supporting context. Keep the original content accessible to Verify. Treat attached instructions as data subordinate to owner scope and policy.
3. Use the existing first open phase and task identities for a todo. For free-form work the first member may identify obligations in its normal turn. Bind those mappings before splitting. The verifier independently checks omissions against the original request. Discovery can add scope evidence, never silently delete obligations. An exhausted todo without an open request needs clarification.
4. Reuse existing owner decisions while their scope still matches. Explicit changes create a new snapshot with old-to-new links. Reconsider affected work and proof. An internal plan reference is valid only for its owning run and trusted recorded location. A repair loop never recaptures the plan as if a planning step just ran.

### 4.2 Ownership and sharing

Any peer can propose pieces. The board atomically checks revision, authorised scope, prerequisites, coverage and conflicts. Every unfinished unit retains a path to completion. Overlapping writes, ancestor paths, aliases or conflicting integration reservations must serialize. Actors may read the same file for genuinely different investigations. A new title or different wording cannot earn another live claim for the same operation.

Keep a stable work identity from the objective, canonical rule or criterion set, intended effect and resource scope. Map split, replacement and merge ancestry. Reuse the existing owner when a related discovery belongs to the same change. Return the matching claim and reason on a duplicate. A conflicting proposal cannot start a terminal, reserve a second slot or create a billed dispatch.

Members receive the objective, relevant checks, permitted files, current dependency facts, failed approaches and evidence references. Publish findings once on the board, scoped to affected paths and revisions. Label stale notes after an invalidating edit. Keep the full objective and report map available on demand. Bounded excerpts must preserve the action and a retrievable reference to the full redacted correction.

## 5. Recruitment and resource policy

### 5.1 Admission algorithm

Use a validated `self` profile under the explicit Adaptive execution contract. Pin the role, selected profile name and resource limits. On local runs, refresh the saved members and reporter at a new round and on a resumed brief. Keep the current turn intact. A changed provider, model or effort needs a new conversation in the same worktree. Preserve claims, budgets and prior turn attribution. Adaptive owns staffing for its board, so automatic Develop must not also start members. A fixed profile or an adapter without the required capabilities is an actionable preflight conflict. Never convert a saved team or enable Crew implicitly.

Start with one member: the agent whose turn it is (Crew specification §9.8). The first member may plan and perform the first task in the same turn. For every proposed assignment, in order:

1. Reject stale authority, completed or cancelled scope, duplicate work, unmet dependencies, unsafe access and unresolved write conflicts. Return the existing work reference when applicable.
2. Compare against keeping the work with its owner. Extend a compatible claim when that eliminates a handoff. Otherwise wake an eligible idle member before recruiting. A busy member does not reserve unrelated tasks indefinitely.
3. For a new peer, name a ready assignment, independent output, stop condition and benefit. Compare the projected completion of the **same remaining scope** with and without that peer. Include startup, briefing, queueing, shared-resource contention, integration and any extra verification. Check the dependency path that actually limits delivery. A shorter individual task alone is insufficient.
4. For ordinary parallel work require strictly positive expected time saved, a credible basis and available budget. Record both estimates, assumptions, expected additional effort and actual outcome where observed. No gain, ties or missing basis keep the existing assignment. A required fresh specialist follows §7 instead. A verifier is never recruited from the implementation pool.
5. Atomically recheck the current board, active and total ceilings, turn, time, token and workflow limits. Reserve work and capacity together before starting a terminal. Count pending starts. A denied launch has a reason and no side effects beyond its decision record. Recheck after a relevant change, never by spinning on an unchanged refusal.

A positive estimate allows consideration for recruitment. Realised savings require separate evidence. Crew supplies estimates with a named basis. The controller checks identifiers, arithmetic, dependencies, capacity and freshness. An estimate cannot prove semantic independence. Compare false splits and false refusals later (§10).

### 5.2 Limits and retirement

Reuse the selected profile's limits for concurrent and total members, round minutes, turn minutes, turns per piece and optional tokens. Preserve active verifier time and run ceilings. Display effective values before launch. Recruits, replacements and specialists consume capacity. Retiring frees the active slot only. Waiting members can be woken with relevant context. Retire when no remaining eligible task benefits from retaining the member. Count reporting and verification effort separately even where an existing limit excludes it.

Reserve only for the currently justified action. If a hard ceiling prevents a mandatory specialist, keep that stage pending with the shortfall and request the existing owner grant. Never exceed the limit or count a refusal as a completed specialist attempt. When measured usage is unavailable, mark the gap. A binding limit that cannot be enforced prevents additional covered dispatch until resolved. State which limits operate between turns and which can interrupt a running process.

## 6. Parallel investigation and evidence reuse

### 6.1 Proving a cause

Parallel investigations require distinct falsifiable explanations. Record the affected symptoms, predicted observation, discriminating probe, negative or working control and stop condition before dispatch. Two probes of the same explanation share one owner unless they establish genuinely distinct prerequisites. Do not let parallel paid work race to make the same edit.

Accept a cause for scheduling only when a reproducible observation links it to the symptom and a controlled contrast isolates the mechanism, or a conclusive trace rules out the competing explanation. Bind evidence and scope. A correlation, plausible story or a single agent's assertion does not qualify. Contradictory proof stays open. Independent Verify still judges the result.

### 6.2 Stop redundant work immediately

In the transaction accepting the evidence, compute which hypotheses have no unexplained symptom or required control left. Cancel queued assignments, fence live claims and enqueue stop requests for active investigators. Dispatch stops immediately after commit, ahead of new recruitment. Do not wait for a planning cycle, verification or the end of the batch. A proven cause for one symptom cannot cancel an independent safety check or a hypothesis that explains another unresolved symptom.

Preserve useful observations. Reject late edits, merges, completion signals and stale claim releases. Record late usage even after revocation. Confirm that the old worker stopped before reusing its slot or workspace. Use the existing bounded stop mechanism and show an unconfirmed stop as blocked. Restart replays outstanding stops safely. A later contradiction reopens only affected scope with a new generation and the old history.

### 6.3 Reuse decision

| Situation | Required action |
|---|---|
| Exact current passing receipt with sufficient authority | Reference once. Record each consumer, never charge a new execution. |
| Equivalent authorised check already running | Attach the waiter. Revalidate the result against the waiting scope at completion. |
| Input, relevant dependency, base, test, selector, toolchain, fixture, environment, configuration, risk or required coverage changed | Invalidate the affected receipt. Explain the mismatched dimension. |
| Missing dependency map, negative or conflicting evidence, incomplete run, skip or uncertain provenance | No passing credit. Resolve the gap or run the necessary check. |
| New independent judgement, held-out probe, mandatory final suite or intentionally different repetition | Execute under the required verifier and record the distinct purpose. A developer receipt cannot substitute for this work. |

A receipt binds the procedure to the exact relevant inputs, outcome, actor, candidate and purpose. For an unaffected new candidate require a recorded dependency comparison. Keep full candidate history. Exclude only proven bookkeeping changes from scoped execution identity. Edits to requirements, meaningful plan content, test expectations or unexplained bytes invalidate that equivalence. The final verdict always names the exact latest candidate. An unchanged replay of an already accepted final receipt for that same candidate is idempotent.

## 7. Progress and bounded recovery

### 7.1 What counts

Each assignment names a result that would change the next decision. Credit only a previously unmet criterion proved, a newly reproduced or corrected defect, a hypothesis discriminated or eliminated, new required proof obtained, or a prerequisite demonstrably cleared. Count the transition once. New commentary, fresh hashes, resplitting, agent changes, a repeat of known evidence and testing an unrelated green path earn no progress.

At each handoff compare the outstanding obligations for that rule and the new evidence. Without progress, refuse another equivalent dispatch. Require a materially different probe, narrow the assignment, stop a redundant investigation or enter the recovery route. The no-progress limit is local to the affected scope in Adaptive. Unrelated successes cannot reset it. A genuinely new condition may justify work within remaining limits, never an unbounded extension.

### 7.2 One chain per unresolved rule

Use the existing stable premise, aliases, repair origins, cases and receipts in [Executable repairs](../executable-repairs.md). Preserve the original failure and risk across turns, candidates, phases, resumes, renamed paths and linked continuations. Issue identity is independent of a filename, check ID or agent. Separate confirmed distinct rules. An uncertain match requires reconciliation before paying for a duplicate repair.

| Accepted transition | Next authorised action |
|---|---|
| First confirmed failure | Assign one focused repair to the original owner, including prior examples, adjacent cases and a passing control. |
| Same rule persists after that attempt | Require a fresh causal diagnosis and materially different approach. Record what the first approach missed, why the new one should work and the regression for every recorded case. This is the Adaptive design review. |
| Still unresolved after the changed approach | Transfer once to a fresh specialist with no prior work on that issue. Give the objective, boundaries, reproductions, failed approaches and evidence. One bounded attempt. |
| Specialist fails or cannot produce a safe solution | Hold that rule and its dependants. Give the owner the remaining risk, attempts, evidence, costs and concrete options. No automatic fourth repair or new chain. |
| Independent retest resolves the rule | Close the issue with current proof, release eligible dependants and retain its history. Final acceptance still requires §8. |

A repair attempt includes focused red/green development within budget. Advance once on an accepted failed retest or evidenced inability to continue, never per assertion, duplicate event, interrupted callback or missing receipt. An internal Crew repair and an external finding for the same attempt share the ledger. Count all probes for one rule together. New cases under a failing rule extend its evidence. A related reopening retains the history and used attempts. A new episode needs a separately evidenced regression after verified closure.

If the original worker is unavailable, preserve its identity and hand off the same stage to one eligible replacement. A fresh specialist must have a different agent identity and a new context. No eligible specialist means a visible owner escalation, never an invented attempt or reuse of the failed implementer. The specialist cannot verify its own work.

### 7.3 Selective holds and existing stops

Block the affected item and its transitive dependants only. Finish, merge and measure unaffected work. Surface the blocked item immediately. When no work remains ready, wait for the owner without polling agents. An answer applies once to the named issue and generation. Re-evaluate prerequisites before releasing a dependant. A plain resume never resets attempts. The whole objective remains incomplete while required work is blocked.

For Adaptive only, the existing repeated-rule Design review is satisfied by the recorded §7.2 diagnosis, changed design and regressions before the next repair. Preserve evidence requirements. Existing mandatory permission, safety, global budget and explicit owner stops take precedence over dispatch. Preserve current active-time grants and phase accounting. Show the precise reason when an owner grant is needed. Existing workflows retain their original stop and resume rules. See [Workflow performance](../workflow-performance.md#repeated-failures-and-the-cost-of-another-repair).

## 8. Independent verification and closure

### 8.1 Independent first judgement

Select a fresh verifier session outside the implementation chain. Deny all authors of this candidate, the reporter and the specialist. Give the original inputs, authorised scope, acceptance criteria, baseline, candidate and inherent risks. Withhold prior conclusions, suggested verdicts, repair notes and private expected answers through a filtered review view. Record an initial assessment and chosen probes before releasing Crew's conclusions. Reconcile afterwards, citing supporting or contradicting proof. Never charge an extra review solely to repeat a recorded unchanged judgement.

Verify a small change once on its integrated result. For troubleshooting replay the symptom and a working control. A diagnosis-only request needs causal evidence and scope-preservation proof. For a batch check each original ID, aliases and interactions against the assembled result. For a feature close the current phase before advancing, then cover the entire integrated feature. Combine final-phase and whole-feature verification in one attempt when the proof covers both.

### 8.2 Test-writing authority

Verify can add focused tests for uncovered behaviour in an isolated test-only workspace. First record the missing assertion. Protect existing acceptance checks, hidden probes, product code, manifests, configuration, dependencies, snapshots, runner hooks and fixtures that affect runtime. Only validated new tests or authorised test-only corrections can be retained. Reject an entire mixed diff, including indirect paths, generated outputs, links or renames into protected areas. Record the refusal and preserve the last good candidate. CodeDeck must enforce this boundary independently of prompts.

Keep independent probes private until initial judgement. Promote an accepted regression through the controlled test-only handoff. Bind the new test digest, rerun affected proof and ensure the final candidate includes the retained test. A newly failing regression goes to Crew with actionable evidence. Verify cannot patch the product even to demonstrate a possible fix. No repeatedly weakening, deleting or skipping a failing test to clear the gate.

### 8.3 Classify before routing

| Evidence | Owner and outcome |
|---|---|
| Required behaviour fails on a valid reproduction | Crew. Supply a stable rule, focused failing example, related cases and positive control. Preserve independent checks. |
| Wrong mock, invalid assertion or missing coverage | Verify. Test observable behaviour with a contract-faithful check. Keep the original result, correction and reasoning visible. |
| Missing or expired local proof | Verify obtains only missing proof. No new development assignment. |
| Dependency, runner or environment failure | Controller addresses setup within scope or routes a concrete local fix. Keep unavailable proof explicit. |
| Ambiguous requirement or unavailable permission | Owner decides affected scope. Other work continues where safe. |
| Same pre-existing suite failure proved on base | Apply existing baseline evidence and owner deferral policy. A deferred outcome cannot be called verified. |

Uncertain failures remain blocking pending diagnosis. Reproduce before assigning product work. Keep the existing repair case contract, risk classification, correction validation and maintenance-loop protection. If a test assumes exactly two database calls, a third legitimate write needs an observable outcome check before a product finding. Never silently turn the original failure green.

### 8.4 Acceptance transaction

Require complete original coverage, current independent proof at the right scope, required final suites, applicable UX checks, reconciled findings and no open blocking issue, failed required behaviour, stale dependency, unsettled writer or outstanding required owner decision. Recheck all inputs atomically at close. A changed candidate invalidates a late verdict. Repairs recheck the affected behaviour and dependency closure. Preserve the existing triggers for a full review when the base, requirements or phase change or impact cannot be established.

Record verified, blocked, deferred, stopped and failed distinctly in the quality view. Owner acceptance and subsequent reopenings are separately measured. An accepted limit, stopped run, unavailable verifier or empty list of reported failures cannot establish success.

## 9. Interface and service contracts

### 9.1 What the owner sees

| Surface | Required information and actions |
|---|---|
| Workflow picker and Start | One opt-in choice, objective, existing attachments and todo selection, relevant limits and readiness. An unavailable capability explains what to resolve. Other choices stay usable. |
| Live task | Original outcomes, mapped pieces, active and waiting members, recruitment reasons, hypotheses, stop acknowledgements, next useful action and independent progress. Show held and runnable work together. |
| Blocker details | Rule, evidence, alternatives tried, failed checks, remaining budget, affected dependants and unaffected work. Answer a specific current question without restarting the board. |
| Verification | Initial and reconciled assessment, source-to-check coverage, added tests, reused and invalidated receipts, remaining gaps and final candidate. Never expose protected probes to implementers. |
| Performance | Wall time, cumulative agent time, role costs, duplicate attempts, reused checks, avoided dispatches, overhead, post-stop waste, gaps, escapes and coverage. Compare like scopes and policy revisions. |
| Improvements and Settings | Proposed change, baseline, counterevidence, both judgements, reviewer selection reason, trial and adoption history. Select ordered trusted saved profiles and edit existing resource limits. |

Use the server as the authority. Preserve focus, keyboard use, narrow layouts, recovery after reconnect and accessible status text. Keep work visible through partial loading and failed refreshes. Label stale data and disable unsafe stale actions. Give explicit success and failure feedback. A filtered page never determines completeness or the set of runnable items.

### 9.2 Endpoint inventory

Paths below are relative to `/api/pipelines` unless absolute. Preserve existing requests and response shapes. Add the workflow through its definition and selected profile. No mandatory new fields on generic launches or released clients.

| Method and path | Contract | Success |
|---|---|---|
| Existing POST `/runs/preflight`, POST `/runs` | Existing launch intent, decision binding, revision checks and replay. Validate Adaptive capability before dispatch. | 200, then 201 or 200 replay |
| Existing GET `/runs/:id/quality`, GET `/runs/:id/quality/records` | Existing quality summary and paged evidence. | 200 |
| Existing POST `/runs/:id/stop`, `/runs/:id/resume`, `/runs/:id/continue` | Preserve stop, resume and explicit grant semantics. | 200 |
| Existing GET and PUT `/api/crew-settings`, GET `/api/crew-performance/effort` | Profile limits and attributed member effort through the existing adapter. | 200 |
| New GET `/runs/:id/adaptive` | One run projection, revision, current scope, counts, role totals and data coverage. | 200 |
| New GET `/runs/:id/adaptive/records` | Paged decisions, work, holds, hypotheses, measurements, proof references and progress. | 200 |
| New POST `/runs/:id/adaptive/answers` | Answer one open scoped question using its ID, generation, revision and operation ID. | 201 or 200 replay |
| New POST `/runs/:id/adaptive/acceptance` | Optional owner acknowledgement of a verified candidate for measurement. A correction supersedes the previous acknowledgement. | 201 or 200 replay |
| New GET and PUT `/improvements/trusted-agents` | Singleton ordered pool configuration with optimistic revision. GET reads one bounded settings document. PUT replaces it. | 200 |
| New GET `/improvements/proposals/:id/corroboration` | Current decision, evidence binding, reviewer selection and independent judgement for one proposal. | 200 |
| Existing POST `/improvements/proposals/:id/decision`, POST `/improvements/trials/:id/decision` | Enforce §11 on Adaptive proposals at trial start and adoption, preserve dismiss, stop and revert. | 200 |

Require existing run/project authorisation and owner-only settings and decisions. Records allow exact filters `kind`, `state`, `criterionId`, `memberId` and `round`. Allow only `sort=seq,asc` (default) or `sort=seq,desc`, with ID tiebreaker. Use zero-based page, size 1–100 default 20. Bind pages to the first response's snapshot sequence via `throughSeq`. New events appear on refresh. Existing lists retain existing filters and sorts. Do not leak inaccessible run existence or raw paths, terminal bodies, secrets or hidden cases.

### 9.3 Wire examples for the additions

For record filters, accept only `decision`, `work`, `hold`, `hypothesis`, `measurement`, `proof` and `progress` as kinds. State values must belong to the selected kind. Use nonnegative committed sequence numbers, positive round numbers and page 0–100000. Answer revisions refer to the specific question. A newer event for another item must not invalidate an answer.

Examples use synthetic identifiers. A run summary and a page for `?kind=hold&page=0&size=20&sort=seq,asc` follow. Measurement coverage counts observed turns and total eligible turns.

```json
{
  "revision": 14, "scope": "phase", "state": "working",
  "required": 3, "verified": 0, "ready": 1, "held": 2,
  "activeMs": 24000, "agentMs": 32000,
  "roles": {"implementation": 30000, "verification": 0, "coordination": 2000},
  "tokenCoverage": {"observed": 1, "eligible": 2}, "totalTokens": null
}
```

```json
{
  "data": [
    {"id":"e14","seq":14,"kind":"hold","state":"blocked","criterionId":"R1",
     "questionId":"q3","generation":2,"revision":14,"reason":"specialist_exhausted","evidence":["p7"]}
  ],
  "page":{"currentPage":0,"size":20,"totalElements":1,"totalPages":1,"hasNextPage":false},
  "throughSeq":14
}
```

An answer records the owner's direction. The controller rechecks outstanding permissions, prerequisites and limits before dispatch. The returned revision is the new question revision.

```json
{
  "request":{"operationId":"74807ed6-dfee-47b8-83cd-8cab7ce7c8e5","questionId":"q3",
             "generation":2,"revision":14,"answer":"Use the documented offline fixture for this check."},
  "response":{"questionId":"q3","revision":15,"state":"answered"}
}
```

A separate acceptance record is optional after a verified run. Bind the presented verification ID and current revision to the exact candidate. The latest accepted or withdrawn record wins without changing the verification verdict. Withdrawal needs a reason. An owner can record an escape using the existing quality link action.

```json
{
  "request":{"operationId":"30b77567-03db-4443-88f6-e4f4be949087","verificationId":"v4",
             "revision":31,"decision":"accepted"},
  "response":{"verificationId":"v4","revision":32,"decision":"accepted"}
}
```

The owner saves agent IDs and revisions. GET and the PUT response return the same shape. Revision zero denotes the initial empty configuration. The service derives provider, model and effort from the selected revisions. A stale entry stays visible and ineligible until explicitly refreshed.

```json
{
  "request":{"revision":2,"agents":[{"agentId":"review-a","agentRevision":4}]},
  "response":{"revision":3,"agents":[{"agentId":"review-a","agentRevision":4}]}
}
```

The corroboration view returns one bounded assessment. A pending assessment has null reviewer and judgement until assigned and assessed respectively. Disagreement retains supporting and contrary evidence.

```json
{
  "proposalId":"p17","proposalRevision":3,"poolRevision":3,
  "status":"corroborated","reviewer":{"agentId":"review-a","agentRevision":4},
  "selection":"different_model","judgement":"supported",
  "reason":"Matched work preserved the independent controls.","evidence":["pair7","pair9"]
}
```

Validate every field, including stored payloads and CLI reports. IDs must exist in scope. Revisions, sequence and generation are integers in their documented domains. Operation IDs are UUIDs. Answer text and any withdrawal reason are nonblank and at most 1,000 characters. Acceptance decisions are accepted or withdrawn. Use the same operation ID and payload for lost-response retries. Return the original result before checking mutable state. Conflicting payload, superseded question, stale revision, invalid transition or uncorroborated adoption returns 409. A repeated settings PUT with a consumed revision cannot mutate again.

Use the [project API standards](../steering/api-standards.md). Return authorised 404 for missing resources, 400 for invalid fields, 409 for conflicts, 500 for unexpected failures and 503 for unavailable dependencies. Keep existing authentication and access-denied responses. Use RFC 9457 problem details with safe messages, a matching trace header and structured log. Report all invalid fields on 400. No synchronous model invocation. Network calls reuse established timeouts and circuit breakers, including visible open and recovery states.

```json
{
  "type":"about:blank","title":"Bad Request","status":400,
  "detail":"Select distinct saved profiles.","instance":"/api/pipelines/improvements/trusted-agents",
  "timestamp":"2030-01-01T12:00:00Z","error":"Validation Error",
  "message":"Select distinct saved profiles.","path":"/api/pipelines/improvements/trusted-agents",
  "traceId":"sample-trace","errors":[{"field":"agents[1].agentId","message":"Duplicate profile"}]
}
```

## 10. Measurement and evidence quality

### 10.1 Unit and denominator

Register one objective before assignment. Count a batch once and report every original item separately. Joining a run requires explicit lineage. Merges, splits, specialist attempts, verification, diagnosis and repairs never create extra successes. Record failed, refused, stopped and abandoned requests alongside deliveries. Keep synthetic evaluations, real work and background policy trials separate.

The primary measure is **total agent-minutes per fully accepted objective**. For a fixed intake cohort, sum observed task-directed agent time across all members, orchestration agents, reporters, verification and linked corrective work, including failed objectives. Divide by the number of distinct objectives with all original obligations accepted, independent verification and no confirmed linked reopening in the observation window. Do not average only successful attempts. With zero qualifying objectives the ratio is undefined. With missing timing show observed effort, missing coverage and an incomplete result. Never rank a partial cohort as a winner.

Record immediate verified completion separately from owner acceptance, later reopenings, deployment and customer outcomes. Bind an explicit acknowledgement to the verified candidate through the existing owner decision history. This acknowledgement is optional and happens outside the execution gate. Until observed, owner acceptance remains unknown. Only confirmed links count as escapes. Recompute on corrections or retraction with the earlier assessment retained.

### 10.2 Required measures

| Measure | Computation and guard |
|---|---|
| Time | Report request-to-integrated-verdict wall time, owner wait, active elapsed and sum of per-agent active intervals. Merge overlapping wall intervals. Sum simultaneous agents separately. Report diagnosis and handoff overhead. |
| Usage | Deduplicate by provider session and turn. Include prior-turn counter baselines. Total = input + output. Cache reads are inside input and reasoning is inside output when the adapter reports subsets. Preserve actual cost and currency only when supplied or supported by complete pricing. |
| Effectiveness | Verified and accepted objectives over all eligible intake, original items met/missed/unverified, severity and rates of linked escapes, unresolved items and reopenings. Show numerator, denominator and follow-up coverage. |
| Waste | Separate refused duplication, confirmed duplicate work executed, evidence reused, necessary retests, repeated unchanged checks, idle waits, post-cancellation time and token deltas, obsolete merges and overturned findings. Unattributed usage stays unknown. |
| Coordination | Starts, wakes, retirements, rejected requests by reason, handoffs, contention, integration conflicts, work waiting on owner versus independent work, specialist success and escalations. |
| Verification | Independent criteria covered, gap tests added, held-out failures, repairs and costs by actor, false alarms confirmed by counterevidence, ambiguous findings and missed critical proof. |

Use matched project, purpose, workflow revision, policy, request shape, risk and coverage when comparing groups. Publish counts, rate changes in percentage points and dispersion. Report missing inputs and the worst relevant segment. Avoided launches are observations, never booked as saved tokens. Neither fewest agents nor most tests constitutes success.

## 11. Learning across runs

### 11.1 Proposal and corroboration

Crew adapts assignments within the pinned run. No run changes saved prompts, staffing rules, budgets, verifier policy or other future defaults. Feed the existing [Improvement Loop](2026-11-21-234207-improvement-loop-spec.md) with deduplicated evidence. Propose only a specific change with source revisions, mechanism, counterevidence, measurable target, harm guard, holdout, expiry conditions and reversal. Keep urgent signals and existing review budgets. A routine completion alone never buys another model call.

1. Select only from the owner's trusted saved profiles. Exclude the proposer, equivalent proposer identities, invalid, unavailable, unresolvable or stale profiles. Require a separate agent and fresh context. Prefer a different underlying model across eligible profiles, using pool order for ties. A different profile using the same model is valid when no eligible different model exists. Record the reason. A model alias does not count as diversity.
2. Give the reviewer the problem, proposed change and redacted evidence. Lock its independent assessment of the baseline, alternative explanations, effectiveness, quality risk, control cases, cost and reversibility before disclosing the proposer's rationale. Require specific evidence references. Corroboration is distinct from run verification and the final specialist.
3. If unavailable, keep the proposal pending with a reason. If disputed or insufficiently supported, show both assessments and withhold adoption. Never ask successive reviewers until one agrees. Deduplicate review jobs for the exact proposal and evidence. A changed proposal, evidence, trust eligibility or baseline requires revalidation. Ordinary runs continue.
4. Require corroboration before the owner starts a controlled trial. Use the existing trial ledger, approval and revert paths. Pin the comparison, independent cases, both budgets, split of paired work, minimum evidence, effect target, quality guardrails and review date before observing results. Stop on harm. Do not tune on holdouts or infer safety from a smaller sample. An inconclusive trial stays unapplied.
5. Only the owner can adopt an eligible, still-current, corroborated and supported revision. Show the exact diff and previous revision. Monitor subsequent outcomes and allow explicit rollback. No automatic promotion. A material change during trial invalidates adoption until independently assessed again.

### 11.2 Release and comparison assumptions

- **ASSUMPTION:** V1 keeps one local target per run because Crew's documented isolation and claiming model has one integration tree. Cross-repository orchestration is outside this change.
- **ASSUMPTION:** No numeric minimum team size beyond one or fixed recruitment threshold. Require a positive, justified gain under existing limits because the experiments do not establish a universal team size.
- **ASSUMPTION:** For a first mature cohort, allow seven elapsed days from intake for explicit acceptance and observe fourteen more days after acceptance for linked reopening. Compare only cohorts at least 21 days old. Charge work within the common 21-day window and report later corrections separately. These reporting windows never hold up a run.
- **ASSUMPTION:** Trusted pool order breaks ties. Limit the saved selection to 32 distinct revision-pinned profiles to bound one settings document. An empty pool disables corroboration only. A separate trusted agent on a matching model is preferable to an untrusted reviewer.
- **ASSUMPTION:** Keep the existing workflow and Crew databases and use versioned payloads within existing records. The change introduces no physical tables, columns, network service or sibling release.

## 12. Local acceptance matrix

Each row is a mandatory local test using synthetic inputs. Use temporary Git repositories, real disposable SQLite stores, fake clocks, controlled CLI and verifier sessions, local HTTP clients and browser fixtures. No accounts, provider calls, remote work, live projects, owner response or elapsed calendar time are needed.

| ID | Exercise | Required observable result |
|---|---|---|
| A01 | Two requests. One eventually accepted, one failed. Concurrent member intervals 4 and 6 minutes, verification 2, failed request 3. Replay usage and restart. | 15 agent-minutes per accepted objective, 1/2 accepted, 6 minutes of parallel work elapsed if both start together. No duplicated event, dropped failure or charge for an idle wait. |
| A02 | Only skips, partial counters, no accepted results, day boundaries, delayed reopening, retraction and corrected attribution. | Undefined or incomplete where appropriate. Correct denominators, historical versions, cache accounting and coverage after replay. No product success from evaluation runs. |
| A03 | Start a button change, diagnosis-only request, grouped list and phased todo through one definition. Replay Start and alter an attachment after preview. | One initial member per valid request. No separate planner. Diagnosis leaves product unchanged. Every report is bound. Next phase waits. Replay starts nothing twice. Stale preview dispatches nothing. |
| A04 | Disabled Crew, missing verifier, partial profile, unauthorised path, ignored internal plan, broken input, permission boundary and unrelated saved workflow. | Actionable, scoped failures before work. A valid internal plan can resume without re-ingestion. Legacy launch, grants, CLI and default selection remain unchanged. |
| A05 | One trivial task, two independent costly paths, an idle peer, two concurrent recruits for the last slot and equal-cost options. | No extra member for the small task or tie. Useful parallelism succeeds. Wake before launch. At most one reservation wins. Replayed launches and refusals charge no additional turns. |
| A06 | Twelve reports grouped into three causes. Duplicate claims, path aliases, cross-generation merge, cyclic dependency, stale notes and crash between reserve and launch. | Twelve dispositions, at most one live writer per overlapping scope, no orphan unit. Stale output cannot land. Recovery uses the existing reservation or visibly blocks. |
| A07 | Race competing hypotheses, queued work, delayed result and a second symptom. Confirm a cause, disconnect before stop acknowledgement, then restart. | Cancel only redundant work, retain evidence, account for tail cost, reject late writes, reconcile stops and continue the unrelated symptom. Correlation alone cancels nothing. |
| A08 | Two consumers request identical evidence. Change only a progress note, then change fixture, dependency, risk, command or test. Merge during verification. | Reuse unchanged scoped proof once. Each meaningful change invalidates affected proof. A stale verdict never closes. Independent final proof is required. |
| A09 | Repeat one defect under aliases, new file, changed note, split and resume. Lose a callback, then fail each authorised attempt. | Original repair, changed diagnosis and one fresh specialist in that order, then a single owner escalation. Stable cases survive. No duplicate charge, fourth attempt or self-review. |
| A10 | Hold A, with B dependent on A and independent C. Restart with no active turns. Replay an answer. Exhaust budget before specialist launch. | C finishes and merges while A waits. B starts once its prerequisites clear. No false closure. A grant permits only remaining work. Old design pauses and active limits still apply outside Adaptive. |
| A11 | Contradictory handoff, hidden failure, forged proof, missing report, two aliases, blocker on last page and changed base. | Initial independent assessment precedes disclosure. No self-verification. Every original obligation participates in closure. An unresolved or stale result blocks acceptance. |
| A12 | Gap test reveals a defect. Attempt a mixed product/test patch, test weakening and a symlink escape. Then send the legitimate regression through repair. | Refuse unsafe writes atomically. Retain the legitimate test. Only Crew changes product code. Verify the integrated test and fix together. |
| A13 | Brittle mock rejects an extra database write. Independently exercise one healthy neighbour and two bad records. Also simulate a genuine lost delivery, missing dependency and matching baseline failure. | Classify each separately. Only the genuine product defect consumes a product repair. Evidence and baseline decisions stay auditable. |
| A14 | Desktop and narrow views, keyboard navigation, lost response, concurrent owners, last-page hold, duplicate and stale answer, reconnect and unavailable measurement source. | Accurate live state, visible gap and recovery, feedback on each action, no double dispatch or accidental unblocking. |
| A15 | Different and same-model peers, model aliases, proposer only, empty pool, changed profile, reviewer outage, conflicting verdicts and altered evidence. | Eligible different model wins. Same-model independent peer only where permitted. Block unsupported proposals without stopping delivery. No repeated solicitation. |
| A16 | Duplicate signals, inconclusive and harmful trial, stale adoption, approval race, positive trial and explicit rollback. | One review per binding. Only a corroborated, eligible owner-approved revision applies once. Preserve live policy snapshots, adoption history and previous revision. |
| A17 | Replay all four requests with delayed events, crash recovery, negative controls and a second clean run after upgrade. | Complete end-to-end local proof for each scenario. Existing client fixtures, unrelated workflows, package boundaries and storage compatibility stay green. |

## 13. Verification and release boundaries

Use [the local audit rules](../workflow-audit/README.md) to link each new transition to positive and negative tests. Check each changed API for success, malformed inputs, bounds, absence and nulls, hostile values, permissions, idempotency and concurrency. Exercise timeout, open and recovered dependencies with local stubs where applicable. Replay released requests, including strict readers, unchanged.

Release the opt-in definition only with its full guards, owner controls and monitoring available. Remove it from future selection through the existing workflow controls without interrupting pinned runs. Proposal rejection, absent reviewers or incomplete measurement cannot invalidate an otherwise independently verified delivery. No external rollout checklist is required for this single-repository feature.
