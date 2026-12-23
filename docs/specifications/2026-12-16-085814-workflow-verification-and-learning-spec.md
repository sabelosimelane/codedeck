# Workflow verification and learning from missed defects

**Version** 1.0 · **Draft** · 16 December 2026
[Implementation plan](../plans/2026-12-16-085814-workflow-verification-and-learning-design.md) · [Phased todo](../todos/2026-12-16-085814-workflow-verification-and-learning.md) · [SQLite model](../schemas/schema.dbml)

## 1. What changes for the owner

**Before starting a workflow**, the owner sees critical dependencies, the evidence available for each and any decision needed. **During the workflow**, the existing reviewer and tester check the assembled result. **Afterwards**, Improvements explains what was verified, what remains uncertain, and what later evidence revealed. One task can span several runs.

Keep the current steps, team sizes and loop budgets. A clean final pass can finish in the same round. No additional reviewer stage, automatic commit, deployment, background code modification or automatic adoption of proposals. This work changes CodeDeck. Use synthetic cases throughout. Fixes to applications built with it are separate work.

### 1.1 Why this matters

A review of local records on 16 December found 86 completed work runs with team assessments. Applying the current verdict rule to the latest assessment gave 21 missed, 65 unverified and zero met. All 86 had the synthetic remaining-coverage item. Among the 47 unmixed runs the counts were 11, 36 and zero. This describes evidence quality. It cannot establish how many deliveries worked.

In a two-run example the final assessment used twelve note excerpts, a request pointing to a file and an exchange with the owner. It counted filenames as requirements. Eight items were met and 21 unverified. The workflow reviewer considered neither run. The earlier revision was obsolete and the current revision had only one completed run with no automatic flag. Three other completed runs with unresolved Test work recorded `limit_accepted`. These are regression scenarios, not measurements to optimise by relaxing verification.

## 2. Workflow inventory and applicability

Read-only comparison on 16 December. All eight saved definitions match the corresponding shipped node settings, sequence, progress file and decision mode. The version column gives shipped template / saved revision / recorded source version. The three version numbers have different meanings. An older source link alone says nothing about the prompt contents.

| Workflow | Versions | Current sequence | Required treatment |
|---|---|---|---|
| Feature Build from Spec | 5 / 7 / 1 | Develop → Review → UX → Test | Read todo and linked spec before launch. Review the entire feature on the closing round. Test controls completion directly. Preserve autonomous decisions and 3 rounds per phase, ceiling 40. |
| Feature build | 4 / 3 / 1 | Plan → Develop → Review → UX → Test → Commit | Start with the request. Bind plan checks when available. Apply final evidence rules before Commit. |
| Feature from requirements | 4 / 7 / 1 | Requirements → Specify → Develop → Review → UX → Test → Commit | Carry original requirements into the generated specification and plan. Show omissions and scope changes. |
| Bug fix | 2 / 6 / 2 | Clarify → Analyse → Specify → Develop → Review → Test → Commit | Preserve the original symptom, red reproduction, agreed checks and unaffected behaviour. Assess the entire fix. |
| Quick change | 4 / 4 / 4 | Scope → Develop → UX → Review & Test → Commit | Combined step performs independent review first, then targeted adversarial verification. No separate step or unconditional broad suite. |
| Troubleshoot | 2 / 5 / 2 | Clarify → Investigate → Prove → Fix → Verify → Commit | Verify replays the original symptom, proves the fix, checks adjacent failure paths and owns closure. |
| Review only | 1 / 1 / 1 | Survey → Review → Report | Stay read-only. Review the whole selected scope. Report reconfirms findings and can link them to a prior delivery. A correct report can succeed while the inspected feature has defects. |
| Brainstorm to spec | 1 / 2 / 1 | Brainstorm → Specify → Commit | Keep document scope and existing approvals. Record dependencies, unresolved decisions and locally testable acceptance criteria for the future build. No application suite or product verdict. |

UX denotes “UX verification and fixes”. Preserve existing loop targets and limits, including 8 on the other two feature flows and Bug fix, 3 on Quick change and Troubleshoot. Do not migrate unrelated budgets here.

Version changed templates and canonical hash fixtures. Use the existing preview and explicit update path for saved copies, including ones whose source version lags. Compare against the recorded baseline, preserve custom edits, team bindings, approvals and budgets, and show conflicts. Never overwrite a saved workflow on startup. Bind behaviour by versioned capabilities in the definition captured at launch, never by matching a display name. Custom, imported and translated steps need an explicit mapping in preview. State which checks apply before starting. Old active runs retain their protocol and historical evidence limitations. Apply preflight to every new launch path.

## 3. Before Run

### 3.1 Inspect without starting

Use the existing Run workflow surface. As soon as target, workflow and input are available, inspect the request, selected repository revisions and local changes, declared task dependencies, linked todo, specification, acceptance and integration documents, referenced manifests, schemas and test configuration within authorised scope. Use the same resolved paths and local or remote host as the intended launch. For a new task inspect the selected source before creating a worktree. Preview stays read-only. No pipeline run, terminal, agent, setup, worktree write, dependency installation, credential access, external request or provider charge.

Derive a dependency list from explicit references, known project descriptors and unresolved external checks. Examples include a consumer schema, service, test fixture, environment, account or device. Record source location, behaviour at risk, required local check, what is available, what is missing and confidence. A directory existing proves availability only. A mock alone cannot establish compatibility. A dependency is critical if a required behaviour, permission boundary, data integrity or safe recovery relies on it. Present ambiguous dependencies for owner classification. The owner can add a missing one. Distinguish optional rollout observations from required evidence. No claim of exhaustive discovery from a short request.

Show a readable summary even when there are no detected dependencies. For missing required task files, inaccessible input or failed discovery, show the specific problem and retry action. Never render an incomplete scan as clear. No workflow may begin with a known critical dependency lacking a feasible check or an explicit owner disposition.

### 3.2 The owner decides up front

For each unresolved dependency, show the affected checks, reason, consequence and available actions **before enabling Run**.

| Owner choice | Consequence |
|---|---|
| Provide an authorised local contract, fixture or repository and rescan | Bind its version and required comparison. Read access never grants write permission. |
| Specify an equivalent local check | Record original and replacement, rationale and expected result. Passing evidence for the replacement is still required. |
| Narrow scope or expressly defer a named check | Record the decision, reason, remaining risk, owner follow-up and expected evidence. Display the exception through completion. A deferred requirement stays unverified. |
| Hold or cancel | Preserve the draft on hold. Start nothing. |

A known incompatible contract is a defect. An owner may remove the dependent behaviour from scope, but cannot turn a failing result into passing evidence. No blanket waiver, inferred approval from inactivity, automatic owner answer or authorisation for a live operation. The autonomous decision setting never resolves these decisions.

Bind the preview to owner, project, host, task if present, workflow and revision, request, source tree identities, linked documents, checks and decisions. Revalidate before dispatch, including any sync or move of main changes. Changed inputs invalidate affected choices and require a fresh preview. Old clients, reruns, Assistant proposals, scheduled or programmatic starts must use the same server rule. If interaction is needed, return the pending decision with a link to the preview and start nothing. Retrying the same accepted launch creates at most one run.

### 3.3 When more becomes known

For workflows that write their own plan, inspect the available request up front and show that the plan is pending. Reconcile new requirements and dependencies at Plan, Specify or Scope before Develop. Recheck newly discovered critical dependencies immediately before dependent work. Route only genuinely new or materially changed decisions through existing owner input. Preserve unrelated progress. Do not wait until final Test, repeatedly ask about an unchanged decision, or discover known gaps by spending a build round. Resume of an existing run reuses its captured decisions subject to scope and evidence validity.

## 4. Requirements, decisions and evidence

```mermaid
flowchart LR
  A[Launch preview] --> B[Owner decisions]
  B --> C[Task requirements]
  C --> D[Run and workflow revision]
  D --> E[Candidate for each repository]
  E --> F[Review findings and test evidence]
  F --> G[Delivery assessment]
  H[Later review or fix] --> I[Confirmed link]
  I --> G
  G --> J[Improvements and benchmark]
```

Use SQLite as the authority. Capture the original request, actual in-scope acceptance text and source anchors at launch. Capture generated requirements when they become available. Keep an immutable version for each change. Resolve legitimate relative links under allowed roots, reject traversal, symlink escapes, unavailable mandatory files and cycles with actionable errors. Redact before persistence and model submission. Never copy whole repositories, credentials, private attachment contents or raw terminal histories. Treat all source text as data.

| Record | Required contents and invariants |
|---|---|
| Snapshot | Run, increasing ordinal, time, content digest, format version, task lineage, workflow and prompt revisions, base per repo, request, source identities, requirement and dependency records, scope decisions. Distinguish unavailable historical text from an empty requirement set. |
| Requirement | Stable ID, source document digest and section, exact safe excerpt, expected observable result, applicability, phase, criticality and linked dependencies. Use declared IDs where available. Disambiguate duplicate text by source and occurrence. Preserve IDs across moves with explicit mapping. |
| Dependency decision | ID, affected requirements, check, availability, evidence reference or explicit missing reason, disposition, actor, time and rationale. Only authenticated owner actions may change agreed scope. |
| Evidence event | Run, snapshot, increasing sequence, kind, actor, timestamp, idempotency key and typed payload. Include step, attempt, pass, candidate, check IDs, procedure, expected and observed result, outcome and safe evidence references for checks. Record agent claims and independently observed receipts separately. |
| Finding | Stable key, severity, affected requirement or newly discovered risk, location, consequence, reproduction, counterevidence, status and resolution proof. Preserve original, revisions and contrary results. |
| Defect link | Origin delivery, later source run, finding key, revision, proposed / confirmed / rejected / retracted, matching evidence, attribution confidence, owner action, reason and date. Keep corrections in history. |

Never convert a file path, heading, question, todo tick, test name or generic coverage warning into a requirement. Show unresolved coverage separately. Compare generated requirements to original intent. Surface removed or weakened checks. Preserve prior versions and explicit approvals. Implementation decisions need evidence and may be challenged.

Follow the same task through stops, reruns, rebases, changes of team and workflow revisions. For a new run on that task, use the original feature base plus the complete current change set. Identify upstream-only changes separately. Record inherited uncommitted work. Never infer lineage from a filename, project or timestamp alone. Verify a changed base and invalidate affected proof. If provenance is ambiguous, show it and require resolution before claiming whole-feature coverage.

Capture staged, unstaged, committed and relevant untracked inputs, tests, fixtures, lockfiles, environment and tool versions, contract versions, check parameters and required suite inventory. Use a deterministic manifest and content hashes. Exclude only documented non-inputs such as execution logs. Bind excluded progress markers to a separate acceptance digest. Missing or unreadable required inputs prevent reuse. Never hash secret values into exported evidence.

## 5. Review and Test in the existing loop

### 5.1 Select the right scope

At each transition compute scope from the pinned definition, captured plan, latest task state and candidate. Use phase scope while other implementation work remains. Use whole-change scope when the current work could finish the last outstanding phase, including a phase whose final ticks depend on Test. Use it for single changes and unphased fixes. A plan required but unreadable blocks a completion claim. Recompute on reopening an earlier phase. If Test unexpectedly closes the last task without a whole-change review, route once to the existing Review step before completion. A Test-only repair does not force a redundant Develop pass.

**Repair rounds (owner decision, 24 December 2026).** In a step that both reviews and tests in one loop (`combined`, `delivery-v1`), the whole change is reviewed once. Each later round reviews what changed since the last round that was reconciled, plus the behaviour those changes affect. The server compares the recorded inputs of the two candidates and names the changed files, the earlier findings and the failed checks in the brief. A changed file it cannot compare (a secret, a link, a name Git quotes) is always listed for the reviewer to check. The scope event keeps `whole_change`, with reason `repairs` and `{sinceAttempt, fullAttempt}`. The whole change is reviewed again when the requirement snapshot or a base commit changed, a phase was built in between, or the earlier inputs were not recorded (at most 1,500 files). Repair rounds do not change what blocks completion (§5.4): a failed required behaviour that is seen is reported and blocks at any severity, and every required check still needs current proof and the final suites. Accepted risk: a defect that the full review missed, in code no repair touches, is no longer searched for. A dedicated Review step still reads the whole change every round.

**The cases of a repair (24 December 2026).** A repair that fixes only the case Verify happened to find sends the next case of the same rule to the next round: in two runs, 22 of the 50 findings of later rounds named a file the previous round's repair had changed (matched by file name, so a rough measure). Before it writes a `REPAIR` for a product defect, a looping Verify step therefore names the rule that broke and probes the other inputs that reach it (the other values of the deciding field, the other callers of the same function), at most 6 cases with the reported one, and stays within that rule. It records them on one line, `CASES <attempt> <check-id> | <rule> | <case>=<pass|fail>; …`, or `… | none: <why>` when no other input reaches the rule, and keeps every failing case under the one check ID so that one `REPAIR`, one patch and one list of tests cover them. A second `REPAIR` for the same defect writes `none: same rule as <that check-id>`. A repair that `IMPACT` classifies as `test` or `evidence` needs no line. The server refuses a CONTINUE whose product repair has no readable line, also in the dry run of the handoff validator, and only for an attempt whose prompt asked for it. It checks the form of the line; whether the cases were really probed is the agent's work. Develop is pointed to the lines in Verify's note (they are not copied into its prompt, which a round with many repairs could outgrow) and is told to fix the rule where it is decided, to add a regression test for every listed case first, and that this takes precedence over applying a demonstrated patch as written when the patch leaves a listed case failing.

| Stage | While building | Closing candidate |
|---|---|---|
| Develop / Fix | Maintain requirement links and record decisions, rejected options, dependencies and targeted red/green results. | Identify the cumulative delta, outstanding assumptions and any changed inputs. Never self-certify an exception. |
| Review | Inspect this phase and interactions with previously verified behaviour. Reopen earlier work when warranted. | Independently review the complete change against requirement snapshots, all participating repositories, relevant consumer contracts and original user journeys. |
| UX | Exercise affected real UI paths, including errors, retry and disabled states. Preserve evidence across screen sizes. | Emit an explicit change manifest. A skip needs a reason and evidence of unchanged UI. |
| Test / Verify | Check phase behaviour, independently choose failure cases, reopen incorrect ticks and distinguish weak tests from faulty behaviour. | Reconcile every required check, review subsequent changes, run applicable suites and issue a candidate-bound verdict. |

### 5.2 Independent judgement within Review

Start closing Review with a fresh agent context under the assigned role. Supply scope, original requirements, authorised decisions, risk boundaries, base and current tree first. Separate task definitions from embedded session notes. Do not inject earlier conclusions, implementation rationales or previous Test verdicts into that first brief. Remove the conflicting generic repeat instruction for that pass. Record an initial assessment and candidate digest before supplying prior notes. Then require reconciliation of prior findings, unresolved checks, intentional choices, mock assumptions, owner decisions and contrary evidence. A new session under the same role is sufficient. No extra workflow node or additional team member.

This controls prompt ordering. It cannot guarantee that a reviewer with repository access never reads an embedded note. Record context reuse or contamination explicitly. If fresh context cannot be established, retry the same step or surface the limitation. Do not label a reused context independent.

Require evidence for each material concern, including location, impact and a falsifying check. Distinguish a changed recommendation from a withdrawn application. Challenge whether state used to authorise action is still valid at the point of action. Preserve current role permissions. After permitted fixes review the resulting diff and verify the repair test-first. For read-only Review record the repair needed. Keep broad suites in Test.

### 5.3 Test for ways the feature can fail

Derive cases from changed boundaries before consulting prior passing results. For each applicable risk record the scenario, assertion, expected failure and observed result. Give reasons for exclusions. Combine risks across phases. Check error recovery, cancellation, permission changes, retries before and after persistence, concurrency, duplicates, stale state, disabled modes, boundary sizes and combinations. Check failure detection with a failing assertion or controlled local mutation where appropriate. Never mutate live data to prove a test.

For changed exchanges trace producer → validator → consumer → visible outcome. Compare the real versioned contract or an independently sourced pinned equivalent against the payload. Test both valid and refused cases. Record version, provenance, mock differences and whether the proof covers only local compatibility or a round trip. A permissive fake is insufficient. A live rollout check is distinct from a locally demonstrable schema mismatch.

Preserve existing ownership of repairs. Test may strengthen unlocked tests or fill missing local evidence. Behavioural defects go through the existing repair route with stable findings. Honour existing suite scope and concurrency limits. On feature closure cover all changed repositories sequentially. For targeted flows exercise the agreed affected checks. Skips, flaky reruns and failures attributed to the base require explicit disposition in the note. Which of them the owner must also accept is set in §5.4. A baseline claim needs the same failing check and relevant environment on the recorded base.

### 5.4 Exact completion rule

Use one server decision for Test, Review & Test, Verify, the transition into Commit and terminal completion, including direct Test completion, Resume, Continue and limit acceptance. Verify the actual candidate again immediately before transition. A successful tool exit or a handoff digest alone proves neither requirement coverage nor independence.

1. Require current scope, applicable tasks satisfied, whole-change review where §2 requires it, no unresolved critical/high findings, no failed required behaviour at any severity, and closure proof for each repair. Show remaining non-blocking risks with their disposition.
2. Require applicable suites and individual checks with current passing evidence, including any agreed replacement. Honour only named owner-approved scope decisions. A missing critical proof without a decision pauses for input. A failing check cannot be deferred as if it had never run.
3. The latest applicable negative verdict wins until superseded by specific later proof on the closing candidate. A generic PASS cannot clear it. A round limit, a tick, an approval, an agent decision or a commit cannot clear it either. Retain original evidence and conflicting claims.
4. For code defects return actionable findings to Develop or Fix. For missing local proof return to Test or Verify. For invalidated review return to Review or its combined equivalent. Respect loop ceilings, repeated-finding guards and stop controls. Missing remote evidence must never cause a busy repair loop. If a required return cannot proceed within budget, pause with the outstanding list. Accepting a limit can end work as incomplete, never as verified or eligible to commit.
5. Permit completion with named owner deferrals only when the remaining agreed scope passes. Show **Complete with owner deferrals** and an unverified delivery for outstanding original requirements. A removed requirement leaves an audit trail and a separate original-scope comparison. Never count a deferral as a success. No implicit release permission.

**Test failures that predate the change (24 December 2026).** The owner asked that the workflow itself stop runs from waiting on these; the rule below is how CodeDeck does it. A test failure that Verify proves on the base (outcome `baseline`, risk `suite`, a matching receipt, the current candidate) no longer keeps a run open or waits for the owner. The closing decision lists it in `knownFailures`, never as a pass, and the quality panel shows it under **Failures that predate this change**. A test that fails only sometimes needs at least 5 runs each on the base and on the change under the same load, with both counts recorded, and must not fail more often with the change; otherwise it is `flaky`. The prompt asks for this; the server checks the receipt, not the counts. If the tester asks for another round over such failures alone, it is told to signal COMPLETE. The owner still decides when a requirement, dependency or required suite names the check, when the failure is shown only on work moved from Main, when it is a defect rather than a failing test, and for skipped or flaky checks without that proof. A check that once failed because of the run, or that a blocking finding names, still needs its repair, and at least one check must pass. Accepted risk: nobody is asked to look at an old failure before the run closes.

Recheck after Review, UX, tests or hooks modify the candidate. Reuse evidence only for a proven identical input set per check. Include environment, assertions, fixtures and acceptance mapping. Changed tests invalidate the affected proof even with identical application source. A new UI fix requires review of the delta and affected verification. An unrelated generated release note can be excluded only by a documented scope rule. Unknown impact requires fresh verification. A post-commit mismatch blocks verified status and records the discrepancy without rewriting history.

## 6. Improvements

### 6.1 Evidence and scoring

Build both reviewers' inputs from the same snapshots and chronological evidence. Supply original requirements, relevant decisions, all unresolved findings, negative verdicts, final proof, dependency dispositions and candidate identities. Group by criterion across the entire task. Preserve middle passes and note tails. Parse full redacted notes for legacy signals with source offsets. Prefer structured events. Do not truncate to the first 600 or 1,000 characters. Bound model input by splitting on criteria with stable chunk IDs and a coverage manifest. Missing chunks stay visibly incomplete. Apply existing call budgets, bounded retries, timeouts and redaction. No agent tools or external fetches in background review.

Reconcile each actual criterion as **met** with specific valid proof, **missed** with contrary evidence, or **unverified** with a named missing item. Validate all citations against supplied evidence and candidate. Reject invented IDs, mismatched quotes and unsupported positive claims. A filename or generic warning must never increase the denominator. Track missing source coverage independently. A delivery is missed if any required criterion is missed, met only with complete nonempty coverage and all applicable criteria met, otherwise unverified. Distinguish confirmed defects, insufficient evidence, unavailable requirements, owner deferral and reviewer failure.

Show requirement coverage, delivery counts and their denominators alongside accuracy. Exclude mixed runs from individual team comparisons, retain task learning and attribute each contribution to its actual team revision. Exclude eval and benchmark runs from ordinary observations. Keep owner corrections, historical assessments and methodology versions. Mark incomplete historical records as such. Never reconstruct earlier requirements from today's files. Reassessment creates a new version with a reason and does not rewrite an original score. Report assessment failures and missing evidence even when no model is configured.

### 6.2 Workflow learning

Record signals for every eligible run, including stopped predecessors. Run final delivery scoring only on a delivered result. Keep obsolete revisions as historical evidence. Match signals across revisions by workflow lineage and affected behaviour. Compare prompts to the current definition before proposing changes. Never target a superseded prompt or silently apply an old proposal.

Prioritise a single confirmed escaped defect, unresolved high risk, missing critical proof, accepted limit with open work, contradicted completion or missed required review without waiting for a batch. Coalesce related signals by task, candidate and root cause. Keep ordinary five-run or recurrent-signal batching. A productive loop that catches a different defect is positive evidence. Count repeated unchanged work separately. Respect the two existing budget lanes. Budget exhaustion leaves a visible pending job with reason and next eligibility. Deduplicate on retries. Expose scheduled, deferred, running, failed, assessed with no proposal, and proposal produced. No flag must never be displayed as a successful assessment.

Proposals identify source revisions, exact behaviour, evidence, counterevidence, failure mechanism, proposed change, regression case, intended metric and harm guard. Distinguish an issue in a workflow brief, runner enforcement, reviewer rubric or dependency setup. Group duplicate proposals and show when a later revision already addresses the problem. Preserve owner approval and current trial policy. No automatic edit, re-run of paid history or adoption.

### 6.3 Learn from subsequent findings

A later Review only report, bug fix or owner-recorded finding may identify a regression in an earlier delivery. Match by explicit task/run reference or verified repository ancestry and affected change. Offer plausible matches with reasons. Require owner confirmation of the origin and evidence that the issue existed on the original candidate before scoring an escape. Separate post-delivery changes, duplicate reports, explicitly deferred risks and unrelated defects. Allow rejection, correction or retraction with history. No inferred attribution to whichever team ran last.

For each confirmed escape show what failed, introduction phase if known, where the risk was seen or missed, why it passed, affected check and proposed prevention. Unknown causes stay unknown. Trigger workflow review, append a revised assessment and update the affected aggregates once. Preserve the original verdict and time of discovery. Retractions reverse derived effects and mark dependent proposals for reconsideration. Measure confirmed escapes per distinct delivery by severity and observation window, detection delay and repeat causes alongside cost, elapsed time, false alarms and coverage. Compare equally mature cohorts and display sample sizes.

### 6.4 Benchmark the checkers

Use independent labelled cases with expected signals, check IDs and evidence, separate from proposal examples. Add paired synthetic good and bad cases for §9. Cover trustworthy success, actual miss and genuinely insufficient proof. Preserve the existing workflow classification vocabulary and score delivery verdicts separately. A clean pass must be achievable. Include cases where the defect is absent from all inputs. The correct result there is uncertainty about missing proof, never an invented diagnosis.

Run current and candidate reviewers on the same frozen cases, model settings and evidence. Show per-case differences, false alarms, missed defects, unsupported passes, abstentions, precision and recall with counts. A missing denominator is unavailable. Require independent labels covering all evaluated classes, no training overlap, zero false passes for critical misses, no loss of previously detected critical cases, no regression on clean controls, and an improvement on the targeted failure before recommending adoption. A tie or insufficient evidence is inconclusive. Bind results to corpus, rubric, model, settings and input versions. Changes invalidate prior qualification. Keep owner adoption explicit. Local tests use deterministic reviewer responses. Real model evaluation remains a separately initiated action under existing permissions and budgets.

## 7. What the owner sees

- **Run workflow** shows source scope, dependency evidence and decisions inline before Run. Example wording is “The selected checkout has a mock. The consumer schema is missing. This affects saved reports.” Show the exact check, proposed action and consequence. Retain edited fields after a rejected launch. Make stale previews obvious.
- **Task view** shows current review scope, last verified candidate, original versus accepted scope, outstanding findings, decisions and specific blockers. Open the relevant requirement, step, attempt and evidence. Route actionable work to its existing step. Show why reuse was permitted or refused.
- **Improvements → Workflows** shows whether a run was assessed, waiting, ineligible with a reason or failed. Group by task across revisions with drill-down to each run. Show evidence behind a proposal, link later findings, confirm or retract attribution and compare benchmark results. Distinguish no review from no findings.
- **Improvements → Teams** separates missing requirements, missing verification and demonstrated failures. Show the numerator, denominator, exclusions, policy version and as-assessed versus revised scores. Explain why a mixed run does not affect a team ranking.
- Use the existing designs, readable narrow screens, keyboard navigation, focus restoration, text status independent of colour, safe rendering and explicit empty, loading, error, conflict and success states. Never expose private paths or raw notes in cross-project summaries.

## 8. Persistence and service contract

### 8.1 Storage and validation

Add the three proposed tables in the [schema](../schemas/schema.dbml). Use versioned JSON bodies for §4 records, UTC timestamps, UUID identities, SHA-256 digests, positive monotonic ordinals, sequences and revisions. Deduplicate identical writes by operation identity. Reject conflicting replays. Enforce run ownership of snapshots, distinct source and origin runs, authorised project scope, optimistic revisions and atomic event plus projection updates. Persist the selected preview as the first snapshot on successful launch. Cancelled previews create no delivery. Resume from the last committed event after restart.

Validate every field at request ingestion, file parsing, agent ingestion, construction and database hydration, including nested arrays, enum membership, reference consistency, size, nullability and string format. Explicitly model unknowns and omissions. Fail with the field and safe record identity. Never coerce invalid evidence into success. Owner-only decisions require trusted provenance. Bind proof to the expected run, step, iteration and candidate. Reject stale or forged evidence. Scope reads to existing workspace authorisation and enforce current deletion and retention rules for linked evidence, projections and exports. Leave a visible evidence gap when a reference expires. Do not silently discard corrupt rows.

### 8.2 Proposed HTTP surface

Relative to `/api/pipelines`. Reuse existing start, decision, proposal, holdout and evaluation services. These additive resource views avoid changing strict released run and phone response shapes.

| Method and resource | Contract | Success |
|---|---|---|
| POST `/runs/preflight` | Existing launch intent, draft decisions and paging. Return digest, readiness, pending count and dependency page. Stateless recomputation. | 200 |
| POST `/runs` | Add optional reviewed preflight digest and named decisions. Revalidate and bind server-side. Existing clients with clear preflight work unchanged. If a decision is required return actionable 409 with preview reference, no dispatch. | 201 or 200 replay |
| GET `/runs/:id/quality` | Scope, candidate, verdicts, blocker counts, review status, reason, policy and evidence revision. | 200 |
| GET `/runs/:id/quality/records` | Paged checks, findings, decisions and evidence across authorised linked runs. | 200 |
| GET `/improvements/quality` | Paged delivery summaries with workflow review state, coverage, scores and confirmed link counts. | 200 |
| POST `/improvements/quality/links` | Propose, confirm, reject or retract a link with reason, proof reference, operation ID and expected revision. | 201 or 200 replay |
| GET `/improvements/quality/links` | Paged link history and disposition. | 200 |
| GET `/improvements/quality/benchmarks` | Paged case results for an authorised evaluation, including rubric versions, expected and observed labels. | 200 |

Preflight dependencies filter by criticality and availability, sort by dependency ID. Records filter by kind, check ID and status, sort by sequence within run or creation time across runs. Summaries filter by workflow, revision, task and verdict, sort by completion time. Links filter by source, origin and status, sort by creation time. Benchmarks filter by evaluation and class, sort by case ID. Use an allow-list, zero-based `page`, `size` 1–100 default 20, `sort=field,asc|desc` and ID tiebreaker. Return `data` and `page` with currentPage, size, totalElements, totalPages and hasNextPage. Readiness always spans all pages.

All operations enforce existing access checks. Use shared RFC 9457 problems with type, title, detail, instance, timestamp, status, error, message, path and traceId. All 400 responses list every invalid field in errors. Return 404 for missing references, 409 for stale or conflicting actions, 500 for internal failure and 503 for unavailable dependencies. Log field names and traceId once without values. Validate replay identity before rechecking mutable launch state for an already accepted request. Apply global API standards and update the project mapping. No new synchronous model call. Use existing bounded host access with explicit timeout and circuit breaker for external dependencies. Exercise unavailable and recovered states.

## 9. Local acceptance cases

Use invented repositories, deterministic model outputs, controlled clocks, disposable SQLite, local Git fixtures and the real controller and UI. No live service, paid call, external checkout, credentials or production data required. Each case needs a positive control and a negative assertion. Prove a failure is detected before implementing the corresponding behaviour.

| ID | Exercise | Required observation |
|---|---|---|
| A01 | Known missing consumer contract, fake present, autonomous mode on, dependency on page two | Before any run or setup the owner sees the affected checks. Unanswered, cancelled, stale and concurrent submissions cannot launch twice or silently proceed. Verify each §3 choice, including unchanged reuse and a changed decision. |
| A02 | Markdown task references real local acceptance text. Split work across two runs, revisions and teams. Generate a plan mid-run. | Stable check IDs and original base survive. Omission, newly critical dependency, path escape, stale evidence and malformed stored records are visible. No filename becomes a criterion. |
| A03 | Early phase, last unticked phase, unphased fix and late reopen | Incremental scope becomes fresh whole-change scope in time. Record first judgement before earlier conclusions. Verify ordering in the actual composed prompt and session lifecycle. A clean run adds zero stages and zero extra rounds. |
| A04 | Producer adds a report beside actions. A liberal mock accepts both. A pinned local consumer rejects the extra field. | Actions-only control passes. Incompatible payload blocks. Aligned producer and consumer complete a local round trip. A missing contract is identified before launch. |
| A05 | The sole supporter switches options after an initial assessment. Also try explicit withdrawal, a remaining independent supporter and no change. | Reviewer challenges historical support. The test catches action without valid current support and accepts the justified controls. |
| A06 | Manual choice fails before storage, then retries. Repeat after storage and after a catalogue edit. | Distinguish both paths. Detect silent substitution of defaults and verify retained selection, pinned permitted revision or explicit refusal. |
| A07 | Disabled feature with 4,999, 5,000 and 5,001 entries. Repeat in enabled modes. | Catch loading or rejecting an irrelevant catalogue when disabled. Preserve intended enabled limits. |
| A08 | Green suite plus an open high finding, latest negative Test, unresolved limit acceptance, stale UX evidence, baseline failure or owner deferral | Enforce §5.4 on direct close and Commit, including recovery. Repair clears only its named finding. List a test failure proved on the base without counting it as a pass. Reuse identical verified inputs and refuse changed assertions, dependencies, environment or unknown identity. |
| A09 | All eight workflows, renamed role, edited copy, old source link, in-flight snapshot and legacy client | Correct closing responsibility, update preview, permissions, compatibility and budget. Review only reports defects without fixing them. Planning remains documentation-only. |
| A10 | Large middle note, contradictory tail, stopped predecessor, obsolete revision, first run on a new revision, unavailable reviewer | Keep decisive evidence. An urgent signal reaches review without waiting for five. No duplicate job, proposal or lost historical attribution. Show delay or failure. |
| A11 | Complete success, demonstrated miss, genuine unknown, mixed team, missing document and historical reassessment | Correct verdicts and denominators. Fully verified work can score met. No generic outstanding criterion. Missing or stale evidence cannot improve accuracy. Original score remains traceable. |
| A12 | Later review and bug fix report one defect twice. Include ambiguous origin, intervening regression, owner correction and retraction. | No automatic blame. Confirm once, revise signals and metrics once, retain both sources, reverse on retraction. |
| A13 | Frozen good/bad pairs for A04–A07 plus unknowns, limit case, leakage, stale rubric and ties | Independent comparison reports reproducible counts. A reviewer that always says unknown cannot qualify. No paid call or automatic adoption. |
| A14 | Full local journey, two repository fixtures, restart, failed write, permission denial and forged agent decision | No partial launch or partial verdict. Owner can inspect, resolve, verify and trace the result on desktop and narrow screens. All changed API and released-client checks pass. |

## 10. Rollout and limits

Ship readers and compatible clients before enforcing new server requirements. Preserve the historical record. Offer explicit workflow updates with a diff. No automatic changes to installed definitions, prior runs, scores or pending proposals. For old runs show only what existing evidence proves. Never fabricate missing historical documents. Rollback keeps snapshots and previous definitions readable and pauses incompatible work visibly. No destructive downgrade.

The [earlier Improvement Loop draft](2026-11-21-234207-improvement-loop-spec.md) describes broader trial, scheduling and adoption work. This specification owns evidence, eligibility for urgent review and checker benchmarks. Preserve any implemented trial and budget rules. Do not require merging another branch or implementing unrelated trials. Coordinate template versions with [workflow sharing](2026-11-24-150552-workflow-sharing-and-updates-spec.md) and [loop budgets](2026-12-13-213000-plan-sized-loop-budgets-spec.md). Measure before and after on comparable tasks. A smaller unverified count alone does not demonstrate better software.
