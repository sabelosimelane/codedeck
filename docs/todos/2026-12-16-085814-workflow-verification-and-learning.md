# Workflow verification and learning from missed defects

**Spec**: `docs/specifications/2026-12-16-085814-workflow-verification-and-learning-spec.md`
**Plan**: `docs/plans/2026-12-16-085814-workflow-verification-and-learning-design.md`
**Schema**: `docs/schemas/schema.dbml`
**Status**: Complete
**Last completed**: Phase 10: Verify the whole local journey
**Created**: 2026-12-16

Work only in CodeDeck. Each phase starts with failing pure unit tests and an integration assertion against disposable local infrastructure. Test every field at each boundary before implementing its guard. Use invented data, temporary Git repositories, SQLite, controlled clocks and deterministic agents. Use Vitest with `--maxWorkers=1`. Target changed areas first. Keep existing runs and owner configuration intact. No live services or paid evaluations.

## Phase 1: Decide critical dependencies before launch

> **Inputs:** Launch intent, selected revisions, linked documents and a draft decision.
> **Outputs:** Owner preview and first immutable snapshot.
> **Closed when:** A01 passes through the actual start service and dialog.

- [x] Write failing unit tests for safe discovery, evidence quality, criticality, decision coverage, digest stability and invalid inputs (Spec §3, §8).
- [x] Prove unanswered critical dependencies cannot create a run or dispatch even under autonomy. Cover every entry point, inaccessible files, page two, cancellation, concurrent replay and stale input with SQLite, Git and HTTP (Spec §3, §9 A01).
- [x] Implement preview, scoped owner choices, revalidation, snapshot migration and atomic start. Add keyboard and narrow-screen browser coverage for hold, rescan, replacement, deferral and scope change (Spec §3, §7, §8).

## Phase 2: Carry actual requirements and proof across runs

> **Inputs:** Launch snapshot, generated plans, prior task history and repository manifests.
> **Outputs:** Versioned requirements and an inspectable evidence timeline.
> **Closed when:** A02 passes after a stop, restart, rebase and team change.

- [x] Test requirement identity, source resolution, omission detection, explicit missing coverage, evidence applicability and actor validation in isolation (Spec §4, §8).
- [x] Use two local repositories and SQLite to prove inherited changes survive a run split while edited inputs invalidate affected checks. Test malformed stored events and duplicate writes (Spec §9 A02).
- [x] Capture generated plans and enforce new dependency decisions before dependent work. Persist ordered events, add paged evidence views and show coverage in Task view (Spec §3.3, §4, §7, §8).

## Phase 3: Make the last Review independent

> **Inputs:** Candidate manifest and outstanding work.
> **Outputs:** Initial judgement, reconciled findings and review scope.
> **Closed when:** A03 passes through composed prompts and actual loop transitions.

- [x] Test pure scope selection for remaining phases, last-phase ticks, absent optional plan, invalid required plan, combined roles and late reopening (Spec §5.1).
- [x] Exercise session reset, withheld handoffs, earlier conclusions in session notes, recorded first judgement, reconciliation and repair evidence with a controlled terminal and SQLite (Spec §5.2, §9 A03).
- [x] Update guidance and role dispatch for the new capability. Show review scope, invalidation and findings without adding a workflow step or loop round (Spec §2, §5, §7).

## Phase 4: Test adverse paths and contracts

> **Inputs:** Changed boundaries and acceptance checks.
> **Outputs:** Specific, falsifiable verification linked to the candidate.
> **Closed when:** A04–A07 pass in defective and corrected forms.

- [x] Write red unit tests for applicable risks, provenance, mock disagreement, unsupported decisions, retry state and disabled limits (Spec §5.3, §9 A04–A07).
- [x] Build local integration fixtures for a strict consumer and permissive fake, changed support, both retry paths and the three catalogue sizes. Assert CodeDeck retains the distinct failures and clean controls (Spec §9 A04–A07).
- [x] Implement test guidance, structured proof parsing, test-only repairs, skip and baseline evidence. Surface full contract versus local proof in the task (Spec §4, §5.3, §7).

## Phase 5: Enforce the same result at every exit

> **Inputs:** Review and verification records, current repository inputs and workflow definition.
> **Outputs:** One completion decision and versioned built-in updates.
> **Closed when:** A08 and A09 pass for every workflow family.

- [x] Test the pure transition table for negative evidence, high findings, missing proof, owner dispositions, changed inputs and identical evidence reuse (Spec §5.4).
- [x] Prove direct Test close, Commit, Verify, combined role, limit acceptance, restart and UX edits reach the same decision. Assert scoped repair routes, budgets and no extra clean pass (Spec §5, §9 A08).
- [x] Wire closure, owner-visible reasons and deferrals. Version affected templates, capability mappings and canonical fixtures. Test all eight sequences, update conflicts, edited copies, custom names, released clients and old runs (Spec §2, §7, §9 A09).

## Phase 6: Make team assessments meaningful

> **Inputs:** Complete requirement and evidence history.
> **Outputs:** Traceable coverage, criteria and delivery verdicts.
> **Closed when:** A11 includes a verified success and honest unknowns.

- [x] Write unit cases for extraction, evidence conflict, unsupported citations, missing chunks, corrections, mixed attribution and score denominators (Spec §6.1).
- [x] Reproduce the filename and generic coverage failures with a long synthetic SQLite history and a controlled reviewer. Test missing legacy evidence, restarts and policy-version replay (Spec §9 A11).
- [x] Implement bounded evidence packets and scoring. Present assessed and revised verdicts, reasons and exclusions in Teams with API and browser checks (Spec §6.1, §7, §8).

## Phase 7: Make workflow learning survive revision changes

> **Inputs:** Signals, historical prompts, evidence and available review budget.
> **Outputs:** Visible review scheduling and evidence-backed proposals.
> **Closed when:** A10 passes for both immediate and batched review.

- [x] Unit-test urgency, revision matching, productive repairs, duplicate proposals and budget eligibility (Spec §6.2).
- [x] Reproduce a stopped older run and single newer completion with a decisive note tail. Exercise stale results, exhausted budget, controlled failures and retry deduplication using SQLite and a fake clock (Spec §9 A10).
- [x] Connect both assessment paths, preserve current-target checks and expose job reasons, supporting evidence and counterevidence in Workflows (Spec §6.2, §7, §8).

## Phase 8: Learn from later reviews and fixes

> **Inputs:** Later finding, matching candidates and owner confirmation.
> **Outputs:** Reversible attribution and a revised assessment.
> **Closed when:** A12 passes without double counting.

- [x] Test matching, uncertainty, duplicate identity, timing, corrected scope and retraction as pure rules (Spec §6.3).
- [x] Use SQLite, HTTP and browser tests for two later sources, one confirmed origin, wrong revision, later regression, conflicting decisions and retraction (Spec §9 A12).
- [x] Implement link history, authorisation, owner controls, review triggers, as-of scores and deduplicated severity metrics (Spec §6.3, §7, §8).

## Phase 9: Benchmark both background reviewers

> **Inputs:** Independent synthetic examples and versioned policies.
> **Outputs:** Reproducible case comparisons and qualified recommendations.
> **Closed when:** A13 detects a weak reviewer and protects clean controls.

- [x] Test expected labels, overlap rejection, stale scores, coverage, unknown denominators and promotion criteria (Spec §6.4).
- [x] Run frozen pairs and unseen controls through the local evaluation lifecycle with deterministic responses. Include an always-unknown reviewer, a false pass and an inconclusive tie (Spec §9 A13).
- [x] Implement separate workflow and delivery results, inspectable comparisons, call accounting and explicit owner adoption. Keep eval data out of normal metrics (Spec §6.4, §7, §8).

## Phase 10: Verify the whole local journey

> **Inputs:** All implemented capabilities, local clients and disposable data.
> **Outputs:** Release evidence and operator guidance.
> **Closed when:** A01–A14 and scoped regression checks pass locally.

- [x] Add a pure replay test for the full decision timeline and a browser-to-SQLite journey from preview through later correction. Include failed transactions, restart, concurrent edits and unauthorised actions (Spec §9 A14).
- [x] Exercise every changed route for success, invalid bodies, boundaries, missing values, unsafe input, concurrency, pagination, traces, dependency failure and recovery where applicable. Replay released requests and validate phone compatibility (Spec §8, §10).
- [x] Run server and client Vitest suites sequentially with `--maxWorkers=1`, client build and affected workflow, task, team and Improvements browser tests at desktop and narrow widths. Record commands, failures, fixes and remaining external limitations (Spec §9).
- [x] Update README, steering, API standards mapping and testing guidance. Document activation, preserved historical limits, recovery and rollback. Reconcile all acceptance IDs against the final tree (Spec §9, §10).

## Session notes

### Session — 2026-12-16 (Phase 1)
**Completed**: Phase 1: Decide critical dependencies before launch
**Key files**: server/routes/pipelines.js, server/pipelines/{dependency-discovery,launch-review,request-store,run-store}.js, client/src/components/pipelines/{DependencyPreview,RunWorkflowDialog}.jsx, client/src/utils/pipelinesApi.js, client/e2e/dependency-preview.mjs
**Decisions**: The owner decides before launch. Autonomy cannot clear a pending check. A replacement still requires a passing result. A deferral retains risk.
**Architecture**: Read-only paginated preview, revalidation through shared start, immutable ordinal 1 snapshot in the run transaction. Existing request replay precedes new scans.
**Verification**: Server Vitest with --maxWorkers=1 passed 611 checks across pipelines-api, pipeline-request-store, pipeline-run-store, launch-review and dependency-discovery. Client Vitest with --maxWorkers=1 passed 166 across RunWorkflowDialog, RoleCompatibility, pipelinesApi and usePipelineRuns. Chrome at 390px passed the isolated keyboard fixture using cached Playwright. No live host or full application journey tested.
**Bug fixes**: Rechecked static todo paths, changed assignments, dirty trees and destination documents. An ignored contract left behind on Main must stop dispatch before clearing Main.
**Next**: Phase 2: Carry actual requirements and proof across runs. Load and validate ordinal 1, link generated plans and inherited requirements, and invalidate stale proof.

### Deviations
- **Phase 1 / discovery syntax**
  - **Planned** — §3 leaves dependency declaration syntax open.
  - **Found** — workflow inputs can be free text or a path (pipeline-definitions.mjs).
  - **Did** — recognise explicit dependency declarations, linked documents and owner additions. Do not infer complete coverage from free text.
  - **Follow-up** — reconcile new evidence during planning in Phase 2.

- **Phase 1 / source identity (logged at handoff)**
  - **Planned** — Bind decisions to the owner, task and selected sources.
  - **Found** — The local launch surface adopts worktrees into tasks after preview and has no separate owner identifier in its request.
  - **Did** — Use the existing owner session boundary and selected checkout paths. Hash reviewed files, Git revision and change metadata. Arbitrary dirty files use size and modification time. The source scan caps changed paths at 5,000.
  - **Follow-up** — Bind persisted actor and task IDs in Phase 2. Same-size edits preserving timestamps outside reviewed documents can evade metadata checks.
- **Phase 1 / verification environment (logged at handoff)**
  - **Planned** — Exercise keyboard and narrow layouts.
  - **Found** — Playwright is absent from the worktree dependencies.
  - **Did** — Resolved Playwright from the local npm cache for an isolated Chrome run with simulated API responses.
  - **Follow-up** — Exercise real browser-to-SQLite wiring in Phase 10.

### Session — 2026-12-16 (Phase 2)
**Completed**: Phase 2: Carry actual requirements and proof across runs
**Key files**: server/pipelines/{safe-doc-reader,quality-requirements,candidate-manifest,quality-store,quality-service,run-store,launch-review,run-engine}.js, server/routes/pipelines.js, client/src/utils/pipelinesApi.js, client/src/components/tasks/{RunQualityPanel,TaskView}.jsx
**Decisions**: Attached `quality` store directly to `runStore` so all existing routes and engine tests share the same SQLite handle. Kept `quality_snapshots` ordinal 1 digest identical to preflight digest; enriched snapshots with requirements, coverage, and task lineage (`originalBases`, `predecessorRunIds`).
**Verification**: Server Vitest with `--maxWorkers=1` passed 48 checks across `dependency-discovery`, `launch-review`, `quality-requirements`, `candidate-manifest`, `quality-store`, `quality-a02-integration`, and `pipelines-quality-api`. Client Vitest with `--maxWorkers=1` passed 57 checks across `TaskView` and `RunQualityPanel`.
**Bug fixes**: Review caught `query.field` vs `query.sortField` on `GET /runs/:id/quality/records`, post-rebase `cur.baseChanged` keeping fresh checks stale, unbound checks evaluating as applicable, unconditional delete trigger on `quality_events`, and stale-page double-fetch in `RunQualityPanel`. All fixed and re-tested.
**Next**: Phase 3: Make the last Review independent — pure scope selection, fresh session / withheld handoffs, first-judgement recording, and reconciliation.

### Session — 2026-12-16 (Phase 3)
**Completed**: Phase 3: Make the last Review independent
**Key files**: server/pipelines/review-scope.js, server/pipelines/review-protocol.js, server/pipelines/run-engine.js (review dispatch and confirm), server/terminal-workflow.js (followUp), server/pipelines/quality-service.js (summarizeReview), server/pipelines/run-progress.js (readRunPlanBreakdown), client/src/components/tasks/RunQualityPanel.jsx, client/src/utils/pipelinesApi.js (getRunQuality validation)
**Next**: Phase 4: Test adverse paths and contracts
**Bug fixes**: Phase 2 regressions: plan capture ran on runs without a snapshot, and lineage was in the launch digest, so every new-task start returned 409. Both are fixed; see Deviations.
**Review fixes**:
- Protocol messages are staged follow-ups, typed once per pass, so they never use up the pass's correction.
- The combined step keeps its REPAIR format.
- Each unreadable read names its cause, including the plan's `planDetail`.
- Snapshot decisions and dispositions are guarded field by field.
- There is no fallback in the candidate builder; the engine maps a run without places to its one worktree.
- The client validates `review.steps[]`.
- The scope dedupe key is a hash of the body.
**Declined review suggestions**: I kept the `/quality` route's staleness repository list separate from the review candidate. It carries original bases and Phase 2's naming. `closingReviewRoute` stays pure until Phase 5 wires it.

### Deviations
- **Phase 3 / combined review capability is mapped by step name at launch**
  - **Planned** — §2 binds behaviour by versioned capabilities, never by a display name.
  - **Found** — Quick change's combined step has role Tester, like Test and Verify. Role alone cannot tell them apart (shared/workflow-templates.mjs).
  - **Did** — Pin `reviewCapability` in the run definition at launch (`reviewCapabilityFor`). The first Reviewer-role step is `independent`. The step named `Review & Test` is `combined`. The engine reads only the pinned field. Old runs keep their protocol.
  - **Follow-up** — Phase 5 replaces the name mapping with versioned capability mappings and covers renamed roles (A09).
- **Phase 3 / one route back to Review when Test closes unreviewed**
  - **Planned** — §5.1: route once to the existing Review step before completion.
  - **Found** — This is a new loop transition. It must not spend a round, a phase budget or trip the no-progress guard. It is also the completion decision that Phase 5 centralises.
  - **Did** — Implemented and tested the pure rule `closingReviewRoute`, once per candidate digest. The transition is not wired.
  - **Follow-up** — Wire it in Phase 5 with the single completion decision (§5.4).
- **Phase 3 / fresh context is inferred, not observed**
  - **Planned** — §5.2: never label a reused context independent.
  - **Found** — The engine knows whether it launched the agent or will reset it, but not whether the reset took effect.
  - **Did** — Context is `fresh` when the agent was launched for the step or has a reset command, and `reused` otherwise. Reused, or a candidate with missing inputs, records `independent: false` with the reason and sends no independent brief.
  - **Follow-up** — Consider confirming the reset from the screen in a later phase.
- **Phase 3 / Phase 2 regression: plan capture on runs without a launch snapshot (logged when found)**
  - **Found** — Three engine tests failed with `Plan capture failed: Unsafe requirement file reference` on runs that have no snapshot. Capture would also create an "original" snapshot mid-run.
  - **Did** — Capture only when the run has a launch snapshot (run-engine.js advanceAfterStep).
  - **Follow-up** — none.
- **Phase 3 / Phase 2 regression: every new-task launch returned 409 (logged when found)**
  - **Found** — 56 pipelines-api tests failed with "The task has different dependency files". The launch digest included `lineage`, which a new task gains between the source and destination inspections.
  - **Did** — Lineage stays in the snapshot body but is left out of the reviewed digest (launch-review.js).
  - **Follow-up** — The snapshot digest is no longer the hash of the whole stored body. It is the hash of the reviewed part.
- **Phase 3 / one correction slot per pass**
  - **Found** — The loop engine sends one correction per pass. The closing-form check on `Review & Test` needs it too.
  - **Did** — Added a staged `followUp` answer for the reconciliation brief. It is audited as `review_handoff` and leaves the correction slot unused. A signal before the first judgement still uses the one correction.
  - **Follow-up** — In a combined step whose agent signals before writing its first judgement, a later closing-form error is declined without a correction until the handoff deadline.

### Session — 2026-12-16 (Phase 4)
**Completed**: Phase 4: Test adverse paths and contracts
**Key files**: server/pipelines/{test-proof,test-protocol,review-protocol,run-engine,quality-store,dependency-discovery}.js, server/routes/pipelines.js, server/__tests__/{quality-adverse,review-engine}.test.js, client/src/components/tasks/RunQualityPanel.jsx
**Architecture**: Existing Tester loops record candidate and snapshot digests, one case per check and matching repair IDs. Task view distinguishes local from round-trip claims.
**Bug fixes**: Reused discovery validation after two red engine cases accepted malformed and empty JSON contracts. Valid control passes.
**Verification**: 12 targeted server files, 1002 passed and 1 opt-in live Muse skip. Panel 19 passed. Isolated Chrome keyboard and layout passed at 390 and 1280 px with simulated API. Git diff checks and server entry syntax passed.
**Next**: Phase 5: Enforce the same result at every exit. Apply the shared decision to completion, Commit, Verify, limits and resume. Version built-ins and preserve historical runs.

### Deviations
- **Note format and dispatch (logged at handoff)** — Planned structured proof. Found no prescribed encoding. Did use TEST-PROOF and PROOF lines with existing REPAIR IDs and pinned test-v1 on Tester loop steps. Follow-up in Phase 5 for template mappings.
- **Risk and lock discovery (logged at handoff)** — Planned applicable risks and locked tests. Found no common lock registry. Did infer suggestions from filenames and snapshot text, require explicit exclusions, instruct agents to respect locks and enforce supplied lockedTests paths. Follow-up to check project-specific locks where undeclared.
- **Evidence provenance (logged at handoff)** — Planned baseline and consumer verification. Found no independent command receipts. Did check referenced files and reported baseline identity, procedure, failure and environment, and label agent claims. Follow-up in Phase 5 to evaluate applicability at every exit. Host tests used simulated adapters only.

### Session — 2026-12-16 (Phase 5)
**Completed**: Phase 5: Enforce the same result at every exit
**Verification**: Vitest --maxWorkers=1 server 24 files 1584 passed, one opt-in skip. Client 5 files 212 passed. Isolated Chrome keyboard and layout at 390 and 1280 passed. Earlier linked quality GET returned an empty body once. Cause unconfirmed, isolated and subsequent grouped runs passed. Git diff and syntax checks passed.
**Key files**: server/pipelines/{closure-decision,closure-protocol,run-engine,run-progress,review-protocol}.js, server/terminal-workflow.js, shared/{workflow-capabilities,closure-evidence}.mjs, RunQualityPanel.jsx.
**Architecture**: Pin capabilities on launch. Recompute the candidate and record the server decision at exits. Scope deferrals and repairs by ID. Reuse proof only for matching inputs. Preserve previous workflow versions.
**Bug fixes**: Restore signal verification on reattach, resend check IDs during reconciliation, and retain prelaunch phase checks and REPAIR instructions after renaming. Legacy Verify still requires a note.
**Next**: Phase 6: Make team assessments meaningful. Build bounded evidence packets, test attribution and scoring against long histories, and show exclusions and revised verdicts in Teams.

### Deviations
- **Limit action** — Planned to guard limit acceptance. Found the engine already grants work only, with historical accepted limits kept for display. Keep Continue as a grant, record an incomplete closure at the ceiling and re-evaluate subsequent exits. No new acceptance action.
- **Candidate binding** — Planned per-check reuse. Found the manifest lacked the progress digest in its canonical input and included committed progress files twice. Bind the acceptance digest once and invalidate the entire candidate conservatively when the impact of edits is unknown. Distinguish identical physical inputs before and after commit.
- **Identifier compatibility** — Requirements can use an occurrence suffix such as AC1#2. Proof and REPAIR had no way to represent that ID. Accept positive integer suffixes within the existing 64-character limit.
- **Legacy prompts** — Changing the built-in Verify prompt displaced a historical prompt match. The real runner reached Commit with an empty Verify note. Preserve both earlier exact templates and the updated equivalents when applying the existing note check.
- **A09 mapping** — Planned versioned capability mapping in preview. Found released workflow copies store roles and loop structure without capability fields. Did derive a shared v1 map from roles and topology, visible before launch and pinned at launch. Follow-up for arbitrary translated role names outside known roles.
- **Custom roles extension** — Addressed the previous follow-up by adding optional explicit verificationRoles in launch preview and binding them to request identity. All loop_back steps own adverse verification, including otherwise unrecognised roles. Review and commit are additive mappings. A standard Commit cannot follow a disabled verification loop.
- **Summary and authority** — Planned current closure visibility. Found the evidence timeline spans linked runs and pages. Added a per-run latest decision and last fully verified final digest to the existing summary. Use the existing server actor exclusively for closure. Follow-up none.
- Planned binding findings to proof. Found initial_review uses free-form check text and no key. Use an identifier-shaped check directly, otherwise review-<stepIndex>-<attempt>-<ordinal>. Supply IDs via requiredCheckIds. Follow-up if introducing dedicated finding identifiers.
- Planned replacement checks and suites. Found owner replacements hold text rather than check IDs and no first-class suite inventory. Bind replacements by dependency ID plus exact procedure, prior suites by existing IDs. No generic green can supersede a different risk or a missing case.
- Planned documented non-input exclusion for generated release notes. Found shared commit workflow explicitly directs one dated release entry repeated in CHANGELOG.md. Limit opt-in exclusion to one new date/time/slug markdown file and an identical prepend, append or new changelog, with an optional blank separator and all prior bytes intact. Preserve required inputs and all manifest file lists. Unrecognized format stays an input.
- **Evidence limits (logged at handoff)** — Host identity and controller runtime, source files, tests and snapshots contribute to applicability. No independent remote toolchain or provider receipts. Agent results remain claims. Browser checks used an isolated fixture with simulated requests. Missing owner evidence and repeated unresolved issues stop with a resumable error.

### Session — 2026-12-16 (Phase 6)
**Completed**: Phase 6: Make team assessments meaningful
**Key files**: server/pipelines/{assessment-packet,assessment-progress,team-observations,team-delivery-evidence,team-trials}.js, shared/scoring/team.mjs, shared/team-score-responses.mjs, TeamImprovements.jsx and TeamRunEvidence.jsx.
**Architecture**: Policy 2 splits redacted linked evidence into stable chunks. Only completed reviews contribute reviewer verdicts. A current server closure and cited observation must agree for a structured pass. The archived legacy request path depends on reviewer interpretation.
**Bug fixes**: Removed synthetic requirements. Preserved middle and tail evidence, mixed revision attribution, frozen trial coverage and owner corrections. No model and failed calls are visible.
**Verification**: 271 targeted server tests plus two pipeline API cases and 13 client tests passed with --maxWorkers=1. Controlled reviewer, real SQLite, HTTP response validation, isolated Chrome at 390 and 1280 with mocked records. No live CLI call, production access, build or full regression.
**Next**: Phase 7: Make workflow learning survive revision changes. Reuse packet evidence in workflow review, test urgency, old revisions and job status. Keep the existing call budgets.

### Deviations
- **Chunk scheduling** — The shared reviewer already budgets one call per reservation. Persist each validated chunk by evidence signature and resume one per scheduler turn. Keep incomplete results out of accuracy.
- **Historical inputs** — Existing free-text requests can have paired checks and outcomes but no journal. Keep that path for cited inline requests, mark missing document coverage independently, and never reopen a file from disk.
- **Provenance** — Agent decisions are recorded separately from owner answers. Include them as context only. Preserve multiple requirement IDs with identical wording by displaying the ID when needed. Keep a prior failure open unless a matching check passes on the delivered candidate.
- **Retry ceiling** — The workflow lane stops after three failed calls. Apply that ceiling per team chunk and evidence version. An unconfigured model or exhausted budget consumes no failed attempt.
- **Checkpoint storage** — The existing jobs table holds only a lease. Separate progress and chunk tables keep validated results through restarts without appending self-invalidating events to the reviewed journal. Legacy deliveries can use these tables without a quality snapshot.
- **Previous policy** — Existing assessment rows lack an independent coverage field. Preserve them as policy 1 with unknown coverage, retain the recorded original verdict and use policy 2 only on new writes.
- **Trial snapshots** — The comparison serializer dropped missing source coverage. Preserve it when freezing or revising a baseline and evaluating a candidate. Keep the original v1 verdict rules for trials pinned to v1.
- **Wire compatibility** — Policy 2 publishes requirement counts. The existing per-field wire test rejects missing counts in new snapshots, so validate them as required for policy 2 and retain the optional shape for policy 1. Browser checks use mocked HTTP records in isolated Chrome.

### Session — 2026-12-16 (Phase 7)

**Completed**: Phase 7: Make workflow learning survive revision changes
**Key files**: server/pipelines/{improvements,improvement-evidence,learning-signals,assessment-sources,workflow-review-pages,workflow-learning}.js, shared/workflow-improvements.mjs, server/routes/improvements.js and Improvements.jsx.
**Architecture**: Existing job and call lanes. improvement_review_state stores partial output and disposition. The shared source extractor feeds both assessment paths. Publish only after the last chunk on unchanged evidence.
**Decisions**: Review a single urgent signal or batch ordinary work. Compare historical steps with the current definition. The model can propose, only the owner can approve.
**Verification**: Server Vitest --maxWorkers=1 across 11 targeted suites passed 218/218. pipelines-api.test.js -t 'improvement|quality' passed 4 selected checks. Client Improvements passed 20/20. Isolated Chrome with controlled responses passed 390/1280 keyboard, focus restoration and width checks. git diff --check passed.
**Quirks**: A11 team HTTP detail returned 404 once, then passed in isolation and on the combined rerun. Cause unconfirmed. Upgrade test checks one previously paid five-run batch and one stranded older run.
**Limits**: No live reviewer, full regression, deployment or commit. All changes remain in the original 023e worktree.
**Next**: Phase 8: Learn from later reviews and fixes. Implement owner-confirmed attribution, retractions, links and deduplicated metrics.

### Deviations
- **[Phase 7 / scheduling] — Unpaid versus completed reviews**
  - **Planned**: Keep old evidence without re-running paid history. Treatment of in-flight edits was unspecified.
  - **Found**: The original scheduler discarded older queued jobs and skipped non-current revisions in server/pipelines/improvements.js (schedule and claim).
  - **Decision**: Use current prompts for unstarted work. Record superseded results without automatically repeating a paid review. Keep old proposal readers compatible.
  - **Follow-up**: None.
- **[Phase 7 / historical records] — Limit backfill to unreviewed evidence**
  - **Planned**: Retain source attribution across versions and avoid paid replays.
  - **Found**: improvement-evidence.js originally only refreshed outcomes after updated_at changed. Old stranded rows therefore lack the new signals.
  - **Decision**: Refresh unreviewed snapshots in bounded batches. Leave paid historical evidence as recorded, including unknown task metadata. The quality view reports unknown confirmed-link counts until Phase 8.
  - **Follow-up**: Phase 8 supplies confirmed links.

### Session — 2026-12-16 (Phase 8)
**Completed**: Phase 8: Learn from later reviews and fixes
**Key files**: shared/quality-links.mjs, server/pipelines/quality-links.js, closure-protocol.js, escape-metrics.js, team-observations.js, improvements.js, server/routes/improvements.js, client/src/components/pipelines/builder/ImprovementsLinks.jsx.
**Verification**: 359 scoped server tests, 8 API cases and 26 client tests passed. Isolated Chrome at 390 and 1280 passed with controlled responses. No live reviewer, deployment or full regression.
**Bug fixes**: Use a bounded digest for criterion IDs. Reject detected sensitive text on write and read. Restore matching reviewed evidence after a withdrawal. A12 covers SQLite rollback, two sources, one effect and the final reversal.
**Next**: Phase 9: Benchmark both background reviewers with independent synthetic cases and unseen controls.

### Deviations
- **[Phase 8 / proof and matching] — Recorded ancestry and owner evidence**
  - **Planned**: Require an explicit reference or verified ancestry and proof of an original defect.
  - **Found**: Existing quality records cannot establish arbitrary Git ancestry or independently execute a later report.
  - **Decision**: Use explicit run/task references or an exact recorded head-to-base match with overlapping changes. The owner attests the reproduction on the original candidate and check. Use the private owner browser path for writes.
  - **Follow-up**: No automatic attribution when history is ambiguous.
- **[Phase 8 / escape metrics] — Reviewer costs are scoped to supplied calls (logged at handoff)**
  - **Planned**: Report cost alongside mature delivery cohorts.
  - **Found**: improvement_calls identifies a workflow revision and lane. A call can review multiple deliveries, so it cannot identify a per-delivery cost.
  - **Decision**: Report the sum of supplied calls through the cutoff, unknown when absent or incomplete. Report affected delivery rate separately. Count a rejected finding without a matching confirmation as a false alarm.
  - **Follow-up**: Label costs as reviewer totals, never per-delivery costs.
- **[Phase 8 / observation window] — Pinned cohorts (logged at handoff)**
  - The UI uses 30 days. The API accepts 1–365. Exclude historical runs lacking an explicit delivery capability from the denominator because their type is unknown.
- **[Phase 8 / evidence size] — Bounded ancestry records (logged at handoff)**
  - Version 2 closure evidence stores hashes for up to 32 repositories and 384 paths total. Where recorded ancestry is insufficient, matching needs an explicit reference.

### Session — 2026-12-16 (Phase 9)
**Completed**: Phase 9: Benchmark both background reviewers
**Key files**: server/pipelines/benchmark-scoring.js, reviewer-benchmarks.js, improvements.js, assessment-progress.js, team-observations.js, server/routes/improvements.js, ImprovementBenchmark.jsx and client/src/utils/benchmarkResponse.js.
**Verification**: A13 passed with deterministic responses on 12 cases. Vitest --maxWorkers=1 passed 111 server tests, 15 selected HTTP tests and 33 client tests. git diff --check passed. No live model or deployment.
**Bug fixes**: Reject copied training packets, stale passes and adoption during evaluation. Keep legacy summaries readable and pin the rubric for restarted delivery reviews.
**Next**: Phase 10: Verify the whole local journey, finish documentation and reconcile acceptance evidence.

### Deviations
- **[Phase 9 / reviewer scope] — Joint candidate and independent controls**
  - **Planned**: Compare both reviewers and require explicit adoption.
  - **Found**: A reviewer proposal holds one replacement rubric. Existing owner holdouts have workflow labels only.
  - **Decision**: Evaluate that single replacement against each lane's current rubric in four budgeted calls. Require both lanes to qualify. Retain independent owner-labelled packets as supplemental workflow controls without inventing delivery verdicts.
  - **Follow-up**: Show the two scores separately. A tie in either lane blocks joint adoption.
- **[Phase 9 / persistence] — Keep comparisons and checkpoint versions (logged at handoff)**
  - Existing proposals store only the latest summary. Added an additive benchmark history table with checksums, a delivery rubric column and a checkpoint revision. Earlier partial reviews used the built-in delivery rubric and resume on revision 1.

### Session — 2026-12-16 (Phase 10)
**Completed**: Phase 10 implementation, targeted acceptance and guidance. Full verification pending.
**Key files**: server/__tests__/quality-timeline.test.js, helpers/quality-journey.js, pipelines-api.test.js, pipelines-quality-api.test.js, server/routes/pipelines.js, server/pipelines/workflow-store.js, server/index.js, client/src/components/pipelines/WorkflowList.jsx, docs/guidelines/testing.md.
**Verification**: Run Vitest with --maxWorkers=1 from each package. Server pipeline-definition-store, workflow-builtin, workflow-builtin-routes, built-in-workflow-versions and workflow-changes passed 134 tests. Server quality-timeline, quality-journey, pipelines-quality-api, mobile-notifications, launch-review and closure-decision passed 114. With CODEDECK_QUALITY_BROWSER=1 PLAYWRIGHT_PACKAGE="<local-playwright-package-path>", pipelines-api.test.js -t 'A09|A12|A13|A14|dependency preview|assigns the UX' passed 31 including Chrome 390/1280. Client WorkflowBuiltins, workflowBuiltinApi, RunWorkflowDialog and RunQualityPanel passed 133. git diff --check and node --check on index and router passed.
**Evidence limits**: Two simulated worktrees and engine completion, real React controls, loopback controller and SQLite. Restart reopens stores in memory. Phone checks exercise released request shape and owner notifications. No physical device or paid reviewer.
**Next**: feature-test in this worktree. Use docs/guidelines/testing.md for sequential full regression, build and remaining browser coverage. Leave Last completed at Phase 9 until verified.

### Deviations
- **[Phase 10 / verification boundary] — Separate development and full verification**
  - **Planned**: Full regression, browser journey and build in the final phase.
  - **Found**: The invoked feature-dev phase contract reserves the broad sweep and heavy end-to-end runs for feature-test.
  - **Decision**: Write the journey and run targeted checks now. Keep unexecuted checks open for feature-test.
- **[Phase 10 / A09] — Explicit update preview**
  - **Found**: Startup still called applyBuiltinUpdates. The assumed owner preview and update path for linked built-ins did not exist.
  - **Decision**: Remove automatic updates. Offer a revision-bound field comparison and explicit apply for unchanged built-ins. Preserve edited or unknown baselines and show a conflict. Do not change imported packages.
- **[Phase 10 / legacy startup] — Preserve saved behaviour (logged at handoff)**
  - Store creation also changed stock prompts, phases and budgets independently of versioned updates. Replaced the old automatic migration expectations with preservation checks. Thirty cases failed before the fix. Keep format-only migrations for legacy reads.

### Feature test — 2026-12-16 (Phases 9 and 10)

**Phase 9 FULLY TESTED** for the specified deterministic A13 evaluation (§6.4, §7–9). Both reviewer lanes, controls, abstention, ties, leakage, accounting, pagination and adoption were covered by the regression suite. Chrome showed both comparisons and the A04 filter at both widths with fixture responses. No live model calls.

**Phase 10 NEEDS FIXES**. Exercised the A01–A14 matrix in docs/guidelines/testing.md. One outstanding §7 keyboard defect affects the A09 workflow preview and A14 journey. Last completed stays at Phase 9.

- [x] Fix keyboard focus in Settings → Workflows → Review update. On an unchanged older built-in, focus Review update and press Enter. The preview opens with BODY focused. Tab reaches Duplicate workflow behind it. Cancel via Enter or click returns to BODY. Reproduced at 390 and 1280 with Chrome 159.0.8154.59. Require initial focus inside the preview, Tab and Shift+Tab containment and return to the invoking button on dismissal. Add a regression before fixing. See client/src/components/pipelines/WorkflowList.jsx lines 123–133, 356 and 426–444 and client/src/components/ui/index.jsx line 20.

**Evidence** from detached 52c87d56 plus local changes, Node 22.22.0, Vitest 4.1.4 and client 0.1.0.

- (cd client && npm run build) passed with a large chunk warning. Sequential full runs used (cd server && CODEDECK_QUALITY_BROWSER=1 PLAYWRIGHT_PACKAGE="<local-playwright-package-path>" ../node_modules/.bin/vitest run --maxWorkers=1) then (cd client && ../node_modules/.bin/vitest run --maxWorkers=1). Server 5855 passed, 2 failed, 3 live Muse skips. Client 2553 passed. Includes unit and integration tests, A14 Chrome at both widths, HTTP, SQLite, controlled worktrees, replay and rollback. No separate full rerun after fixture edits.
- Server test repairs only. pipeline-roles-api.test.js expected 201 but got 503 because sourceIdentity inspected a synthetic checkout. Provided matching source identity and an empty filesystem. From server, ../node_modules/.bin/vitest run --maxWorkers=1 pipeline-roles-api.test.js assistant-session-reads-api.test.js passed all 4 roles tests. The assistant workflow list had lacked data in the full run. That assertion passed on retry but two other requests failed with unexpected responses. Switched the test to helpers/loopback-test-server.js to pin IPv4. ../node_modules/.bin/vitest run --maxWorkers=1 assistant-session-reads-api.test.js passed 11/11. Port collision suspected, not proven. No assertion changes or circuit breaker. git diff --check passed.
- Isolated copy with temporary HOME, SQLite and Vite ports, ./server.sh start on 49320/49321, local desktop access without login. Backend readiness logged and no error or exception signals after API or browser. Nine HTTP probes across eight routes covered workflows and update preview, quality summary, links, two invalid benchmark queries, missing run quality and records, invalid preflight. Four 200, three traced 400, two traced 404. Two additional browser POSTs with reviewed digests returned 200 and persisted Bug fix v3 and Quick change v5. ./server.sh stop escalated to force stop and both ports cleared.
- Browser flows completed at both widths. Built app showed Improvements and preview/cancel/apply. Keyboard focus failed as above. Isolated React fixtures exercised rescan after 409, task evidence paging, team coverage and revision history, deferred review, benchmarks and linked finding proposal/confirmation/retraction with focus restoration. Temporary evidence under /tmp/cd10*. No physical phone or configured companion connection. Legacy request replay and missing dependency 409 verified at HTTP integration level only. No production or provider verification.

### Feature test — 2026-12-16 (Phase 10 recheck)

**Phase 10 FULLY TESTED** for the local A01–A14 acceptance matrix. All 31 original checks and the keyboard follow-up are complete. Supersedes the earlier Phase 10 verdict.

- WorkflowList now captures the initiating control before it becomes disabled, moves focus to Close and wraps Tab in both directions among enabled buttons. During Apply the preview itself retains focus. Escape dismisses only the preview. Dismissal returns focus to the original button.
- From client, ../node_modules/.bin/vitest run --maxWorkers=1 WorkflowBuiltins first failed four new focus cases then passed 21. Chrome then reproduced Escape also closing the full-screen builder. The run started before the Escape fix failed the added regression (2557 passed, 1 failed). Final focused run 22/22 and final ../node_modules/.bin/vitest run --maxWorkers=1 passed 2558/2558 in 128 files. npm run build passed with the bundle-size warning. No separate typecheck script. git diff --check passed.
- Chrome 159, fresh SQLite and managed loopback server on 49321, built client, no login required. Settings and full-screen builder at 390 and 1280, normal and conflicting previews, Cancel, Close and Escape with forward and reverse focus wrapping passed 24/24. Two additional delayed Apply checks kept focus while pending, blocked Escape and returned HTTP 200. No backend errors. Manager escalated shutdown and both isolated ports cleared.
- Reused unchanged server, integration and unrelated UI evidence above, including both repaired server files on targeted reruns. No new full server run for a frontend-only change. Three opt-in Muse cases remain excluded. Phone compatibility verified at request level only. No physical device, live reviewer, deployment or release.
