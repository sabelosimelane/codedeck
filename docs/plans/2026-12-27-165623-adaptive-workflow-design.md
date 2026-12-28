# Adaptive Workflow — Design Plan

**Date:** 2026-12-27
[Read the contract](../specifications/2026-12-27-165623-adaptive-workflow-spec.md) · [Phased todo](../todos/2026-12-27-165623-adaptive-workflow.md) · [Existing SQLite model](../schemas/schema.dbml)

## 1. Design decisions

Keep the workflow small. The owner supplies a goal. The existing execution step gives Crew responsibility for how to achieve it. Independent Verify determines whether the result satisfies the goal. Executable policy surrounds every costly or irreversible transition. No extra model is needed to choose a mode, approve each assignment or interpret a passing receipt.

### 1.1 Evidence and limits

The small controlled exercises found that tighter prompts could reduce assignments and a matching receipt could avoid a redundant public test. Both prompt variants passed the independent checks. A separate, larger defect batch reached the common test result sooner with parallel implementation. A solo repair addressed the confirmed behaviours but consumed additional time and reduced its token advantage. Both approaches had passed the original narrow independent gate. A wider panel included tests coupled to one implementation.

These observations motivate three design constraints. Count all effort through verified delivery. Distinguish observed behaviour from a test double's assumptions. Preserve positive controls for useful parallelism as well as refusals of waste. One ordered comparison with uneven access to feedback cannot establish a universal team size, monetary saving, staffing threshold or prompt effect. The anonymised lessons are context. All fixtures in this plan are invented and reproducible within CodeDeck.

| Decision lens | Consequence for v1 | Evidence that would change the choice |
|---|---|---|
| Theory of Constraints, current reality and conflict analysis | Compare time to the integrated result. Parallelising a short task behind a shared bottleneck can add overhead without finishing sooner. Admit peers only for independent ready work on a limiting path. | Matched cases where the rule systematically rejects helpful parallelism without reducing risk justify testing a revised admission rule. |
| Systems thinking, limits to growth and shifting the burden | Repeated handoffs can conceal a stalled rule. Keep failure identity across retries, bound recovery, measure delayed reopenings and stop redundant branches. | Demonstrated false holds or unresolved severe escapes warrant changing the policy through a controlled trial. |
| [Self-Managing Agent Teams](https://arxiv.org/html/2612.34628v1) and [Crew §1.4](../specifications/2026-12-24-104004-crew-spec.md) | Peers organise work, share discoveries, recruit and retire. Retain the existing board, worktrees and integration queue. Eligibility checks and independent verification remain product constraints. | Change the coordination model only if controlled evidence shows persistent coordination losses or unsafe delegation. |

A fixed team pays startup cost for a one-line change. A permanent solo worker serialises unrelated defects. A separate planning agent duplicates straightforward intake. Starting with one peer and enforcing justified growth keeps all three cases testable. The policy constrains actions. It cannot guarantee that two models never think about the same problem.

## 2. Component boundaries

```mermaid
flowchart LR
  UI[Workflow picker and live task] --> Host[CodeDeck run controller]
  Host --> Q[Snapshots and quality events]
  Host --> Adapter[Existing launch and report adapter]
  Adapter --> Service[Crew service]
  Service --> Board[Crew board and journal]
  Service --> Work[Isolated member worktrees]
  Work --> Merge[Serial integration queue]
  Merge --> Adapter
  Adapter --> Host
  Host --> Verify[Independent verifier workspace]
  Verify --> Host
  Q --> Measures[Performance and Improvements]
  Measures --> Trial[Trusted review and trial]
  Trial -->|Owner adopts for future runs| Defaults[Revisioned settings]
```

All nodes are local CodeDeck components. The diagram shows control flow. It grants no cross-database authority.

- **Existing engine.** Pin an opt-in definition, an execution agent with the required capability, a separate Verify role, the original scope and limits. Generic engine logic uses receipts, decisions and capabilities. Preserve [Crew §3](../specifications/2026-12-24-104004-crew-spec.md), including the existing file-boundary check. No direct imports, database queries or new branch in the generic engine keyed to a CLI name.
- **Existing boundary adapter.** Extend the allowed adapter with typed local commands for a revisioned activity page, validated answer delivery and policy acknowledgement. Keep the engine-facing contract generic. No new listener or externally reachable service. The owner UI reads authorised projections. Only the adapter can send a validated owner response. A terminal line cannot impersonate an owner or controller event.
- **Crew service.** Enforce member launch, claims, stop requests, generation fencing, integration reservations and bounded turns. A fresh member has the same organisational rights within its assignment. Keep CLI transport, service ownership and isolation. Apply Adaptive rules only under a supported, explicitly bound contract. An unsupported version fails preflight.
- **Independent verification.** Use a separate workspace and fresh agent session. Give the verifier its own view of the frozen input and a protected route for test-only changes. The server enforces candidate identity and paths before accepting the result.
- **Learning.** Consume redacted immutable evidence asynchronously. Extend the existing proposal and trial services. A reviewer outage cannot block product delivery. Ordinary evaluation metrics remain separate from work.

**Staffing and handoff.** Select the documented `self` behaviour once for this board. All peer requests go through admission before the service starts a member. Retain the existing split and reporter contracts. The reporter accounts for coverage and communicates the result without repeating development, diagnosis or final tests. Charge its time and tokens even on a one-member job. Distinguish the number of implementers from the total number of paid sessions.

### 2.1 Mapping to existing persistence

| Owner and documented storage | New use and integrity rule |
|---|---|
| CodeDeck run request, definition and step snapshots | Store the launch identity, policy version, authorised actions, role revisions and selected profile identity. Keep live settings outside the replay path. |
| `quality_snapshots`, `quality_events`, `quality_links` | Store versioned scope, decision, hold, answer, receipt, finding, measurement and acceptance records. Derive projections from the ordered journal. Deduplicate under the owning run. Use explicit authorised links for other runs. |
| Crew units, pieces, notes, members, turns and events | Keep existing kinds. Use scoped work pieces for investigations and existing repair pieces for fixes. Put hypothesis metadata, claim generation, estimated benefit, reservation, cancellation and evidence references in typed events. Retain the existing split piece as bookkeeping without an extra planning terminal. |
| `improvement_model.value` and its revision | Store the bounded trusted-profile selection as a namespaced versioned property. Existing model settings writes preserve the selection. A trust-only change must not alter model availability or erase a pause. |
| Improvement jobs, proposal evaluation and trial draft/adoption | Store the evidence binding, reviewer receipt and judgement alongside existing evaluations. Preserve prior assessments by revision. Retain the existing job statuses. Pin the proposal, trial policy and adoption target. |

The design adds no physical schema. Existing public data transfer objects stay stable. Versioned readers distinguish a documented legacy record lacking the new extension from a malformed new record. Unknown versions block the affected transition with a safe recovery reason. A legacy reader must never erase new fields on update. Validate each field at construction, handoff, persistence hydration and before use. Large evidence uses immutable scoped references and digests. Keep Crew journal entries within their existing size bound. If chunked, validate order, total, complete membership and digest before applying.

### 2.2 Reliability across the two journals

A work event carries version, objective, workflow run, step, attempt, board, round, monotonic source sequence, action ID, generation, actor, event type, UTC timestamp and redacted payload or immutable reference. Validate the source against the controller's launch binding. For a board that has not started, record intake on the host only.

One database transaction validates the current revision, checks invariants and appends the decision plus its pending effect. External process launch, signalling and Git operations happen after commit. The next transaction records actual effects. The host consumes reports in order, rejects a conflicting replay and requests missing ranges. Persist the high-water mark with accepted records. A terminal handoff cannot bypass an incomplete board report. Cross-store delivery is retried with the original identifier.

| Interruption | Recovery and forbidden effect |
|---|---|
| Reservation committed before process launch | Reconcile the recorded launch identity with the local supervisor. Reuse the live session or start exactly once after positively establishing absence. Unknown ownership holds only the affected work. |
| Process stopped before acknowledgement | Recheck the session identity, record cessation and final usage, then release capacity. Never signal a replacement from an expired generation. |
| Integration applied before event acknowledgement | Compare saved parent, intended tree and current ref. Record an already applied change once. A divergent tree requires reconciliation. |
| Answer saved while a board is offline | Resend with the same question, generation and operation ID. A stale answer cannot unblock a different issue. |
| Final verdict races a merge | Compare-and-set on latest scope, integration tree, evidence revision and outstanding writers. Discard a stale verdict. Reuse unaffected receipts only after comparison. |

## 3. Admission, cancellation and recovery

### 3.1 Pure decision function

The policy consumes an immutable board snapshot, current limits, request, resource availability, estimates and known evidence. It returns a decision, reason code, affected IDs, prerequisites for reconsideration and at most one reserved action. Supply time and observations explicitly. Keep process, filesystem, database and model operations outside the function.

Compare two feasible schedules over the same ready work and its descendants. Use the same ordering and duration basis in both. Schedule prerequisite completion before dependants, respect path and heavy-resource exclusions, account for current reservations and serial integration. Break ties by stable original order and piece ID. Include verification only once for a common integrated candidate. Use integer milliseconds. Reject negative, overflowing, stale or dimensionally inconsistent estimates.

**Estimated gain = finish with current capacity − finish with proposed assignment.** The proposed finish already includes launch, context transfer, contention, merge and extra verification. Record predicted additional agent time separately. Estimate inputs carry a source, such as prior comparable timings or a bounded peer estimate with named work and justification. Unknown evidence never becomes a zero-cost launch. An unavailable estimate prevents optional recruitment, while required independent verification and recovery follow their own admission rules.

| Synthetic board | Current finish | Proposed finish | Decision |
|---|---:|---:|---|
| One small edit with no independent piece | 2 min | Ineligible | Keep one owner. |
| Two independent paths of 8 and 6 minutes, one current worker, 2 minutes to start a peer and 1 minute extra to integrate | 14 min | max(8, 2 + 6) + 1 = 9 min | Admit one peer if within budget. |
| Separate activity already fits beneath a longer path | 14 min | 14 min | Reject the tie. |
| Two pieces need the same writer or scarce fixture for their entire duration | 14 min | At least 14 min | Serialise. |

For concurrent proposals reserve against the latest revision in one write transaction. Losing proposals re-evaluate with the winning reservation visible. Never use trial scores, token balance or agent assertions to waive a permission, duplicate, dependency or stop rule.

### 3.2 Scope of interruption

For each confirmed cause record the symptom IDs it explains and the remaining obligations of each competing branch. Stop a branch only when that remainder is empty. Compute the reverse dependency closure for holds. A dependency is released only when all prerequisites are satisfied. A blocked item is never removed from the objective denominator.

```mermaid
stateDiagram-v2
  [*] --> Ready
  Ready --> Claimed: Reserve a generation
  Claimed --> Integrating: Focused checks pass
  Integrating --> Covered: Current merge accepted
  Claimed --> Stopping: Superseded
  Ready --> Cancelled: Unneeded before launch
  Stopping --> Cancelled: Session stopped
  Claimed --> Held: Evidence or decision missing
  Held --> Ready: Valid release
  Covered --> Ready: New contradictory proof
```

A cancelled investigation covers no required work by itself. Reattach remaining obligations before cancellation. Hold evidence and member process state separately. A worker entering a hold releases capacity only once safe. The owner sees a question immediately even if other peers are busy. Retain the existing terminal-wide request for input when no runnable work remains. An answer reopens only named eligible work.

### 3.3 Interaction with existing budgets

The controller retains the existing overall and per-phase accounting, active verifier budget, maintenance-loop protection and permission checks. Reserve only a legal next attempt. Existing workflow ceilings can pre-empt an escalation. Record the pending recovery stage before a grant request. A grant supplies capacity, never new attempts in the chain. A phase limit counts workflow rounds. Grouped defects share the round.

Apply the existing same-rule design evidence at the second failure. In Adaptive the affected owner must demonstrate a new diagnosis and approach before another edit. The service records that gate locally while unrelated work continues. Map any externally required owner decision to the affected scope. A global owner stop or exhausted global ceiling still stops all covered dispatch. An independent product finding never triggers both a standalone integration retry and a workflow retry.

A repair stage is reserved by objective, rule, episode and stage. Link cases and old aliases across attempts. Refuse an identical next approach. Match a prior rule before creating a new chain. A specialist gets a new context, the accumulated evidence and one opportunity to make the correction. A repeat error at that stage produces one question and no new paid assignment. A blocked grant, interrupted handoff or invalid execution receipt triggers recovery of the pending step, never a fresh budget.

### 3.4 Worked batch from intake to verification

Twelve synthetic reports enter a single objective. R1–R5 describe the same missing preview, R6–R9 describe lost search filters and R10–R12 describe inconsistent export counts. Keep the twelve IDs even after evidence establishes three shared causes.

1. The first member retains preview diagnosis. The other two outputs have independent write sets. The board admits the search peer when the projected saving is positive. An active limit of two keeps the export assignment ready.
2. The search fix lands. A free, eligible member takes exports without a new launch. Another hypothesis about previews must pass the same admission test. Once a controlled replay proves the cause, fence redundant investigations immediately.
3. A failing preview repair advances only the preview rule. If the final specialist fails, a preview-dependent check waits. Search and export proof remains useful. The owner sees five unresolved reports and seven covered reports, never a completed twelve-report objective.
4. Once the hold is resolved, Verify checks all twelve original outcomes, including interactions on the combined candidate. Count one objective, three cause groups, the actual assignments and the full recovery effort.

## 4. Evidence and verifier isolation

### 4.1 Two identities

Track **candidate identity** for closure and **check input identity** for reuse. A candidate pins the original snapshot, base, integrated content, protected test suite and dependency manifest. A reusable check also pins the exact test bytes, case selector, procedure, options, relevant transitive inputs, fixture, environment identity, risk, purpose, authority and observed outcome. Use existing fingerprints and redacted handles. Never hash a guessed subset and assume everything else was irrelevant.

A changed journal entry alone provides no new proof. A progress-note edit may change the recorded candidate. Compare the underlying requirements and executable inputs separately. Rebind unaffected proof to the new candidate with an explicit comparison record. If scope equivalence is uncertain, rerun the affected check. Preserve all negative findings until explicitly reconciled. An assertion for behaviour A cannot satisfy a similarly named behaviour B.

The service may suppress a duplicate managed action when its proof or reservation matches. Shell commands a user or autonomous tool runs outside the managed path cannot be prevented by a prompt. Distinguish observed, self-reported and unobserved executions. A missing trace is never evidence of zero waste.

### 4.2 Verification sequence

```mermaid
sequenceDiagram
  participant H as Run controller
  participant C as Execution step
  participant V as Independent Verify
  participant J as Evidence journal
  C->>H: Integrated candidate and sealed handoff
  H->>V: Original scope and filtered candidate
  V->>J: Initial judgement and selected probes
  H->>V: Release findings and prior proof
  V->>J: Reconcile and record measured outcomes
  alt Product failure
    V->>H: Rule and executable cases
    H->>C: Authorise one repair stage
    C->>H: Changed candidate and focused proof
    H->>V: Check impact and outstanding cases
  else Evidence gap
    V->>H: Isolated test-only change
    H->>J: Validate and bind amended candidate
    H->>V: Recheck affected proof
  end
  V->>H: Candidate-bound verdict
  H->>J: Commit only if still current
```

Use a clean candidate export with only declared inputs. Keep implementation transcripts, hidden answers, historical conclusions and generated notes outside the initial review view. Capture origin, independent procedure and result before reading earlier verdicts. Prevent inherited implementation sessions or reused role IDs from defeating this separation. If a role or adapter cannot supply isolation, preflight explains the missing capability.

Use protected originals and an isolated overlay for verifier tests. The supervisor publishes only a checked patch against the expected candidate. Resolve real paths, reject links, moves, new executable hooks, arbitrary snapshots, test-discovery changes, runtime imports from test paths and modifications outside the explicitly allowed set. Run tests in disposable local fixtures with no release authority. Reject mixed patches entirely. The implementation checkout stays untouched until validated publication. A text instruction alone cannot enforce the boundary.

Bind the legitimate test before assigning repair. Where a private case must remain hidden, retain it in the verifier store and publish the failing rule and independent reproducible example. Require matched red/green receipts, adjacent cases and a working control under the existing executable repair contract. Do not expose every held-out answer. A reporter summary is a communication artifact. It cannot count as independent proof.

### 4.3 Verification disagreement

A fixture asserts the order of two persistence calls. The implementation adds an isolation write and the fixture fails before exercising delivery. Retain the failure. Run a separate observation against two malformed records and one healthy neighbour. Assert the healthy delivery occurs exactly once, neither invalid one is delivered and the invalid records remain visible. If behaviour is correct, route the fixture to Verify. If a valid delivery is lost, preserve the product finding even if the fixture is also defective. Store both proofs and both dispositions. Compare alternative solutions using the same behavioural checks.

## 5. Measurement and learning

### 5.1 Accounting example

One member works from minute 0 to 6. Another works from 0 to 4. Verify works from 6 to 8. A different objective consumes three agent-minutes and fails. The first objective takes eight wall minutes and twelve agent-minutes. If only the first is accepted and the cohort is mature, the primary result is (12 + 3) / 1 = 15 agent-minutes per accepted objective, with one of two accepted. A confirmed reopening in the observation window changes the denominator to zero. Report no ratio and retain all measured effort.

Use provider usage receipts with a session baseline and strictly ordered observations. A duplicate cumulative counter contributes zero delta. A counter reset without a recorded session boundary, decreasing counts, uncertain cache semantics or a missing terminal record creates an explicit coverage gap. Keep host totals separate from member components when one contains the other. Reconcile intervals across purpose, role, assignment and linked work. Measure the time between the decision to cancel and acknowledged stop. Compare known token snapshots over that interval or report unknown.

Keep separate views for the first integrated result, cumulative cost through repairs and later follow-up. Report intermediate diagnosis, waiting, handoff, setup and verification rather than hiding those costs. An owner wait contributes to wall time and the interruption count. It is not model effort. Use fixed membership at intake and a controlled UTC clock in tests. Compare original requirements with later outcomes. Do not equate a passing present-day check with historical acceptance.

### 5.2 Corroboration and trial controls

```mermaid
stateDiagram-v2
  [*] --> Proposed
  Proposed --> Pending: No eligible reviewer or review budget
  Pending --> Reviewing: Capacity or eligibility changes
  Proposed --> Reviewing: Trusted peer reserved
  Reviewing --> Withheld: Disputed or insufficient
  Reviewing --> Supported: Matching evidence
  Supported --> Trial: Owner starts
  Trial --> Withheld: Harm or inconclusive result
  Trial --> Eligible: Supported controlled result
  Eligible --> Watching: Owner adopts current revision
  Watching --> Reverted: Owner restores previous revision
```

A pool member is a saved configuration pinned by ID and revision. Canonicalise the model using known provider metadata. Treat a model alias as the same model. Exclude incomplete identities. Exclude the original reviewer session, proposer and duplicate profile identities. Rank eligible different-model peers first, then eligible same-model peers. Tie-break by the saved order. Record only the selected member, reasons and evidence identifiers. Record unavailability or insufficient budget without borrowing an untrusted model. Revocation before adoption invalidates eligibility.

Key a review by proposal revision, change digest, underlying evidence digest and pinned reviewer assignment. A transport retry resumes the same job. Disagreement is a decision, never an invitation to try the next model. Show the rationale and contrary evidence to the owner. The proposal may be revised with new evidence, preserving its ancestry. Verify remains independent of this process.

Extend the existing owner-started paired trials. Freeze cases, scope, baseline, exposure and safe stop rules. Compare the same model, effort, inputs, budgets and independent proof wherever those are not the variable under study. Use a fresh holdout. Alternate the order across pairs. Report unmatched pairs separately. Preserve the existing minimum sample, verdict, watch and revert requirements. Missing independent evidence, new severe escapes, worse verified yield or an exceeded owner-interruption guard disqualify adoption. Never accelerate by dropping checks.

Use the existing workflow-step and team-role adoption mechanisms where applicable. For an Adaptive staffing or execution parameter, bind a single allowed policy value and its old and new revisions in the trial draft. Apply only that value to a new workflow revision after approval. Never edit global permissions or circumvent enforced safety and verification limits. A proposed change that needs new executable logic is reported as a development recommendation and has no direct adoption action. Rollback targets a matching adopted revision and preserves newer unrelated work.

## 6. Delivery and compatibility

| Phase | End-to-end capability | Primary seam to exercise |
|---|---|---|
| 1 | Count objective effort and accepted outcomes | Ordered evidence, member usage, owner acknowledgement and performance projection |
| 2 | Launch any of the four requests with one member | Preview, isolated checkout, first action and existing independent verification |
| 3 | Add useful capacity | Board proposals, conflict checks, wake/recruit, integration |
| 4 | Prevent duplicate work and stop redundant investigation | Concurrent claims, evidence identity, cancellation and restore |
| 5 | Recover or selectively escalate | Stable rule ledger, scoped decisions and dependency release |
| 6 | Verify independently with new regression tests | Filtered first assessment, test-only overlay and final candidate |
| 7 | Observe the whole run | Live projection, owner controls, cost and quality views |
| 8 | Govern permanent improvements | Trusted pool, asynchronous corroboration, trial and revert |
| 9 | Qualify and expose the workflow | Four local journeys, fault tests and compatibility checks |

Each phase contributes an independently usable capability on local fixtures. The public definition is published only after phase 9. Earlier phases use the existing verifier wherever the new test-only workflow is not yet available. They cannot produce a public claim of full Adaptive acceptance. Support old readers and new payload versions before enabling their writers. Ordinary runs remain subject to their pinned definitions. No background rewrite of old outcomes, workflows or trust settings.

**Implementation ownership.** Run handling and quality evidence stay in the existing server workflow services. Board decisions stay in Crew. The settings and performance adapters carry typed local reports. Existing task, workflow, performance and improvement views render authorised projections. Update the project's API standards mapping and workflow audit register for new events and decisions during implementation. The [todo](../todos/2026-12-27-165623-adaptive-workflow.md) specifies local proof per phase.
