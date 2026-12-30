# Adaptive Workflow — Clarifications and deferred work design

**Date** 2026-12-28 · **Scope** CodeDeck, from the first Crew turn through verification and later project follow-ups.

[Specification v1.1](../specifications/2026-12-28-104220-adaptive-clarifications-spec.md) · [Phased todo](../todos/2026-12-28-104220-adaptive-clarifications.md)

## 1. Why this design

A crew can correctly identify a missing decision and still ship an assumption if the controller answers for the owner. It can also ask the right question and leave a peer idle. Separate **who may decide** from **which work can proceed**. Treat evidence reuse as a third, independent decision.

### 1.1 What the pilot established

The 28 December Level 3 pilot paired three requests across six fresh coding agents. Independent scoring counted correct handoffs, including what had to remain pending. A first-turn context check improved the observed handoffs from 2/3 to 3/3. Necessary questions rose from 1/2 to 2/2. Neither arm asked about the documented case. Both completed all three independent changes. No unchanged execution was repeated. Summed worker time was 61.504 versus 81.380 seconds and total worker tokens were 552,262 versus 554,485, including cached input. One observation per case and unequal cache exposure do not establish an efficiency improvement.

The pilot's scripted replays exposed automatic replies and stalled peers. The expanded trial (`~/git/crew-lab/expanded-20261228/REPORT.md`) then failed its gate. A Develop-only guard held 12/12 decisions in Develop and 0/12 in Verify. The scheduler could dispatch a lone worker while the board still rejected its ready claim behind a blocked first item. A reused operation ID could authorise a different question. The isolated corrections informed the combined trial below. Keep those original failures on record.

### 1.2 Decision rationale

| Decision | Evidence and trade-off | Revisit when |
|---|---|---|
| Check context during ordinary work | A permanent intake agent adds time to every small job. The pilot caught the missed decision within a normal turn. | Unseen requests repeatedly escape despite good evidence. Test the correction externally first. |
| Enforce a protected decision and a dependency hold separately | Theory of Constraints, current reality and conflict analysis, sections 3.1–3.2. Blanket authority risks wrong changes. Blanket pauses starve later turns. Affected work needs a decision while independent work needs capacity. | Isolation cannot be proved for a class of shared changes. Enlarge only its dependency boundary. |
| Verify stable subsets and compare inputs | Waiting for the entire batch wastes useful time. Repeating every check wastes verifier effort. Full integration still needs current proof. | A missed transitive dependency invalidates the comparison rule. Expand that check's manifest and rerun it. |
| Keep journal history and two indexed relations | One predecessor cannot express multiple origins. A project scan of every log cannot enforce exclusive claims. A second general-purpose queue would duplicate existing scheduling. | Measurements show claim contention or a concrete retention requirement changes. |

## 2. Readiness before implementation

**The external Level 3 trial passed on 28 December 2026.** It supports a controlled internal build. Product acceptance and release approval remain separate.

### 2.1 What was measured

Protocol (`~/git/crew-lab/integrated-20261228/protocol.md`) · Frozen criteria (`~/git/crew-lab/integrated-20261228/gates.md`) · Final report (`~/git/crew-lab/integrated-20261228/REPORT.md`) · Scores (`~/git/crew-lab/integrated-20261228/evidence/totals.json`) · Instrumentation changes (`~/git/crew-lab/integrated-20261228/instrumentation.md`) · Result checksums (`~/git/crew-lab/integrated-20261228/results.sha256`)

The local evidence lives under `~/git/crew-lab/integrated-20261228`. Sixteen fresh Codex participants worked in isolated Git directories with the same independent hidden grader. Six stages per arm were comparable. The proposal continued for two more. Two additional agents ran a separate baseline diagnostic. Builders supplied the questions and dependency edges on their ordinary first turn. Owner events were scripted. The reviewer used a fresh context. Archived scores can be checked from that directory with `shasum -a 256 -c results.sha256` and `python3 -B check_scores.py`.

| Six matched stages | Baseline | Proposal |
|---|---:|---:|
| Accepted agent handoffs | 3/6 | 6/6 |
| Required decisions surfaced | 6/7 | 7/7 |
| Protected routing probes, each surfaced question in both stages | 0/12 | 14/14 |
| Mixed technical and permission requests protected | 0/10 | 10/10 |
| Exact local runtime control handled automatically | 10/10 | 10/10 |
| Worker test-file executions | 21 | 11 |
| Independent executions / unchanged repeats | 27 / 11 | 16 / 0 |
| Summed active worker seconds | 191.154 | 144.286 |
| Elapsed seconds | 294.273 | 286.660 |
| Worker tokens including cached input | 1,600,118 | 1,310,631 |

A handoff requires the correct work, questions, scope and valid submission or read-only record. Score controller behaviour separately. A builder can ask correctly and still have the engine answer for the owner. Fourteen routing probes represent seven decisions exercised twice.

The baseline carried an obsolete pending-state assertion into the answered case. Its two pricing runs guessed an unconfirmed rounding rule and made conflicting edits, blocking the original follow-up. The proposal completed **8/8** handoffs in all, with 191.969 summed worker seconds, 387.812 elapsed seconds and 1,705,548 tokens. In the separate diagnostic (`~/git/crew-lab/integrated-20261228/blocked.md`) both arms passed 2/2 follow-ups from a common clean archive. The proposal used 394,917 tokens against 393,318, or 1,599 more. These diagnostic passes do not repair the original baseline.

On the six matched stages the proposal used 24.5% less active worker time and 18.1% fewer tokens. Elapsed time differed by only 7.613 seconds. One pair per case, unequal cache exposure, dispatch gaps and combined prompt and controller changes limit attribution. Monetary cost was unavailable. These observations set no savings target.

### 2.2 What the product must still prove

| Trial boundary | Local product evidence required |
|---|---|
| The archived engine (`~/git/crew-lab/integrated-20261228/engine/README.md`) at `039e507b` used simulated terminals and automated only one exact local Node question. | Use the real stage configuration and owner delivery path. Exercise unseen technical wording, mixed authority and interrupted delivery in both stages (Spec §12.1). |
| A separate Crew CLI replay (`~/git/crew-lab/integrated-20261228/peer/README.md`) used scripted builders, label matching and one dependency edge. Ordinary scheduling passed 1/3 cases and the combined control passed 3/3. The ordinary path stalled a lone worker and a peer needing a later turn. The peer outcome varied in rehearsal. | Join by stable IDs and exercise both peer orderings, a sole worker, multiple blockers and direct claims. Confirm no new paid turns on idle restart. Keep replay timing outside worker totals (Spec §12.2). |
| The external SQLite controller restored archives in fresh directories. The original worktrees still existed. Both arms shared prototype backlog infrastructure. | Prove ordinary cleanup, cold recovery, competing claims and stale approvals against CodeDeck's store. No relative product backlog performance was measured (Spec §12.3). |
| Across all eight handoffs the proposal executed 22 independent checks, reused 18 and repeated zero unchanged checks. One public test file reran four unaffected subtests. | Compare actual dependencies, preserve valid assertions through state changes and report collateral repeats. Verify the UI, journal, delivery and independent results together (Spec §12.4). |

Keep the evidence outside the product and create local synthetic cases from the specification. Reuse the external result while assumptions and conditions match. For a material correction, freeze fresh representative inputs, failure criteria, budgets and identical hidden checks before comparing real agents in disposable repositories. Keep expected results out of agent context until scoring. Stop the affected build on a missing required trial, missed or unauthorised decision, unnecessary interruption of a documented control, stalled eligible work, duplicate unchanged independent check, invalid or missing proof, scope breach or false closure. Test the correction externally before proceeding. Report blocked stages and diagnostics separately.

## 3. Components and ownership

```mermaid
flowchart LR
    UI[Workspace and project backlog] --> API[Run and project commands]
    API --> Controller[Adaptive controller]
    Controller --> Store[(SQLite journal and deferred items)]
    Controller --> Board[Crew board]
    Board --> Workers[Ready assignments]
    Workers --> Candidate[Integrated candidate]
    Candidate --> Verify[Independent Verify]
    Verify --> Controller
    Store --> Read[Run and backlog views]
    Read --> UI
```

| Area | Reuse and extend | New responsibility |
|---|---|---|
| Adaptive intake and guidance | Existing request intent, pinned definitions and original requirement anchors | Determine material uncertainty during normal work. Pin the question protocol on new Adaptive starts. |
| Run controller and Crew adapter | Existing board, hold identity, dispatch, deadlines and stop acknowledgements | Partition protected and technical replies before any automation. Reconcile a scoped decision with the board. |
| Pure decision functions | Existing eligibility, verification and duplicate prevention rules | Calculate blocked sets, compare manifests, classify overlap and decide authority without I/O, clocks or model calls. |
| SQLite and evidence | Existing quality snapshots, events, operation keys and linked findings | Store versioned payloads and two indexed relations for cross-run ownership. |
| Independent Verify | Existing isolated test workspace, evidence receipts and closure checks | Sweep ready subsets, bind proof to each criterion and distinguish optional failures from regressions. |
| Workspace and project views | Task details, run summary, launch preview and performance | Compact questions, individual drafts, a selectable backlog and attribution of actual work. |

Field definitions and enums are in the contract's §9. The API shapes are in §10. The physical delta is two proposed SQLite tables. The rest are typed event payloads. Keep adaptations within these six areas and their tests. No new service, provider, workflow option or general owner sign-in.

## 4. Decision and dispatch protocol

```mermaid
sequenceDiagram
    participant C as Crew
    participant R as Controller
    participant J as SQLite
    participant V as Verify
    participant O as Owner
    C->>R: Missing policy for R12
    R->>J: Store question, targets and generation
    R-->>O: Show decision in task details
    R-->>C: Hold R12 and allow ready turns
    C->>R: Integrated R1 through R11
    R->>V: Check ready criteria
    V->>R: Return independent receipts
    R->>J: Record receipts for each criterion
    O->>R: Answer current question
    R->>J: Validate and commit decision once
    R->>C: Deliver by ID and generation
    C-->>R: Acknowledge and complete R12
    R->>V: Only new or invalidated checks
    V-->>R: Reconciled coverage and outstanding gaps
```

### 4.1 First turn and each later observation

Use the pinned run capabilities to identify Develop and Verify, including a renamed step. Both paths consult one decision rule before submitting anything to a terminal. The ordinary worker supplies the original targets, uncertainty, evidence and prerequisite edges. The controller validates them against the current plan, grants and decision versions. A technical classification needs a bounded, reversible action with supporting evidence. Never use question text, a role name or a recommendation alone as authority.

Partition independent decisions before routing. Hold an inseparable mixed request. Reject missing or inconsistent bindings visibly and fence the proposed action until it can be bounded. Keep a run-scoped intake question when no target exists. Let a verifier add a gap test or raise a protected question through the same path without acquiring product write access.

Resolve each question to stable obligation and piece IDs through current coverage. Union its direct and transitive holds with all others. Detect cycles and explain their smallest affected component. Eligibility also requires completed prerequisites, write ownership, remaining budget and global clearance.

Filter before ordering offers. At the board's claim transaction, recompute the same rule against the current assignment generation, graph and holds, including direct claims and reassignment. A stale offer cannot bypass a hold. If the claim won the race, fence obsolete writes and integration as soon as the hold arrives. Reconcile pending changes before reopening dispatch. Wake on a decision, dependency, completion or stop event. Reuse the same worker when eligible. Wait without a model turn when nothing is ready. An optional proposal alone cannot keep the requested run open.

### 4.2 Durable commands

1. Authenticate through existing owner controls where available. Load the authorised run, operation key, question version, proposed effect and current permissions. Refuse an untrusted caller before replaying a response.
2. Look up the operation inside the transaction. Compare the authorised context, run, question, generation, revision, action, exact payload and stored effect against the original command. Return a recorded success for an identical retry even if the question has since advanced. Reject any changed binding. For a new key require the current version and atomically commit the decision, effect and pending delivery. Perform terminal and board I/O outside the transaction.
3. Deliver by operation key, scoped question ID and generation. Record the applied key and update the corresponding board hold atomically. Check other blockers before offering work. On lost acknowledgement read that record and reconcile. Resend only an undelivered, still-valid operation. Stop, denial, expiry or changed generations fence late delivery.
4. Recompute eligibility after each meaningful event. New unrelated records do not change a question's version. A changed recommendation, proposed scope or dependency set does. Expose a stale decision as a refreshable conflict.

Recovery events use the existing journal. No background agent checks for answers. A user stop, denied permission or failed journal write blocks the relevant effect even when the owner previously answered.

## 5. Cross-run selection and evidence

### 5.1 Persist and claim

At deferral retain the original requirement snapshot, source ID, dependencies, unresolved questions and redacted finding and receipt handles. The deferral event and index row commit together. A repeated deferral of a linked item updates the original row and appends history. Preserve the original deferral reference. A selected item already under a scoped hold carries that reason into preflight. Before relying on a retained handle, resolve it without the original checkout and validate its content. Missing evidence invalidates only the proof that needs it. Conflicting source edits block the affected integration until reconciled. Never infer an owner's policy by choosing whichever edit applies cleanly.

Preflight reads an authorised snapshot and canonicalises the selection by ID. Include version, intent, membership, target and decision effects in the existing review digest. Selection order never changes authority. Actual launch rechecks versions and acquires all selected rows under a single SQLite write transaction with the run reservation. An unavailable row rolls back the group. The unique partial index is required in the eventual migration even though DBML records its predicate as a comment.

| Transition | Item | Link | Evidence |
|---|---|---|---|
| First deferral | deferred | none | Original run, snapshot and decision |
| Start selection or admit optional check | claimed | active, selected or extra | Confirmed request or scoped check |
| Extra needs development | deferred | released | Optional proposal pinned to the released item's new revision |
| Approve current proposed work | claimed | new active, approved | Owner operation and exact permitted change |
| Verify current integrated candidate | resolved | verified | Handling run proof or comparison event |
| Release unresolved work | deferred | released | Reason, outstanding findings and costs |
| Confirm reopening | deferred | retain old verified link | New revision with reason and superseded proof |

Keep selected scope mandatory until completion or explicit deferral. Treat an extra as optional until approval. If an item is claimed elsewhere while an approval is pending, reject the stale proposal. Narrow failure handling to the affected items. Never undo a completed independent result to recover a failed optional launch. Decline consumes the proposal. A subsequent offer needs a fresh ID and current item revision. Closing the run expires every open offer. Further development then requires an authorised linked run.

### 5.2 Reuse examples

Build the input manifest per runnable selector. Follow transitive imports through shared helpers, include relevant configuration and fixtures, and record which decisions the assertion actually depends on. Expand the check boundary where isolation is uncertain. Preserve failed or unavailable outcomes until refreshed. Store separate mappings for independent criteria and public tests.

| Change | Expected decision |
|---|---|
| Same behaviour, different checkout path and timestamps | Rebind a portable receipt after comparing actual inputs. |
| Reworded acceptance criterion of uncertain equivalence | Revalidate that criterion and affected interactions. |
| Shared helper damaged, restored, then one unrelated receipt lost | Run the two dependent checks and joint check on damage and again on restoration. Run only the missing check on receipt loss. Seven executions in the trial control versus 42 for full replay. |
| Owner chooses a carton | Keep the pending assertion on a pending fixture. Check the selected carton, caption and interaction on the new candidate. Preserve partner access restrictions. |
| A grouped public file imports a changed legacy module | Rerun the affected file when indivisible. Count unchanged subtests that also ran. Separate independently runnable checks where practical. |
| Only the assertion changed | Rerun that assertion. A familiar check name proves nothing. |
| Archived worktree with missing proof bytes | Recover retained evidence or mark the affected proof unavailable. |
| Same root cause with an independent PDF rendering requirement | Share the calculation fix and its tests. Verify the PDF outcome independently. |
| Optional PDF still fails on identical base | Record the uncovered behaviour. Leave the item deferred unless the owner approves further development. |
| Optional PDF passes on base but the requested change breaks it | Route the regression through the original gate. |

Use one reservation for a matched check and an explicit mapping from results to criteria. Distinguish an already running check from valid prior evidence. On crash recover the actual outcome or mark it uncertain before reassignment. Unknown coverage cannot count as avoided work.

### 5.3 Attribution

An original run with 11 of 12 verified remains partial. A subsequent shared fix may resolve its twelfth item and another run's deferred item. Show the original objective as subsequently resolved with the follow-up reference, subject to current integrated coverage. The follow-up shows one requested item, one additional verified item and the effort of one actual implementation. If the combined objective is missing an interaction check, show the remaining gap. Do not charge the same run to both histories or reinterpret owner acceptance.

## 6. Workspace interaction

Keep a short inline action such as **Needs your input · 2** beside status. Expanding it opens task details at the first pending question. Each card names the consequence of waiting, a proposed answer when appropriate and the specific affected work. Accept one response at a time. Show stored and applied states separately. A failed submission preserves the draft. A superseded version presents the new decision alongside the draft for review.

In Deferred work, group by project and offer origin and state filters. Preflight shows selected items, shared investigations, carried decisions and any exclusions. Keep unrelated discoveries in a separate verification-only section. Present the precise additional change on an approval action. The original result remains one click away from each follow-up and vice versa. No permanent activity feed above the terminal.

## 7. Compatibility and handoff

Ship additive read and command support with the matching workspace controls. Keep legacy payload fixtures intact and never offer unavailable commands on an older run. The current project API contract maps the owner check to browser request headers. Preserve this local trust boundary and do not present it as hostile-process authentication. Record refusals safely. During interrupted upgrade preserve the previous data and fail the affected operation visibly. Never discard a newer event format.

For local dogfooding, connect the real owner controls, host, board and Verify path to scripted terminal actors on synthetic projects. Exercise both partial origins through cleanup and follow-up. Capture the request, candidate, check manifest, actual dispatches, UI state and final history at each checkpoint. Reopen the design decision if an answer crosses scope, eligible work stalls after restart or a dependency is silently skipped. The [phased checklist](../todos/2026-12-28-104220-adaptive-clarifications.md) is the only progress tracker.
