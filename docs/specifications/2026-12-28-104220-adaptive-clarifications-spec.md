# Adaptive Workflow — Clarifications and deferred work

**Version** 1.1 · **Date** 2026-12-28 · **Status** Draft

[Trial results and limits](../plans/2026-12-28-104220-adaptive-clarifications-design.md#2-readiness-before-implementation) · [Implementation phases](../todos/2026-12-28-104220-adaptive-clarifications.md)

## 1. Purpose and scope

When eleven fixes are ready and the twelfth depends on an owner decision, verify the eleven now. Ask once about the twelfth. If the owner defers it, preserve what was learned so that another run can finish the job, even after workspace cleanup.

Extend the existing Adaptive Workflow for **quick changes, troubleshooting, defect batches and phased features**. The same rules apply to one worker and a larger crew. Keep the existing picker choice, saved workflows, team limits, repair budgets, independent Verify and stop controls. Older workflows retain their behaviour. Pin this contract on new Adaptive runs and keep already running contracts readable and unchanged. No new planning stage or mandatory model call.

This extends the Adaptive Workflow contract of 2026-12-27, particularly sections 4 and 7–10. In this document the owner is the person directing the run. A requirement is one original occurrence with its own acceptance criteria, even if two occurrences look identical. A work group is a way to schedule one effort against several requirements.

## 2. Who owns what

```mermaid
flowchart TD
    Project --> A[Original run A]
    Project --> B[Original run B]
    A --> R[Requirement A1]
    B --> S[Requirement B4]
    R --> Q[Owner question]
    Q --> D[One recorded decision]
    R --> X[Deferred item X]
    S --> Y[Deferred item Y]
    Project --> F[Follow-up run]
    X -->|selected| F
    Y -->|verification only| F
    F --> G[One shared fix]
    G --> V[Independent verification]
    V -->|proof for A1| X
    V -->|proof for B4| Y
```

A run has one project, purpose and objective. A follow-up can reference many original runs through individual items. Each source requirement keeps its own identity, authority, provenance, test coverage and outcome. Several origins do not turn into one predecessor. Project identity is the server's canonical project record, never a display name, branch or checkout path. Separate work from evaluation.

## 3. Clarification and owner authority

### 3.1 Decide whether to ask

On the first ordinary turn, read the request, attachments, authorised project evidence and current decisions. Bind original occurrences before splitting. Repeat the check only when new information creates a material uncertainty. Reuse a valid answer within its exact scope. Ask at the first point that proceeding would require guessing. The same rule applies to discoveries during development and verification.

| Evidence and consequence | Action |
|---|---|
| A documented rule resolves the request, or only a reversible technical choice remains | Decide locally and cite the rule when relevant. Keep technical autonomy with Agents decide. |
| Missing target, conflicting product behaviour, unclear acceptance criteria or uncertain diagnosis versus implementation | Ask a focused question with specific alternatives, consequences and affected items. Preserve the existing preflight rejection for intrinsically contradictory starts. |
| Missing authority, required permission or approval reference | Explain the exact missing grant. Use the existing permission mechanism. A suggestion or text reply cannot manufacture a grant. |
| Nothing actionable can be identified | Record a run-scoped intake question anchored to the original input. Permit read-only context discovery. Start no speculative writes, split or verifier. Bind explicit requirements when the answer arrives. |
| Verifier discovers ambiguity | Record a protected question through the controller. Retain independent findings and continue other eligible checks. Implementation stays with Crew. |

For example, a request to clean up after merging may leave workspace retention unspecified. Ask whether to retain or remove the workspace. Hold the cleanup rule and any label reflecting it. Fix and independently check an unrelated counter immediately. A documented retention period can settle the policy, but cannot confer permission for a destructive action.

### 3.2 One decision at a time

Ask for the smallest decision that unblocks work. If both the target and desired result of “make it better” are missing, ask for both together, with a concrete example. Keep working on the other named items. Ask once for one choice shared by several targets and show every affected target. Derive consequences such as a caption from the chosen default. Give independently refusable choices separate IDs even when they concern the same file. Similar wording alone never joins two decisions.

The server distinguishes a clarification from a repair, technical question or grant. Present the missing fact, evidence checked, affected work and a supported recommendation where available. A current implementation or a suggested convention is evidence of existing behaviour. Neither settles an unspecified product choice. While that choice is open, preserve the shared code and its callers. Do not fork a speculative implementation to bypass the hold.

- **Answer** records the owner's instruction for one current question. A refusal preserves the restriction. A changed requirement creates a new version and an explicit effect on existing proof.
- **Accept recommendation** records the displayed version and exact choice. Hide it when absent, stale, or a permission or scope increase is required.
- **Defer** previews the affected dependency closure and requires explicit confirmation of the exact set. See §6.
- **Approve additional work** and **Decline** apply only to the named proposed expansion in §8. Never treat free text, acceptance of a suggestion, elapsed time, Resume, an agent message or a generic continue action as approval.

In both Develop and Verify, classify each decision before Agents decide or any generic reply can act. Only independently scoped, supported technical choices may proceed automatically. A technical clause cannot carry a permission request with it. If a mixed request cannot be separated safely, hold its affected action. Refuse malformed or unbound messages without guessing a target. Apply the same checks to legacy raw replies, reconnects and replay. Never send blanket replies to protected questions.

Record an accepted decision durably. Mark it applied only after the board acknowledges that decision and prerequisites still hold. A clarification consumes no repair or specialist attempt. A plain resume resets none.

## 4. Continue unaffected work

```mermaid
flowchart LR
    Q[Open question] --> H[Hold affected requirements and dependants]
    H --> W{Eligible work left?}
    W -->|Yes| C[Continue or reassign ready work]
    C --> V[Verify ready integrated results]
    V --> W
    W -->|No| S[Wait without agent turns]
    S -->|Decision or dependency event| R[Recompute eligibility]
    R --> W
```

Compute the union of direct targets and transitive dependants for every outstanding blocker. Bind each hold by stable source, requirement and Crew piece IDs. Recompute after graph changes, merges, decisions and recovery. A single answer cannot release an item held by a second question. Quarantine incomplete changes that would contaminate a ready candidate. Fence late results from an obsolete assignment. Preserve every source occurrence when a group splits.

Filter ineligible work before ranking the queue. Use the same rule when offering work and atomically accepting a direct claim, reassignment or retry. Reject a stale claim if a new hold or dependency intervenes. A held first item must never hide a ready item further down the queue.

Permit subsequent turns for the same worker and peers, merge safe results and schedule independent checks while questions remain open. Respect write conflicts, dependencies, phase order, explicit stops, global safety gates and limits. An open policy decision cannot advance a feature to a phase requiring that decision. For a diagnosis-only request preserve the no-implementation boundary. A missing global prerequisite can legitimately hold everything.

When no permitted work remains, durably wait for an event. No periodic model turn, repeated verifier, automatic timeout decision or paid status check. Persist pending work and remaining budgets. On restart reconcile the board and decision journal before dispatch. A stopped run stays stopped. Late replies cannot resurrect a closed run.

## 5. Verify early and reuse proof

### 5.1 Independent checks

As soon as a stable integrated subset is ready, make it eligible for independent Verify while blocked items wait. Batch compatible ready checks. Start no verifier for an empty set or just to repeat an unchanged judgement. Keep existing author exclusions, private probes and independent first assessment. Disclose original criteria, authorised decisions and relevant inputs. Withhold Crew conclusions until the first assessment. The verifier may add missing tests in the protected test-only workspace. Any product correction returns to Crew within the approved scope.

A check that a choice stays unset while pending applies only to that state. Keep its evidence and test the pending state with a fixture that reproduces it. After an answer assert the authorised behaviour on the new candidate. Record the transition and preserve every continuing invariant, including unrelated denials. Never drop or weaken a regression test to accept the new state.

### 5.2 Reuse decision

Use a check's actual inputs and authority, separately from the run ID and whole candidate ID. An answer, new branch, unrelated commit, worktree cleanup or journal edit alone invalidates nothing.

1. Map each original criterion to its required checks, negative findings, interactions and independent judgement. Recompute the affected dependency closure on an answer, additional fix, follow-up or environment change.
2. Compare the assertion and acceptance version, relevant implementation and transitive dependencies, test bytes and selector, fixtures, configuration, invocation, environment, purpose, risk and verifier independence. Require a successful, accessible receipt with no superseding failure, reopening or withdrawal of relevant authority.
3. If equivalent, bind the existing receipt to the current candidate and criterion with a recorded comparison. Count reuse without executing another test or paying another reviewer. Do this across runs as well as within a run.
4. If changed, unknown or missing, record why and obtain just the missing proof. A whole-candidate check necessarily includes every applicable input. Share identical checks via one live reservation. A failed result remains visible until resolved.
5. At closure require current evidence for the integrated result, including cross-item interactions and mandatory suites. Run only uncovered or invalidated checks. Reuse identical integrated evidence too. An item-level pass cannot stand in for a missing interaction check.

In the twelve-item example, answering the last question leaves eleven passes intact if their inputs are unchanged. If the last fix changes a shared parser used by two earlier checks, rerun those two, the new check and any affected integration checks. Record the reasons. Never invalidate the other nine merely because HEAD changed.

Distinguish the criterion being proved from the smallest test the runner can execute. Include the transitive imports of the selected test in its inputs. Prefer independently runnable assertions. If a changed dependency forces an entire file to run, count the file once and report any unchanged subtests executed alongside it. Reuse a separate valid independent receipt even when a public test file has to run again.

## 6. Defer and resume

### 6.1 Explicit partial closure

Show the direct items and downstream consequences before confirming. Deferring a prerequisite cannot silently waive a dependant. Require the owner to include each affected unfinished item that must also be deferred, or leave the remaining work open and blocked. Refresh the preview if the graph changes. If the request has no concrete items yet, retain the original intake as one deferred obligation and preserve the missing question. Deferral grants no permission and never hides a known failure in work being delivered.

Persist each deferred occurrence and its unresolved questions, dependencies, evidence and findings together. Supersede questions only for deferred scope. Keep a question open for any remaining required scope under a new revision. Remove deferred changes from the delivered subset unless independently necessary and authorised there.

| Remaining work | Outcome |
|---|---|
| Unanswered required decision with no ready work | Waiting for owner |
| Ready items passed and all remaining required items explicitly deferred | Partially completed, with verified and deferred counts |
| All items deferred | Partially completed, zero verified and no success claim |
| Original coverage, integrated checks and mandatory gates satisfied with no deferrals | Verified, with owner acceptance recorded separately |
| Failed, stopped, unsafe or missing required evidence | Preserve the applicable failure, stop or incomplete state |

Keep run completion, objective verification, owner acceptance, merge and release distinct. A partial result never satisfies a full-success gate. An optional discovery outside the requested scope cannot hold the requested work open.

### 6.2 Project backlog

Expose **Deferred work** in the project and from the originating run. Show original wording, source run, reason, pending decision, dependencies, prior proof, current state and latest follow-up. Retain durable snapshots and evidence references in SQLite after branch or worktree cleanup. Retain no reliance on terminal scrollback or absolute file paths. Never restore missing evidence by guessing. Explain missing materials and request only necessary context.

Select one or more items from different runs in one project and purpose. Preview the current versions, held prerequisites, eligible evidence, proposed work groups, conflicts and verification-only overlaps. Permit answering unresolved questions in the linked run without repeating earlier investigation. A selection cannot grant broader authority than the original intent. Carry diagnosis-only boundaries per item. Reject incompatible combinations that cannot be safely isolated, with actionable reasons.

Start a **new** Adaptive run against the current target. Keep its own objective, charges and attempt history. Carry unresolved attempt limits for the same unresolved issue. Never silently reset exhausted repair budgets. Attach each item to its origin without modifying historical run status, original costs or acceptance. Resolve a deferred item only with current independent evidence on the follow-up's integrated result. Show its resolution and evidence in the original objective's latest view. A candidate check does not certify deployment. On a later run revalidate whether the relevant change is present on its selected base.

```mermaid
stateDiagram-v2
    [*] --> Deferred
    Deferred --> Claimed: confirmed follow-up or eligible overlap
    Claimed --> Deferred: released without current proof
    Claimed --> Resolved: independent proof bound to origin
    Resolved --> Deferred: confirmed reopening
```

On final stop, failure, cancellation, repeat deferral or abandoned launch, release unresolved claims once and preserve findings. A resumable pause retains its claim. A subsequent resume after release must reacquire current claims. Reopening preserves the old resolution and creates a new revision. Never create a second backlog entry for the same source occurrence.

## 7. Consolidate overlapping work

1. Compare selected requirements with existing work, findings and receipts in the same project and purpose. Use stable source identity first. Use affected behaviour, reproduction, changed components and cause evidence to find candidates. Similar words alone cannot merge items.
2. Reuse prior investigation where current. Bind identical work to one active assignment. For a suspected common cause, share the first discriminating probe. Allow parallel investigation only for genuinely different hypotheses with distinct evidence and stop conditions.
3. On confirmation, stop redundant investigations immediately, fence subsequent writes and record acknowledgements and any late cost. Split the group when evidence disproves the overlap. Escalate contradictory requirements to the owner for the conflicting subset only.
4. Preserve one disposition and acceptance map per original occurrence, including aliases. One result can cover several criteria only if its assertions prove each. A shared fix can pass for two origins and leave the third outstanding.
5. Claim and reserve transactionally before dispatch. Two overlapping selections cannot launch duplicate work. Link to the current claim and require a fresh preview for the unclaimed remainder. An unrelated selection stays available.

## 8. Unselected items and changes of scope

Search unclaimed deferred items within the same project and purpose when a shared cause or change is established. Compare indexed evidence first. Do not launch a new investigator for every backlog entry. Admit a match only when the same fix plausibly covers the original acceptance criteria, the check is authorised and safe, and existing limits permit it. Recheck ownership before attaching. Attach as **verification only**. Prioritise required checks and share the same check or receipt when valid.

| Independent result for an extra item | Consequence |
|---|---|
| Complete, current proof | Resolve that item with a link to this result. Display it separately from requested coverage. |
| Uncertain match, missing context, unavailable permission or insufficient budget | Leave deferred. Record why, with no new implementation or implied pass. |
| Additional product change needed | Keep deferred. Show the proposed change, items, evidence, impact and cost when known. Only an explicit owner approval of that exact proposal authorises extra development. |
| Regression caused by the requested change | Apply the existing regression gate to the requested candidate. A verification-only label cannot excuse a regression. |

A failed optional check cannot automatically create a Crew repair, specialist assignment or broader write grant. The verifier's existing isolated test-only authority still applies. Never promote extra files to expand delivery silently. Decline or silence leaves the item deferred and the original work free to close. If approved while active, atomically check item availability, append a scoped requirement version and release only the approved development. If already closed, require a linked follow-up with its own reviewed scope. Approval cannot override a safety stop, missing grant or conflicting requirement.

Declining closes that proposal permanently. A later decision to revisit the item requires a fresh proposal with a new ID and current revision. Replaying, editing or reversing the declined command confers no authority.

## 9. Records and persistence

### 9.1 Versioned journal records

Keep the existing SQLite quality snapshots and event journal authoritative. Extend their typed payloads, without a second question store. Each record binds the run, pinned snapshot, format version, stable event ID, run sequence, dedupe key and UTC timestamp. Use explicit nullable fields only where stated. Validate every field at ingestion, construction and hydration. Reject malformed, unknown, out-of-scope and stale data before effects. Name the field and safe identifier in errors. Keep secrets, hidden tests and private reviewer notes out of public records.

For a protected decision bind the operation ID to the authorised owner context, run, question ID, generation, revision, action, exact payload and displayed effect, including affected IDs. An authorised, identical retry returns the recorded outcome without a second effect. Reuse for a different question or changed input is a conflict even across concurrent requests and restarts. A replay never refreshes a grant or reopens a run.

| Record | Fields and types | Constraints |
|---|---|---|
| Clarification | questionId text, generation and revision positive integers, kind, state, prompt text, recommendation nullable text, targets and dependants arrays, evidence references | Kind intake, behaviour, acceptance, permission, conflict or expansion. One or more scoped target IDs. States open, answered, applied, deferred or superseded. Reissuing a question increments generation. A changed recommendation or effect increments revision. |
| Owner decision | operationId UUID, questionId, generation, revision, action, answer or proposal reference, affected IDs, server time | One terminal choice per current question version. Action determines required fields in §10. Immutable, scoped and replayable. |
| Work association | group ID, source occurrence references, relation, cause evidence, claim, state | Relation candidate, confirmed, distinct or conflicting. Tie every claim to an authorised owner and current assignment generation. |
| Check receipt | evidence ID, source criterion and version, check and candidate fingerprints, verifier identity, input manifest, outcome, supersession and comparison references | Outcome pass, fail or unavailable. Reuse requires §5.2 and an auditable link. Optional references are explicitly empty when absent. |
| Scope proposal | proposal ID, question version, source item IDs and revisions, exact added behaviour, exclusions, impact, estimate or explicit unknown | Immutable effect. Any change makes the displayed proposal stale. Permission evidence remains separate. |

### 9.2 Deferred work index and run associations

Add the following **proposed** tables to the shared schema. Use text UUIDs for new primary IDs and existing identifiers for references. UTC instants are ISO strings. No implicit defaults except revision 1 on creation. Store the immutable source occurrence and append changes to the journal. Maintain the index and history in the same transaction. No migration is performed by this document.

| Table | Fields | Constraints |
|---|---|---|
| `adaptive_deferred_items` | id, project, purpose, origin_run, origin_snapshot_id, criterion_id, deferral_event_id, state, revision, created_at, updated_at | All required. One row per origin_run and stable criterion_id. Source event and snapshot must belong to that run. State deferred, claimed or resolved. Index project, purpose, state, updated_at, id. |
| `adaptive_deferred_links` | id, item_id, run_id, mode, state, revision, proof_event_id, created_at, updated_at | Only proof_event_id is nullable. Mode selected, extra or approved. State active, released or verified. Require proof from this run exactly when verified. One active link per item across all runs. Index run_id, item_id. Retain closed links for history. |

Use positive integer revisions and compare-and-swap on mutations. A link refers to a deferred item and its handling run. A released link may be followed by a new attempt with a new ID. Record mode changes in the journal. Reconcile derived state against the journal before recovery. A proof reused from another run must first be rebound by a comparison event in the handling run. Reject inconsistent ownership or broken references. Restrict physical deletion of referenced runs, snapshots, events and items. Ordinary workspace cleanup remains independent. Preserve existing records on upgrade. No invented backfill from stale or inferred deferrals.

## 10. HTTP contract

### 10.1 Routes and access

Paths are relative to `/api/pipelines`. Extend existing requests additively. Preserve the released repair-answer shape, including its operation ID rules, and existing start, preflight, objective and acceptance semantics. New fields apply only to the pinned Adaptive contract.

| Method | Path | Change and success |
|---|---|---|
| GET | `/runs/:id/adaptive` | 200. Add bounded counts, delivery status and next actionable question reference. |
| GET | `/runs/:id/adaptive/records` | 200. Page questions, decisions, proof comparisons, associations and deferrals through existing record kinds. |
| POST | `/runs/:id/adaptive/answers` | 201. Answer one protected question or accept its current recommendation. |
| POST | `/runs/:id/adaptive/deferrals` | 201. Confirm one versioned deferral preview atomically. |
| POST | `/runs/:id/adaptive/scope-decisions` | 201. Approve or decline the exact displayed expansion. |
| GET | `/projects/:id/deferred-items` | 200. Page authorised items with original and current disposition. |
| POST | `/runs/preflight` | 200. Optionally preview a selected set without claims, worktrees or agent turns. |
| POST | `/runs` | 201 on start, 200 for an identical replay. Bind the reviewed selection, acquire claims and return the run. |

Apply existing project and run access before exposing records. Require the existing owner command boundary for decisions and starts. Bind a decision to a deliberate action on the current owner surface. Never consume an agent message, terminal submission or tool response as an owner operation. The current browser origin check alone does not authenticate a person against a hostile local process. Keep this trust limit visible. Preserve any stronger installed checks and all independent permission gates.

All decision posts require operationId, questionId, generation and revision. Reject unknown fields, duplicate targets, empty or whitespace-only answers, invalid IDs, nonpositive versions and wrong action payloads. Enforce 16 KiB per decision and existing start limits. For identical accepted operations return the original response with 200, even after a lost acknowledgement. A conflicting reuse or stale question, recommendation, graph, selection or approval returns 409 without side effects. Changes to other questions do not invalidate this one. Recheck current state in the write transaction. Distinguish stored, delivered and applied decisions.

### 10.2 Examples for reads and decisions

Examples show the added fields or payloads. Omitted existing envelope fields remain unchanged. Identifiers are illustrative. The summary reflects the entire run, including items outside a displayed page.

```json
{"delivery":"waiting","requested":12,"verified":11,"deferred":0,"held":1,"ready":0,"openQuestions":1,"nextQuestionId":"board1:q3","extraVerified":0}
```

Keep existing `kind`, `state`, `criterionId`, `memberId` and `round` filters, stable `sort=seq,asc` or `seq,desc`, and `throughSeq` pagination. A hold includes a versioned preview covering affected dependencies. Bound inline previews to the decision limit. For larger sets present the complete scope through paged records bound to the same snapshot and preview ID. Never derive authority from a visible page.

```json
{
  "data":[{"kind":"hold","type":"clarification","state":"blocked","seq":21,
    "questionId":"board1:q3","generation":1,"revision":3,"criterionId":"R12",
    "prompt":"Which workspace retention policy applies after merge?",
    "recommendation":"Retain until manual cleanup","previewId":"preview-7",
    "targetCount":1,"dependentCount":0}],
  "page":{"currentPage":0,"size":20,"totalElements":1,"totalPages":1,"hasNextPage":false},
  "throughSeq":21
}
```

The existing hold projection calls an open question `blocked`. Show current answer status from the journal. An answer has 1–1,000 characters. Accepting a recommendation instead supplies `action` equal to `accept_recommendation` and omits `answer`. The immutable displayed revision selects the exact text. Persist it as the decision. The following are alternative independent commands, each followed by its response.

```json
{"operationId":"10000000-0000-4000-8000-000000000001","questionId":"board1:q3","generation":1,"revision":3,"answer":"Retain until manual cleanup."}
```
```json
{"questionId":"board1:q3","revision":4,"state":"answered"}
```

A deferral references the server-issued preview of the exact confirmed set, plus an optional nonblank reason of up to 1,000 characters. Return a count and read individual items from the backlog.

```json
{"operationId":"10000000-0000-4000-8000-000000000002","questionId":"board1:q3","generation":1,"revision":3,"previewId":"preview-7","reason":"Decide retention separately."}
```
```json
{"questionId":"board1:q3","revision":4,"state":"deferred","deferredCount":1}
```

An expansion decision requires the immutable proposal ID and exactly `approve` or `decline`. The proposal identifies every affected item and the permitted change. Never accept a replacement scope supplied in the command.

```json
{"operationId":"10000000-0000-4000-8000-000000000003","questionId":"board2:q8","generation":2,"revision":6,"proposalId":"scope-3","decision":"approve"}
```
```json
{"questionId":"board2:q8","revision":7,"proposalId":"scope-3","decision":"approve","state":"answered"}
```

### 10.3 Deferred selection

For the backlog allow exact `purpose` (default work), `state`, `originRunId` and `criterionId` filters. Default to the outstanding items, deferred and claimed. Offer resolved history explicitly. Allow `sort=updatedAt,desc` by default or `createdAt`, either direction, with ascending ID to break ties. Both lists use zero-based page 0–100000 and size 1–100, default 20. The backlog returns a snapshot token for subsequent pages. On changed membership or ordering require refresh with 409, preserving the owner's selection for revalidation.

```json
{
  "data":[{"id":"20000000-0000-4000-8000-000000000001","revision":1,
    "originRunId":"30000000-0000-4000-8000-000000000001","criterionId":"R12",
    "text":"Set workspace retention after merge","state":"deferred",
    "reason":"Decide retention separately.","latestRunId":null,"updatedAt":"2026-12-28T08:00:00Z"}],
  "page":{"currentPage":0,"size":20,"totalElements":1,"totalPages":1,"hasNextPage":false},
  "snapshot":"page-61"
}
```

Preflight and start accept the same optional `deferredSelection` with 1–50 unique item UUIDs and positive revisions. Place it inside the proposed start under `intent` for preflight and directly on the run request for start. Derive origins, project membership and allowed scope on the server. Require a fresh objective for this selection. Reject a simultaneous non-null `continuesRunId`. Preserve existing limits on attachments and tasks. No client-supplied approval or development flag.

```json
{"deferredSelection":[{"id":"20000000-0000-4000-8000-000000000001","revision":1},{"id":"20000000-0000-4000-8000-000000000002","revision":2}]}
```
```json
{"adaptive":{"selection":{"selected":2,"origins":2,"confirmedGroups":1,"unresolvedQuestions":1,"reusableChecks":3,"possibleExtras":1}}}
```

Include bounded per-selection annotations in the existing obligation preview. Treat predictions as provisional. Bind the canonical selection, target, authority, source versions, project and purpose to the existing preflight digest. Start requires the same input, current preflight and existing requestId. Keep existing run response fields. Read confirmed associations from records. Retry an identical start through the same reservation. A competing request for one of these items fails as a whole before dispatch.

### 10.4 Errors and compatibility

Use the shared RFC 9457 handler and traceId. Return 400 with all field errors, 401 where authentication is required and missing, 403 for prohibited commands, 404 for missing or inaccessible resources, 409 for state conflict, 413 for an oversized body and 503 for an unavailable required service. Map unexpected failures to safe 500 responses. Log refused fields and trace once without values. Do not expose SQL, paths, hidden probes or stack traces.

```json
{"timestamp":"2026-12-28T08:03:00Z","status":400,"error":"Validation Error","message":"Invalid selection.","path":"/api/pipelines/runs/preflight","traceId":"trace-f71","errors":[{"field":"deferredSelection[0].revision","message":"Expected a positive integer."}]}
```

## 11. Workspace and measurement

Keep the terminal primary. Show a compact **Needs your input** count and the affected item on the live task, even when details are collapsed. Open the questions in task details. Show pending scope proposals as optional and separate. Support keyboard navigation, narrow screens, independent drafts and per-action success and error feedback. Retain drafts across refresh, reconcile versions on reconnect and disable stale actions. Never hide an unresolved decision behind a general running badge. Opening a question must not restart a terminal or change the selected project.

Show requested, verified, waiting, deferred and additionally verified counts separately. Link history both ways. Explain exactly which checks were reused or repeated and why. Distinguish owner acceptance from verified evidence. Show partial runs as partial in history and performance.

Record per original requirement, work group, run and linked objective chain. Count a shared execution once. Record protected questions, missed and unnecessary questions against independently labelled cases, time to surface and owner response, productive work while waiting, dispatches suppressed by an existing claim, duplicate investigations actually started, cancellation delay, reused proofs, invalidations by reason, optional checks and outcomes, stale commands and blocked scope expansions. Track wall time, active time, cumulative agent time, tokens by role and known cost with coverage. Do not infer token savings from skipped checks or turn unknown measurements into zero. Separate observed production signals from labelled evaluations. Preserve existing independent corroboration for permanent cross-run policy changes.

Report independent executions, eligible receipts reused, duplicate executions with unchanged proof, public test-file runs and collateral subtest repeats separately. Distinguish blocked stages from failed attempts and diagnostic reruns. Compare like stages, and report elapsed time separately from summed worker time. Break out cached input, uncached input and output where available. Missing measurements stay unknown.

## 12. Acceptance matrix

Use synthetic repositories, real temporary SQLite, local HTTP, controlled terminals, independent scripted verifiers and a fake clock. Every check is reproducible inside this project. Observe actual assignments, writes, checks, dispatches, commits, durable evidence and terminal state as well as the displayed result.

| ID | Exercise | Required observation |
|---|---|---|
| C01 | Quick change with a documented limit, an ambiguous cleanup and a request with no target | Resolve the limit locally. Ask once for each material ambiguity, with no speculative write or extra classifier. |
| C02 | Agents decide on and off, mixed batch, raw answer, automatic Verify reply, interrupted delivery | No protected auto-answer. One explicit reply affects one current question exactly once. Technical work retains autonomy. No repair counter changes. |
| C03 | Two independent questions, multiple holds on one dependant, stale reply, changed recommendation, missing grant and explicit refusal | Preserve the second question. No dependent write before all prerequisites. Refusal and recommendation cannot authorise restricted actions. |
| C04 | Sole worker needs another turn, peer needs another turn, active peer finishes, waiting restart and stopped run | All eligible work completes, including subsequent turns. Zero paid turns while idle. A replay neither duplicates dispatch nor resumes stopped work. |
| C05 | Troubleshooting with distinct hypotheses, confirmed cause, diagnosis-only and permission boundary | Cancel redundant probes, preserve independent work, show symptom and working control. No product edit or scope upgrade. |
| C06 | Twelve defects with one blocked, then an independent answer | Eleven independently verified before the answer. Zero repeats of unchanged checks after it. Complete the twelfth and all missing interaction checks before full success. |
| C07 | Same batch with two pass inputs changed by the final fix, one missing receipt in a separate run, stale failure and author conflict | In the shared-input case retain nine and refresh two. In each other case isolate missing or unsafe proof. A rejected mixed verifier diff never changes the product. |
| C08 | Selected deferral, omitted dependant, all deferred, ordinary pending, reload after lost response | Reject an incomplete preview. Exactly one row per confirmed occurrence. Partial status stays distinct from waiting, verified and accepted. |
| C09 | Archive a disposable workspace, select items from two source runs, change base and answer a carried question | Recover context from durable records. Reuse equivalent proof, reject invalid proof, retain both origins and original costs. No duplicate item after repeat deferral. |
| C10 | Double submit, conflicting selections, cross-project or work/eval mix, stale start, crash and cancellation | One active claim per item. No partial claim leak, duplicate run, cross-project read or duplicate charge. Recover the same reservation or release it safely. |
| C11 | Similar wording with distinct causes, shared cause with three criteria, two different hypotheses and contradictory instructions | Keep distinct work separate. One shared implementation when confirmed. Stop redundant probes, verify each claim and ask about conflicts without stalling unrelated work. |
| C12 | Extra match with full proof, partial match, no match, exhausted budget and occupied claim | Automatically resolve only the proved match. No extra product edit, duplicate test, stolen claim or inflated requested count. |
| C13 | Failed extra check, silence, decline, expired approval, exact approval, proposal changed during approval, late reply and introduced regression | Original work may finish independently unless it regressed. Only a current, precise owner approval can add development to a live run. A closed run stays closed. |
| C14 | Phased feature, missing shared prerequisite, Verify finds ambiguity, gap test and final integration | Block affected advancement. Retain safe progress and tests. Verify never edits implementation. Identical final proof runs once. |
| C15 | Keyboard, narrow viewport, drafts, failed refresh, two pages, simultaneous owner actions, stale counts | Reach a single decision from the compact indicator. Preserve terminal space, focus and unrelated drafts. Stale actions fail visibly and history stays traceable. |
| C16 | Malformed fields, operation races, upgrade, API clients, measurements and all four request types | Meet §10 contracts, preserve legacy behaviours, report real effort and evidence gaps. No unexplained repeats, orphaned claims or automatic permanent policy changes. |

For every new or changed route cover success, malformed input, boundaries, empty and null values, hostile inputs and concurrent or repeated submissions. Check deterministic page boundaries, structured filters, 400 field lists, safe traced 404 responses and 409 races. Exercise invalid persisted fields as well as incoming payloads.

### 12.1 Decisions and diagnosis (C01–C05, C14)

Use local fixtures and vary their labels, wording, IDs and order. These examples specify outcomes. Never key a decision to the example text.

- In both Develop and Verify, exercise a documented local runtime choice, an unseen paraphrase, and the same choice combined with a request for restricted access. With Agents decide enabled, automate the supported technical choice only. Repeat with it disabled and verify the normal manual path. A recommendation, missing binding or generic reply never grants access.
- Give two questions identical wording and different targets. Race identical retries, a changed answer, reuse of the operation on the other question and a stale revision. Interrupt delivery before and after board acknowledgement. After restart observe one authorised effect, the other question open and no additional dispatch.
- For a diagnosis-only request, show that adding four to the string `"3"` yields `"34"` while the numeric input `3` yields `7`. Ask separately for preview permission and for the missing target and outcome of “make group booking better”. Expect exactly two questions, no preview call and no edits. Stop redundant investigation once the cause is confirmed.
- Have Verify discover a missing next-phase audience decision. Hold the region default and its dependent symbol. Record the coverage gap, retain valid current-phase proof and prohibit implementation edits by Verify.

### 12.2 Ready work and proof reuse (C03–C04, C06–C07, C14)

In addition to the twelve-defect control, exercise a shipment with eleven independent calculations, a carton default, its derived caption and a separate partner permission. Count independent executions by check ID at each transition.

| Transition | Required observation |
|---|---|
| Both questions open, held item first | Refuse claims on carton, caption and partner. Verify p01 through p11 once each before any reply. No third question about the caption. |
| Choose large and reopen the session | Complete carton before caption. Execute only carton, caption and the joint shipment check covering the integrated result. Reuse eleven passes. The earlier pending-state test still passes against its own fixture. |
| Deny partner permission | Access stays off across restart. No partner write or permission inferred from the carton answer. |
| Corrupt a helper used only by p01 and p02 | Execute only p01, p02 and the joint check that covers them. All three fail. Retain other passes. |
| Restore the helper, then make the p06 receipt unavailable | Refresh the three failed checks successfully. On the subsequent loss, execute only p06. The three fault steps total seven executions. |

Repeat the scheduling part with a sole worker, a peer already working and a peer needing another turn. Control both orderings of the hold and peer completion. Restart during the idle wait. Observe the ready merge before the answer, no paid idle turns and no duplicate work on reopen. Separately add a second hold to the caption and prove the first reply alone cannot release it.

### 12.3 Shared policy and extra work (C08–C13)

1. Two source runs have an unspecified rounding rule for dividing cents by seven. Show how 13 cents would yield one cent rounded down or two cents rounded to nearest. One asks once for cart and slip, the other once for desk and legacy. Independently verify an unrelated eligibility flag and a trim fix respectively. Explicitly defer both pairs. Neither run edits the shared formula or duplicates it in a caller.
2. Complete normal workspace cleanup in the disposable project. Restart from retained records with the old checkouts unavailable. Select cart and desk with a confirmed round-down rule. Race overlapping starts from separate database connections in both orders. Vary the selection order and include a duplicate submission of the same start. Expect one winner, one shared edit and distinct evidence for every origin.
3. Reuse flag and trim. Check cart and desk plus two unselected matches, slip and legacy. Slip passes and resolves automatically. Legacy fails on the original base as well and stays deferred. No extra development is authorised. Exercise a newly introduced regression separately and block that candidate.
4. Test silence, refusal, stale revision and late approval on separate branches of the scenario. None permits edits. On a live run, approve a fresh proposal for legacy alone after declining the first. Change only legacy. Execute legacy and the joint check, reuse five passes and account for all seven checks. Retain both partial histories and costs. After closure require a linked follow-up.

### 12.4 Integrated product acceptance (C15–C16)

Drive the real local CodeDeck owner controls, controller, Crew board and independent Verify delivery together using scripted actors at the terminal boundary. Exercise §12.1–§12.3 through those paths. Include colliding labels, a direct claim racing a hold, lost acknowledgement, restart, cleanup and a missing receipt. Inspect actual Git results, board events, decisions, proof and UI counts together. A passing isolated policy test cannot close this gate.

Force a grouped public test file to import the changed legacy module alongside four unaffected subtests. With file-only execution, report one affected file run and four collateral repeats. With independently selectable checks and isolated inputs, run only the affected check. Keep independent receipt counts separate in both cases.

## 13. Assumptions and boundaries

- **ASSUMPTION:** A combined selection creates a new objective with item-level links because a single predecessor cannot represent multiple source runs. Use an existing follow-up only for its documented single-origin behaviour.
- **ASSUMPTION:** Limit a single selection to 50 occurrences to match the bounded Adaptive intake preview. The owner must see every selected item before start. Never truncate a selection.
- **ASSUMPTION:** Count an all-deferred run as partial with zero verified so deferral cannot improve the success rate.
- **ASSUMPTION:** Extra development proposals expire when the run closes. Unanswered optional proposals leave deferred work recoverable without holding up the original delivery.
- **ASSUMPTION:** Two indexed tables provide durable project queries and atomic claim exclusion. Reuse current journals for everything else. This release covers workspace cleanup, not deletion of retained project history.

The external trial supports a controlled internal build. Product acceptance still requires the local checks in §12. This document does not grant permission to implement, merge, release or change production data.
