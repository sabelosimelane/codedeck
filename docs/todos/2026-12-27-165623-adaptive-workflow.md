# Adaptive Workflow

**Spec**: `docs/specifications/2026-12-27-165623-adaptive-workflow-spec.md`
**Plan**: `docs/plans/2026-12-27-165623-adaptive-workflow-design.md`
**Status**: Complete
**Last completed**: Phase 9: Verify and expose all four scenarios together
**Created**: 2026-12-27

[Read the contract](../specifications/2026-12-27-165623-adaptive-workflow-spec.md) · [Design decisions and test examples](../plans/2026-12-27-165623-adaptive-workflow-design.md)

### Working agreement for every phase

Work only inside CodeDeck. Preserve saved workflows and in-flight work. Start with an observable failing assertion for every rule and guard before changing behaviour. Test every field on ingestion, construction and read. Keep pure decisions independent of I/O. Follow with integration tests against temporary Git repositories, real disposable SQLite stores, controlled clocks, local HTTP clients and scripted CLI sessions. Use invented identities and fixtures. No provider account, owner action, sibling checkout, production call or waiting for calendar time is required.

Use Node 22 and one Vitest worker. Run focused cases in the relevant workspace with `npx vitest run --maxWorkers=1 <test-filter>` and narrow with `-t`. Each phase below names a suggested filter for its new cases. At each closure record the red assertion, green command, observed counts, affected scope and exclusions. Reuse matching evidence on unchanged inputs. Investigate after three consecutive failures in the same area. Check API compatibility and new audit entries in the phase that introduces them. Reserve full local regression for Phase 9.

## Phase 1: Measure one objective across retries and repairs

> **Inputs:** Scripted intake, work and evaluation events, linked attempts and owner outcomes.
> **Outputs:** An objective-level performance view with auditable role totals and coverage.
> **Closed when:** A01–A02 pass on the local journal before any staffing policy is evaluated.

- [x] Write red pure tests for fixed cohort membership, distinct outcomes, interval overlap, duplicate receipts, failed attempts, missing fields, cache and reasoning subsets, null costs, zero denominator and exact UTC boundaries (Spec §10.1 and §10.2).
- [x] Open a stable objective at intake. Capture versioned scope and ordered, deduplicated execution evidence. Link retries, attempts, handoffs, agents, setup and subsequent corrections without double charging a shared turn (Spec §3 and §10.1).
- [x] Add the owner acceptance and withdrawal action, revision checks and a minimal result view with verified, accepted and reopened outcomes separate. Make it optional for execution (Spec §9.1–§9.3 and §10.1).
- [x] Exercise local HTTP, SQLite and controlled adapter receipts through crash, replay, missing counters, late evidence and retraction. Assert 15 agent-minutes per accepted objective in the worked case and incomplete coverage when an interval is missing (Spec §12 A01–A02).
- [x] Run targeted server and client cases under `adaptive-accounting`. Verify counts and data gaps through the UI and reconcile to the original events after reload (Spec §10.2 and §13).

## Phase 2: Run each request type with one member

> **Inputs:** A request, optional attachments or todo, saved profile and available independent verifier.
> **Outputs:** A locally selectable test definition with a single-member path from preview to independent verification.
> **Closed when:** A03–A04 pass using the same definition and every original item is accounted for.

- [x] Write red pure tests for request intent, file identity, repeated report text, source anchors, first open phase, completion without open tasks, stale preview and invalid profile fields (Spec §1.1, §3 and §4.1).
- [x] Bind the workflow to existing launch, profile, scope and permission checks. Freeze decisions and original obligations. Make duplicate starts idempotent and show capability failures before dispatch (Spec §1.2, §4.1 and §9.2).
- [x] Deliver a small edit, a diagnosis-only report, a grouped defect list and a phased feature with one initial peer. Fold obligatory split bookkeeping into its normal turn. Use the existing independent verification path. Preserve original order and prevent premature phase advancement (Spec §2, §4.1 and §8.1).
- [x] Exercise local picker, HTTP, isolated worktree, SQLite and scripted terminal via `adaptive-intake`. Include a hidden internal plan, an attachment changed after preview, no extra planner, no product write for diagnosis and an unchanged legacy run (Spec §12 A03–A04 and §13).

## Phase 3: Recruit only for independent work that benefits

> **Inputs:** Pinned limits, original obligations, ready work, active reservations and time estimates.
> **Outputs:** A bounded peer assignment, wake or reasoned refusal, with merged output and recorded effort.
> **Closed when:** A05–A06 pass including useful recruitment and justified non-recruitment.

- [x] Write red pure tests for dependency cycles, uncovered tasks, path conflicts, no gain, a positive gain, unknown basis, invalid durations, idle-peer precedence, deterministic ties and every resource boundary (Spec §4.2 and §5).
- [x] Validate complete coverage, named outputs, expected benefit and stopping conditions. Attach related discoveries to existing owners. Record the projected finish with and without the new peer and the actual decision (Spec §3, §4.2 and §5.1).
- [x] Reserve claim and capacity atomically. Wake a suitable member, recruit or refuse. Release safely on retirement. Integrate isolated work in sequence and preserve all original dispositions (Spec §5.1–§5.2 and §10.2).
- [x] Run `adaptive-staffing` integration cases in Crew and server with simultaneous last-slot requests, a failed process start, restart and two non-overlapping commits. Prove parallel work really runs, both changes land, duplicate starts do not occur and the small case stays solo (Spec §12 A05–A06).
- [x] Check the adapter contract and run `npm run check:crew` from the repository root. Demonstrate that standalone configuration and older run protocols are unaffected (Spec §2 and §13).

## Phase 4: Stop redundant investigations and reuse valid proof

> **Inputs:** Current claims, symptom coverage, competing hypotheses, existing receipts and live process identities.
> **Outputs:** Scoped cancellation, retained findings, shared checks and explicit reasons for reruns.
> **Closed when:** A07–A08 pass under delayed results, changed inputs and restart.

- [x] Write red pure tests for duplicate operations under changed wording, overlapping writes, distinct hypotheses, falsifiers, controls, contradictory evidence, partial explanation and proof invalidation dimensions (Spec §4.2 and §6).
- [x] Bind each read-only investigation to symptoms, predicted evidence and a stop condition. Publish findings once. Cancel redundant queued work and revoke live claims in the same transaction as cause confirmation (Spec §6.1–§6.2).
- [x] Dispatch immediate targeted stops. Restore pending stops after restart. Fence late edits and merges, preserve useful findings and account for post-stop effort. Keep unexplained symptoms and necessary controls live (Spec §6.2 and §10.2).
- [x] Share in-flight checks and reuse valid receipts only after checking authority and all material inputs. Record dependency comparisons, invalidation and intentional independent reruns (Spec §6.3 and §8.4).
- [x] Run `adaptive-reuse` integration cases across isolated worktrees, both journals and a controllable process. Prove one focused invocation for identical requests, retest after a shared dependency changes, no stale verdict and no signal to a replacement worker (Spec §12 A07–A08).

## Phase 5: Bound repairs and escalate only blocked work

> **Inputs:** Canonical failing rules, attempts, alias history, budgets and the dependency graph.
> **Outputs:** One recovery route per unresolved rule, one specialist opportunity and a scoped owner decision.
> **Closed when:** A09–A10 pass, including a free worker finishing an independent item during a hold.

- [x] Write red pure tests for credited progress, unchanged attempts, new conditions, rule aliases, renamed work, repeated callbacks, grant pre-emption and transitive dependency holds (Spec §7.1–§7.3).
- [x] Preserve issue identity, original risk and all controls as work splits, moves or resumes. Route one original-owner repair, require a changed diagnosis and approach, then grant exactly one fresh specialist attempt. Exclude the specialist from verification (Spec §7.2 and §8.1).
- [x] Reconcile existing design-review evidence, phase ceilings, maintenance guards, active time and owner grants. Prevent a workflow and an internal repair from consuming separate opportunities for the same failure (Spec §7.2–§7.3).
- [x] Expose the scoped blocker and owner answer through the live task. Apply the answer once to the named generation, resume only eligible work and preserve the hold across restart. Keep an explicit global Stop authoritative (Spec §7.3 and §9.1–§9.3).
- [x] Run `adaptive-recovery` through local HTTP, SQLite, scripted agents and a controlled clock. Hold A and dependant B, complete independent C, then race duplicate answers and a late specialist result. Confirm no fourth automatic repair and no false completion (Spec §12 A09–A10).

## Phase 6: Independently verify behaviour and add gap tests

> **Inputs:** Integrated candidate, original obligations, permitted test paths and sealed prior conclusions.
> **Outputs:** A recorded first judgement, reconciled proof, retained tests and a verdict or focused repair.
> **Closed when:** A11–A13 pass including the mixed test/product edit rejection and final integrated proof.

- [x] Write red pure tests for verifier eligibility, evidence disclosure order, canonical test paths, mixed or indirect writes, stale fingerprints, case ownership, risk retention and approval conditions (Spec §8.1–§8.4).
- [x] Give the verifier an isolated original-scope view. Lock its initial assessment before revealing prior conclusions. Preserve independent cases, phase boundaries and whole-feature checks (Spec §8.1).
- [x] Permit test-only additions and authorised corrections through a protected patch handoff. Reject unsafe changes atomically. Bind legitimate tests to the candidate and retain failing regressions through the Crew repair (Spec §8.2).
- [x] Classify behavioural, test, evidence, environment, scope and baseline failures. Issue only demonstrated product repairs with a stable rule, executable cases, a control and a held-out challenge. Reconcile the original result explicitly (Spec §8.3 and §7.2).
- [x] Require current integrated proof and check the candidate again during closure. Run `adaptive-verification` against scripted sessions, local repositories and SQLite. Include mock disagreement, the lost healthy delivery, an uncovered last-page report, a forged verdict and a merge during final verification (Spec §8.4 and §12 A11–A13).

## Phase 7: Make live decisions, effort and blockers visible

> **Inputs:** Authorised journal projections, measurements, current actions and previous decisions.
> **Outputs:** Live work breakdown, independent proof and comparable performance views.
> **Closed when:** A14 passes with a keyboard, narrow viewport, failed refresh and reconnect.

- [x] Write red pure tests for projection order, invalid identities, role totals, missing coverage, snapshot paging, filters, stable ties, stale actions and revised outcomes (Spec §3, §9 and §10).
- [x] Implement the adaptive summary and paged records with scoped authorisation, stable snapshot sequence, safe error details and recovery. Preserve existing quality, Crew and performance response shapes (Spec §9.2–§9.3).
- [x] Show original obligations, active agents, decisions, estimated benefit, stop lag, independent progress, scoped holds and evidence. Connect to the existing answer, acceptance and performance actions without adding duplicate controls (Spec §9.1 and §10.2).
- [x] Run `adaptive-visibility` against local HTTP and SQLite, then the local browser fixture at desktop and narrow widths. Check focus, pagination while work changes, duplicate answers, lost response, incomplete usage and recovery. Build the client with `npm run build` from `client` (Spec §12 A14 and §13).

## Phase 8: Corroborate and trial permanent improvements

> **Inputs:** A measured issue, precise proposal, saved trusted profiles, independent evidence and existing trial budgets.
> **Outputs:** A supported or withheld proposal, owner-controlled trial, adoption history and rollback.
> **Closed when:** A15–A16 pass without a live provider or any automatic adoption.

- [x] Write red pure tests for pool revision and bounds, aliases, stale and duplicate profiles, proposer exclusion, different-model preference, same-model eligibility, disagreement, changed evidence and harmful or inconclusive comparisons (Spec §11.1–§11.2).
- [x] Add the owner-managed trusted pool and read-only corroboration detail. Preserve unrelated settings and pending pauses. Show reason, both assessments and evidence references in Improvements (Spec §9.1–§9.3 and §11.1).
- [x] Deduplicate concrete proposals. Schedule one independent assessment against pinned evidence with a fresh session. Keep unsupported or unavailable reviews pending or withheld as appropriate. Refuse repeated solicitation after disagreement (Spec §11.1).
- [x] Enforce corroboration, controlled comparison and explicit owner decisions across all adoption paths. Reject stale or bypassed decisions, monitor adopted revisions and support explicit rollback without changing live run snapshots (Spec §11.1).
- [x] Exercise `adaptive-learning` with SQLite, local HTTP, a scripted reviewer, paired fake trials and a simulated owner. Test lost acknowledgements, reviewer outage during delivery, trust revocation, simultaneous adoption and rollback. Verify no calls for routine completion and no untrusted substitution (Spec §12 A15–A16 and §13).

## Phase 9: Verify and expose all four scenarios together

> **Inputs:** The assembled opt-in workflow, existing workflows and released client contracts.
> **Outputs:** Complete local regression evidence, updated user documentation and one selectable workflow.
> **Closed when:** A01–A17 pass locally with quality, isolation and compatibility controls intact.

**Release gate for trial execution.** The existing workflow executor must pin both the original case obligations and independent staffing for Adaptive arms. The Phase 8 scripted ledger evidence does not cover this integration. Keep the opt-in release blocked until the production executor can reproduce the two policies locally.

- [x] Establish a red release-readiness case for a missing capability. Exercise pure decision replay for every phase with an invalid event, stale revision or failed prerequisite. Use the unchanged policy to exercise positive and negative controls (Spec §1.2, §12 A01–A17 and §13).
- [x] Run the four local end-to-end journeys through real CodeDeck entry points with temporary Git, SQLite, isolated services and scripted agents. Confirm one-owner quick work, parallel diagnosis and cancellation, complete grouped defect coverage and phased whole-feature verification (Spec §1.1 and §12 A17).
- [x] Replay legacy run and client fixtures. Test upgrade, interrupted launch, delayed cancellation, partial escalation, lost owner response, restart and mixed work/evaluation history. Verify strict role separation, no extra billing events and no persistent strategy change without the approval chain (Spec §2, §7–§11 and §13).
- [x] Complete the workflow audit register and premise tests for every new command, event, refusal and forbidden side effect. Run `node scripts/workflow-audit.mjs --check`, `npm run test:premises`, `npm run audit:workflow`, `npm run check:crew` and `npm run check:catches` from the root, reusing identical receipts where the command coverage matches (Spec §12 A17 and §13).
- [x] Run the final local regression sequentially with `npx vitest run --maxWorkers=1` in each of `crew`, `server` and `client`. Run the local Docker checks in `crew` with `npm run test:docker` using one worker, the client build and the affected local browser cases. Record skips and infrastructure gaps separately. No external service or paid evaluation is a gate (Spec §12 and §13).
- [x] Review the complete diff and evidence. Document launch, scoped recovery, cost interpretation, trusted review, rollback and API standards. Publish the new definition in the local picker only with every safeguard present. Verify prior defaults and in-flight runs are unchanged and all test processes have stopped (Spec §1.2, §9–§11 and §13).

## Session notes

Record the phase, observable red and green evidence, relevant local checks, remaining scope and any unresolved risk after each session. Keep status and last completed phase aligned with verified results.

### Phase 1 (2026-12-27)

Built by a Crew. Green on the merged tree with Node 22 and one worker: server `adaptive-accounting` 291 tests in 9 files, crew 30, client 90 in 4 files, the Chrome journey at 1280 and 390 px, the client build, `check:catches`, `check:crew` and `workflow-audit.mjs --check`. The red assertions were seen by the members while building. The main ones: the pure module did not exist, then 80 assertions failed against inert exports. Member turns had no closing event (13 cases). A valid acceptance answered 400. A late receipt or an acceptance paid for a second team assessment.

Not run: the full server, crew and client suites, `test:premises`, `audit:workflow`, Docker checks, and any real agent or provider.

**Repairs asked for by Verify:** none, there is no Verify note yet.

**Defects found and fixed while building**

- The acceptance route received no body, because `server/index.js` skips the global JSON parser for `/api/pipelines`. The objectives router parses its own body after the owner check. A new router mounted there needs the same.
- The team assessment signature counted accounting records. It now leaves the three objective kinds out.
- Opening the journal prepared a query on columns that partial test tables lack. It selects the whole row now.
- A turn's role can be known only when it closes. The closed receipt decides it, under the same `sourceId`.
- The run panel said "Not recorded" for tokens that were partly observed. Only a null sum says that now.

**Decisions**

- Accounting is opt-in per run through the start field `objective: {version: 'objective-v1', continuesRunId}`. Older builds report unknown journal kinds as corrupt, so ordinary runs write none.
- No new tables. The quality journal holds three new kinds: `objective`, `measurement` and `acceptance`.
- Owner acceptance is optional. Unknown does not disqualify a verified objective, a withdrawal does.
- `GET /api/pipelines/improvements/objectives` was added to the specification's endpoints, because the ratio spans several runs.

**What Phase 2 needs to know**

- No screen starts a measured objective yet. The start field is reachable only through `POST /api/pipelines/runs`. The Adaptive definition has to send it, or its runs are not counted.
- `ready` and `held` are null, and the record kinds `work`, `hold` and `hypothesis` are valid but empty, until the phases that produce them.

**Open risks**

- The owner check on acceptance reads only `Origin` and `Sec-Fetch-Site`, as the existing quality dispositions do. A local program can forge both, so it does not prove that the owner decided.
- The Crew program reports no cache or reasoning counters, and host steps report no tokens or cost. Real runs therefore show token coverage as incomplete. The time ratio is not affected.
- The new audit rows have no fault probe.

### Phase 2 (2026-12-27)

Built by a Crew. Green on the merged tree with Node 22 and one worker: server `adaptive-intake` 318 tests in 9 files, crew 68 in 2, client 145 in 4, the Chrome journey at 1280 and 390 px, the client build, `check:catches`, `check:crew`, `workflow-audit.mjs --check` (114 premises) and its own 18 tests. The members saw the red assertions while building: the intake module did not exist, 36 of 43 API tests failed against the old route, 11 crew cases failed because the program refused `--policy`, and 40 dialog tests failed without Adaptive handling.

Not run: the full server, crew and client suites, `test:premises`, `audit:workflow`, Docker checks, and any real agent or provider.

**Repairs asked for by Verify:** none, there is no Verify note yet.

**Defects found and fixed while building**

- The run's own notes plan (`plan.md`) was read as its progress file, so a resumed run built phases nobody asked for. An adaptive run now reads its pinned file or none, and its notes README no longer asks for that plan.
- The intent came from the first word of the request. It is now read from every clause.
- Text beside a list was dropped, and an obligation was cut at 1000 characters. All of the request's text is now pinned, split over several obligations when long (`BUG-1`, `BUG-1#2`).
- A diagnosis was not checked for changes when its last step runs once. Every agent step is checked now, also after a restart.
- The browser stage closed its database while a run was still starting. It waits for the runs now.

**Decisions**

- The definition is a local test definition. It is in no template list and startup never saves it. Only `installAdaptiveTestDefinition` saves it, until Phase 9 publishes it.
  *Corrected 2026-12-28: Phase 9 published it. The picker offers it, startup still never saves it.*
- Everything a run is held to is pinned as `definition.adaptive`. The engine writes it to `obligations.json` in the run notes before each step and names its SHA-256 in the guidance. There is no new table or column.
- Start needs the digest of a current preview and always opens a measured objective.
- A diagnosis is refused while any file differs from the run's base, committed or not. It gets one unit per obligation even with a todo, because ticking a task would change a file.
- With a phased todo the units are the tasks of its first open phase only.

**What Phase 3 needs to know**

- The saved profile must use `self` staffing. Phase 3 replaced the refusal to recruit by admission.
- The profile's limits are pinned in `definition.adaptive.profile.limits`. The crew program keeps the profile of its first round for later rounds and restarts.
- The planner receives its first buildable piece in the transaction that stores the plan. Claims go in plan order, and a piece whose `depends_on` or `merge_after` is not merged cannot be held.
- With a phased todo, obligations from the request text or an attachment have `phase: null` and are not units. They are in `obligations.json`, but coverage on the board does not account for them.
- After changing an operation in a scanned file, run `node scripts/workflow-audit.mjs --check` on the merged tree. Each piece can pass alone while the merged tree does not.

**Open risks**

- The intent is read by rules, not by a model. "Why do users add rows, remove rows and rename them?" is read as deliver, "Why is Save first? Please have it moved." as diagnose. The preview shows the intent before Start.
- Only `.md` and `.txt` attachments are read, and only their list items become obligations. Prose in an attachment does not. Ticked items of an attached list are pinned too. Only a repository path gives a todo its phases, an attached todo does not.
- A greeting beside a list becomes an obligation. The `critical` mark is read per part of a split obligation.
- The host journeys script the developer terminal and the profile answer. The crew program's own rounds are tested in `crew/`, so no test runs both together.
- The new audit rows have no fault probe.

### Phase 3 (2026-12-27)

Built by a Crew. Green on the merged tree with Node 22 and one worker: crew `adaptive-staffing` and `adaptive-intake` 376 tests in 10 files, server `adaptive-staffing crew-performance check-crew-boundary` 386 in 3, server `adaptive-intake adaptive-accounting` 609 in 18, the client build, `check:crew`, `check:catches`, `workflow-audit.mjs --check` (126 premises) and its own 18 tests. The members saw the red assertions while building: the admission module did not exist, then 91 assertions failed against empty exports. 17 of 21 acceptance cases failed because `crew recruit` took no `--estimate`. 6 of 7 running rounds failed because recruiting was refused. The server cases failed on the missing `staffing` reader.

Not run: the full server, crew and client suites, `test:premises`, `audit:workflow`, Docker checks, and any real agent or provider.

**Repairs asked for by Verify:** none, there is no Verify note yet.

**Defects found and fixed while building**

- The estimate's output and stop condition were stored but never reached the peer. The first message of a reservation names them now.
- Work attached to an existing piece lost its units and paths. They are named in the goal of an open piece or in the message to its holder. The piece's own paths are not widened: `crew piece amend` does that.
- A repeated request kept promising a peer that had failed to start or was released. `next` says now that the reservation has ended.
- A dangling link could leave the checkout through another link and `..`, and links that branch could take exponential time. Both are refused now.

**Decisions**

- An adaptive round begins with one member. `crew recruit` needs a piece and an estimate, and the board alone decides: `wake`, `recruit` or `keep`, with a code.
- Admission, claim, capacity and the decision record are one immediate transaction. The piece belongs to the peer before its process starts.
- Decisions and outcomes are `staffing_decision` and `staffing_outcome` rows of the board's `events` table. There is no new table.
- A repeated request gets its first decision back and writes nothing. Only a `keep` is decided anew, when the board has changed. A request whose reservation has ended needs changed content.
- A peer that cannot be prepared is not tried a second time. Its piece opens again without counting as a release.
- A later round begins with one member again. The others are retired and their unmerged work is kept.
- Recruiting in fixed, self and paired rounds is unchanged, and an estimate is refused there.

**What Phase 4 needs to know**

- Duplicate work is recognised by a shared unit and an overlapping path (`relatedPiece`). The same operation on other paths or under another unit is not recognised yet, and there is no record of a hypothesis or a read-only investigation.
- `observeStaffing` in `board.js` writes the end of a reservation: merged, released or start_failed, once. A cancelled claim has to end there too, or its decision stays open.
- `canonicalPaths` is for comparing only. Never store or show its result.
- The board's transactions are immediate in an adaptive round. Reading staffing facts and writing the result belong in the same one.
- Scripted peers: `STANDIN_MODE=staffing` and `staffing-no-gain`. `crew/test-support/staffing.js` gives a board with socket, Git and the `crew` command.
- Adaptive runs find their setup commands in the repository, not in `crew.json`. A test that must break a start breaks `npm ci`.

**Open risks**

- An estimate is the word of the member who asks. Its form, sums, dependencies and freshness are checked, not its truth. The outcome records only how the reservation ended and after how long, not whether time was saved.
- Semantic independence is not checked: two pieces with separate paths can still depend on each other.
- When a token limit is set and any ended turn reported no token count, no peer is added.
- `codedeck-crew staffing` is read by the server adapter, but no HTTP route or screen shows it until Phase 7.
- The new audit rows have no fault probe.

### Phase 4 (2026-12-27)

Built by a Crew. Green on the merged tree with Node 22 and one worker: crew `adaptive-reuse adaptive-staffing adaptive-intake` 694 tests in 19 files, crew `processes repairs recovery stopping turns visible-turn command protocol-premises merge` 259 in 12, server `adaptive-reuse adaptive-staffing` 195 in 5, server `adaptive-intake adaptive-accounting test-protocol test-handoff candidate-manifest check-crew-boundary crew-performance crew-settings` 1052 in 24, the client build, `check:crew`, `check:catches`, `workflow-audit.mjs --check` (143 premises) and its own 18 tests. The members saw red assertions while building: the investigation, journal and page modules did not exist, the A07 and A08 cases failed on missing `crew` commands, and the fencing cases landed a revoked claim.

Not run: the full server, crew and client suites, `test:premises`, `audit:workflow`, Docker checks, the Chrome journeys (nothing in `client/` changed), and any real agent or provider.

**Repairs asked for by Verify:** none, there is no Verify note yet.

**Defects found and fixed while building**

- A dependency map was called complete where a check's inputs were in doubt, for example unfollowed mocks and snapshot files. It is `null` then, so other bytes run the check again (P61).
- A started process group was recorded only after `ps` had answered. A crew killed in between left a group nobody ended, and a missing `ps` failed the start. The record is written at once now and made exact when `ps` answers (P62, seven tests of `processes` and `repairs` were red).
- Cancelling a cause left pieces that depended on the cancelled one. They are cancelled with it.
- A focused check went on after its turn was stopped. It ends with the turn that started it.

**Decisions**

- An investigation is a piece that only reads. It locks no file and finishes no unit, and `crew finish` is refused for it. It ends through accepted evidence or `crew conclude`.
- Only a stable contrast on the same inputs, or a trace that rules out every live competitor, confirms a cause. A correlation or an assertion is stored and cancels nothing.
- Confirmation, cancellation, revoked claims and stop requests are one transaction. The stop is sent right after it. The slot stays blocked until the old turn has ended.
- The records are new kinds of rows in the board's `events` table. Verify's reuse decisions are the kind `reuse` in the quality journal, written only for adaptive runs with an objective. There is no new table, HTTP route or screen.
- A member's receipt never counts as Verify's proof. The purposes `final`, `independent` and `heldout` are refused by `crew test`.
- `crew investigate` is refused in a round that has declared `REPAIR_ISSUE` lines.

**What Phase 5 needs to know**

- A claim has a generation, the number of `claim` events of its piece. `landable(runId, pieceId, generation)` is the fence. A held or escalated piece can use the same one.
- A contradiction of a confirmed cause reopens what it had made redundant, with a higher generation and the old history.
- A cancelled piece has the status `dropped` and a `piece_cancelled` record. Its staffing decision ends as `cancelled`.
- `pendingStops` must be empty for a member before it gets a claim or a turn. `stopConfirmed` starts a new conversation for it.
- Phase 5 has to decide how investigations work in repair rounds, since they are refused there now.
- Scripted peers: `STANDIN_MODE=investigate`. `crew/test-support/reuse.js` gives a board with controllable checks, stops and restart.

**Open risks**

- `crew conclude --result refuted` closes the investigation but does not cancel pieces added with `--assumes` on it. Only accepted evidence does.
- Two hypotheses with other keys, probes and claims are taken as distinct, although they may mean the same.
- Many JavaScript checks get no dependency map, for example with `node:fs`, a computed import or `.jsx`. They run again after any other change.
- The pytest reader is tested on sample output only, because pytest is not installed here. A process that a test puts in a session of its own is not killed.
- The tokens of a stopped turn's tail are recorded as unknown unless the CLI gives two readings.
- Verify's record calls a plan-only or toolchain-only change `missing`, because nothing says which it was.
- When a killed group does not end within 10 seconds, the next start fails with its number. That failure at the end of a crew leaves its services up, and this is not tested.
- An older build reports the journal kind `reuse` as corrupt, like the three objective kinds.
- The new audit rows have no fault probe.

### Phase 5 (2026-12-27)

Resumed with the Phase 5 implementation and tests already in the working tree. Verified green on the merged tree with Node 22 and one worker: crew `adaptive-recovery` 200 tests in 7 files, crew `protocol-premises` 75 tests in 1 file (after adding `diagnose`, `unable`, `reconcile` and `recovery.answer`), server `adaptive-recovery` 154 tests in 7 files, client `RunHoldsPanel.test.jsx` 18 tests in 1 file, `client` build (`vite build` in 4.71s), `check:crew`, `check:catches` and `workflow-audit.mjs --check` (327 files, 58 events and commands, 148 premises, 105 critical).

Not run: the full server, crew and client suites, `test:premises`, `audit:workflow`, Docker checks, the Chrome journeys, and any real agent or provider.

**Repairs asked for by Verify:** none, there is no Verify note yet.

**Completed during resume**

- Added direct protocol-premise proofs for `diagnose`, `unable`, `reconcile` and `recovery.answer` in `crew/__tests__/protocol-premises.test.js`.
- Updated `docs/workflow-audit/mapping.json`, `crew.json`, `support.json`, regenerated `operations.json` and `register.md`, and confirmed `node scripts/workflow-audit.mjs --check` passes.

**What Phase 6 needs to know**

- Phase 5 adds the recovery ledger (`crew/src/recovery.js`, `crew/src/board/recovery.js`, `crew/src/board/recovery-records.js`), `crew/src/recovery-page.js`, `crew/src/recovery-answer.js`, `server/pipelines/adaptive-recovery.js`, `server/pipelines/recovery-relay.js` and `client/src/components/tasks/RunHoldsPanel.jsx`.
- Specialists are excluded from independent verification via `assertIndependentVerifier` in `server/pipelines/run-engine.js`.
- `workflow-audit.mjs --check` requires direct proofs in `crew/__tests__/protocol-premises.test.js` for every `command:*` added to `crew/src/service/protocol.js`.

**Open risks**

- The new Phase 5 audit rows (`adaptive-recovery-policy`, `adaptive-recovery-ledger`, `adaptive-recovery-holds`, `adaptive-recovery-handoff`, `adaptive-recovery-relay`) have no fault probe yet.
- Full regression and `audit:workflow` are deferred to Phase 9.
  *Corrected 2026-12-28: both ran in Phase 9, see the [release record](../reports/2026-12-28-adaptive-workflow-release.md).*

### Phase 6 (2026-12-27)

Added pure adaptive verification policy (`server/pipelines/adaptive-verification.js`), wired `checkVerifierEligibility` into `assertIndependentVerifier` in `server/pipelines/run-engine.js`, and registered `adaptive-verification-policy` in `docs/workflow-audit/support.json` (`operations.json` and `register.md` regenerated).

- **Red evidence**: `cd server && npx vitest run --maxWorkers=1 adaptive-verification.test.js` failed with `Cannot find module '../pipelines/adaptive-verification.js'`.
- **Green checks (Node v22.22.0, `--maxWorkers=1`)**:
  - `server/__tests__/adaptive-verification.test.js`: 27 passed
  - `server/__tests__/adaptive-verification-journey.test.js`: 3 passed (A11, A12, A13)
  - `server/__tests__/adaptive-recovery-engine.test.js`: 17 passed
  - `npm run check:catches`: 1382 files, no empty catch
  - `npm run check:crew`: no crossing between `crew/` and the application
  - `node scripts/workflow-audit.mjs --check`: 328 files, 58 events and commands, 149 premises (106 critical)
- **Not run**: full server/crew/client suites, `test:premises`, `audit:workflow`, Docker checks and client build (no client files changed).
- **Decisions**: Used owner name `'develop'` (not `'crew'`) in `classifyVerificationFailure` so `check-crew-boundary.mjs` rule B3 stays green and terminology matches `test-protocol.js` and `run-engine.js`.
- **Next**: Phase 7 — Make live decisions, effort and blockers visible (A14).

### Phase 7 (2026-12-27)

Added pure adaptive visibility helpers (`server/pipelines/adaptive-visibility.js`), wired `filterAndPageRecords` and `RECORD_KINDS`/`RECORD_STATES` into `server/routes/objectives.js`, extended `createObjectiveProjection` in `server/pipelines/objective-projection.js` with optional `readStaffing` and `readReuse` projections (preserving the exact existing `GET /runs/:id/adaptive` response shape), added `client/src/components/tasks/RunAdaptiveRecordsPanel.jsx` + `run-adaptive-records.css` to `TaskView.jsx` (snapshot-pinned `throughSeq` paging, kind filter, sort toggle, benefit estimates, stop lag, missing measurement fields, stale-refresh recovery, no duplicate accept/hold controls), and registered `adaptive-visibility-projection` in `docs/workflow-audit/support.json` (`operations.json` and `register.md` regenerated).

- **Red evidence**: `cd server && npx vitest run --maxWorkers=1 __tests__/adaptive-visibility.test.js` failed with `Cannot find module '../pipelines/adaptive-visibility.js'`.
- **Green checks (Node v22.22.0, `--maxWorkers=1`)**:
  - `server/__tests__/adaptive-visibility.test.js`: 11 passed
  - `server/__tests__/adaptive-accounting-api.test.js`: 62 passed
  - `client/src/components/tasks/__tests__/RunAdaptiveRecordsPanel.test.jsx`: 4 passed
  - `client/src/components/tasks/__tests__/TaskView.test.jsx`: 74 passed
  - `client` build (`npm run build`): built in 4.60s
  - `npm run check:catches`: 1386 files, no empty catch
  - `npm run check:crew`: no crossing between `crew/` and the application (after removing `crew` identifiers/comments in the new visibility files for rule B3)
  - `node scripts/workflow-audit.mjs --check`: 329 files, 58 events and commands, 150 premises (106 critical)
- **Bug fixes during implementation**: Fixed `RunAdaptiveRecordsPanel` double-fetching when `throughSeq` first resolved (moved snapshot pin to `throughSeqRef`) and when clicking `Refresh` from page > 0 (clearing `throughSeqRef` before resetting `page` to 0).
- **Not run**: Playwright browser fixture (`client/e2e/` — item 4 left unchecked), full server/crew/client suites, `test:premises`, `audit:workflow`, Docker checks.
- **Next**: Complete Phase 7 browser verification or proceed to Phase 8 — Corroborate and trial permanent improvements (A15–A16).

### File map

Correct this map each pass instead of adding another.

| File | Exports or command | What it does |
|---|---|---|
| `shared/objective-records.mjs` | `OBJECTIVE_KINDS`, `REQUEST_CRITERION`, `validateReceipt`, `validateObjectiveRecord`, `validateObjectiveStart` | Strict validators for the start field and the three record kinds |
| `shared/pipeline-definitions.mjs` | `objectiveStartErrors` | Start field errors for the launch route |
| `server/pipelines/objective-journal.js` | `createObjectiveJournal`, `NOT_OBJECTIVE`. Used as `runStore.quality.objectives`: `open`, `read`, `appendReceipt`, `appendAcceptance`, `runsOf`, `runIds`, `idOf`, `continuationProblem`, `memberHighWater` | Append-only records in `quality_events`. Receipts are stored once, acceptance is checked in a transaction |
| `server/pipelines/request-store.js` | `listObjectiveIntake` | Refused and failed starts that asked for accounting |
| `server/pipelines/objective-collector.js` | `createObjectiveCollector`: `sync`, `tick`, `start`, `stop` | Turns the run clock and member activity into receipts every 5 seconds |
| `server/pipelines/objective-accounting.js` | `accountObjective`, `accountCohort` | Pure figures of an objective and a cohort |
| `server/pipelines/objective-projection.js` | `createObjectiveProjection`: `view`, `records`, `acceptanceState`, `cohort` | Reads stored facts for the accounting |
| `server/routes/objectives.js` | `createObjectivesRouter` | The `adaptive`, `records`, `acceptance` and cohort routes, mounted before the pipelines router |
| `server/crew-settings.js` | `activity`, `isCrewLaunch` | Asks the crew program for member turns. Rows carry `boardId` |
| `crew/src/activity-page.js`, `crew/src/board/board.js` | `activityPage`, `codedeck-crew activity '<json>'` | Ordered member turns. One `turn_closed` event per ended turn |
| `client/src/utils/objectiveApi.js`, `objectiveCohortApi.js` | `getRunObjective`, `listObjectiveRecords`, `recordAcceptance`, `objectiveCohort` | Validated clients |
| `client/src/components/tasks/RunObjectivePanel.jsx` | default | Result view in `TaskView`, shown only when `run.objectiveId` is set |
| `client/src/components/pipelines/builder/ObjectivePerformance.jsx` | default | Objectives section of the workflow performance view |
| `server/__tests__/helpers/objective-journey.js` | `startStage`, `startRun`, `runStep`, `scriptTurns`, `finishRun`, `restart`, `close` | HTTP, SQLite, clock and scripted members for journeys. Also used by the client flow test and the Chrome script |
| `client/e2e/adaptive-accounting.mjs` | `PLAYWRIGHT_PACKAGE=<folder> node client/e2e/adaptive-accounting.mjs` | Chrome journey at two widths. Playwright is not a dependency of this repository |
| `shared/adaptive-workflow.mjs` | `ADAPTIVE_POLICY`, `ADAPTIVE_TEMPLATE`, `isAdaptiveWorkflow`, `obligationsFile`, `validateAdaptiveBlock` | The definition, the exact text of the obligations file and the validator of the pinned block |
| `server/pipelines/adaptive-definition.js` | `ADAPTIVE_RELEASE_PROOF`, `adaptiveSafeguards`, `builtinOffer(safeguards)`; `installAdaptiveTestDefinition({workflows})` | Names the local proof of each safeguard and gives the built-in workflows on offer. The last one saves the definition without the gate, for tests only |
| `server/pipelines/adaptive-readiness.js` | `REQUIRED_ADAPTIVE_SAFEGUARDS`, `adaptiveReadiness(safeguards)` | The release gate: `{ready, missing}`. Only an explicit `true` counts |
| `server/pipelines/adaptive-intake.js` | `requestIntent`, `progressFileOf`, `openPhase`, `readObligations`, `toRequirements` | Reads requests, todos and attachments. Normalises emphasis before intent classification, reads a request for a diagnosis by its head noun (`readReport`) and refuses conflicting change instructions. Obligations still come from the original request |
| `server/pipelines/adaptive-capability.js` | `capabilityProblems` | Pure reasons why one member cannot do a run |
| `server/pipelines/adaptive-launch.js` | `bindRequest`, `readAttachedText`, `withObligations`, `pinnedBlock`, `previewView`, `attachmentErrors`, `defaultObjective` | Binds a request to preview and Start. Called by `launch-review.js` and `server/routes/pipelines.js` |
| `server/crew-settings.js`, `server/index.js` | `adaptiveAgent`, `developmentPolicy.selectAdaptive({host, agents, intent})` | The one-member launch command and the pinned profile |
| `server/pipelines/run-engine.js`, `run-store.js`, `run-notes.js`, `step-guidance.js`, `run-progress.js` | `definition.adaptive`, `createRunEngine` | Pin obligations and progress, refuse product changes during diagnosis, and check Verify agent and terminal independence for both intents at selection, terminal allocation, Resume and close |
| `crew/src/board/units.js`, `crew/src/board/board.js`, `crew/src/merge.js` | `readUnits({brief, worktree, adaptive})`, `createBoard({adaptive: {intent}})` | Units from the pinned obligations, the rules of an adaptive round and the diagnosis refusal |
| `crew/src/crew.js`, `crew/bin/codedeck-crew.mjs` | `--auto-checks --policy adaptive-v1 --intent deliver\|diagnose` | Runs a round that begins with one member. Starts, recovers, gives up and retires its peers |
| `crew/src/admission.js` | `validateEstimate`, `admit`, `projectFinish`, `relatedPiece` | Pure admission: checks an estimate, projects the finish with and without a peer, decides with a code |
| `crew/src/budget.js` | `roundBudget` | Minutes and tokens of a round against its limits, with the owner's grants. Also used by `limitReached` in `crew.js` |
| `crew/src/board/path-aliases.js` | `canonicalPaths(root, paths)` | One name per file or folder, through links, case and Unicode. Refuses what leaves the root |
| `crew/src/board/board.js` | `recruit`, `pieceAdd`, `startFailed`, `resumeStarts`; `createBoard({resting})` | Reserves piece, peer and decision in one transaction, attaches related work, ends reservations |
| `crew/src/board/staffing-records.js` | `DECISION`, `OUTCOME`, `decisionDetail`, `outcomeDetail`, `checkedDecision`, `checkedOutcome` | The two journal records, every field checked on write and read |
| `crew/src/staffing-page.js` | `staffingPage`, `codedeck-crew staffing '<json>'` | Read-only page of the decisions and outcomes of a workflow run |
| `server/crew-settings.js`, `shared/crew-performance.mjs` | `staffing({workflowRunId, afterSeq, size})`, `validateCrewStaffingPage` | The server's checked reader of that page |
| `crew/src/prompts.js` | `firstPrompt`, `nextPrompt`, both with `selfStaffed` | Tell an adaptive member when and how to ask for a peer, only where the profile has room |
| `crew/test-support/staffing.js`, `crew/test-support/stand-in-agent.mjs` | `staffingRun`, `estimate`; `STANDIN_MODE=staffing\|staffing-no-gain` | A board with socket, Git and the `crew` command, and scripted members that ask for a peer |
| `server/__tests__/adaptive-staffing-journey.test.js` | fixture inside the test | The real crew program in a private terminal server, read through the server adapter |
| `crew/src/investigation.js` | `validateHypothesis`, `validateEvidence`, `duplicateOf`, `qualifies`, `settle`, `forScheduling`, `unitsOf` | Pure rules: duplicates, what evidence proves, what a confirmed cause makes redundant |
| `crew/src/board/investigations.js`, `crew/src/board/board.js` | `crew investigate`, `crew evidence`, `crew conclude`, `piece add --assumes`; `createBoard({onStops})`, `pendingStops`, `stopConfirmed`, `stopUnconfirmed`, `authoriseCheck`, `landable` | Investigations, cancellation and stop requests on the board, in one transaction |
| `crew/src/board/reuse-records.js`, `crew/src/reuse-page.js` | `KINDS`, `detailOf`, `checkedRecord`; `reusePage`, `codedeck-crew reuse '<json>'` | The journal records of investigations, stops and checks, and their read-only page |
| `server/crew-settings.js`, `shared/crew-performance.mjs` | `reuse({workflowRunId, afterSeq, size})`, `validateCrewReusePage` | The server's checked reader of that page |
| `crew/src/check-identity.js`, `crew/src/dependency-map.js` | `validateCheck`, `checkKey`, `readIdentity`, `compareIdentity`; `dependencyMap` | What a focused check depends on, and which dimension changed. A map that is not proven complete is `null` |
| `crew/src/checks.js`, `crew/src/focused-test.js` | `createChecks`: `test`, `recover`, `idle`; `argvOf`, `readResult`, `runFocused`; `crew test --file <json>` | Attaches to a check in flight, reuses a receipt or runs the one named test without a shell |
| `crew/src/crew.js`, `crew/src/merge.js`, `crew/src/turns.js`, `crew/src/processes.js` | `createProcessLog`: `track`, `untrack`, `endLeftovers`; `waitForGroupExit` | Stop a revoked turn, keep its slot until it has ended, recover stops after a restart, keep a revoked claim from landing |
| `server/pipelines/proof-reuse.js`, `objective-journal.js`, `test-protocol.js` | `compareProofs`, `previousCandidate`, `staleProofs`; `objectives.appendReuse`, `objectives.reuse` | Records which of Verify's earlier proofs count again and why others do not. It never widens reuse |
| `crew/test-support/reuse.js` | `reuseRun`; `STANDIN_MODE=investigate` in `stand-in-agent.mjs` | Controllable checks, stops, late commits and restart over the staffing fixture |
| `server/__tests__/adaptive-reuse-journey.test.js` | fixture inside the test | The real crew program and both journals, with a late change that overtakes Verify's verdict |
| `crew/src/recovery.js` | `foldChains`, `advance`, `matchRule`, `authorise`, `pickSpecialist`, `casesWithoutRegression`, `diagnosisProblem`, `holdScope` | Pure repair rules: one chain per rule, who may take the next attempt, which cases a diagnosis leaves out, what a hold stops |
| `crew/src/board/recovery.js` | `recoveryLine(brief, link)`, `createRecovery`; `crew diagnose`, `crew unable`, `crew reconcile` | Writes the repair ledger inside the board's transactions |
| `crew/src/board/recovery-records.js` | `KINDS`, `detailOf`, `checkedRecord`, `validateDiagnosis`, `validateUnable`, `validateReconcile`, `validateRecoveryLine`, `isAnswer` | Checks every ledger record, member command and the `REPAIR_RECOVERY` line |
| `crew/src/recovery-page.js`, `crew/src/recovery-answer.js` | `recoveryPage`, `codedeck-crew recovery '<json>'`; `recoveryAnswer`, `codedeck-crew recovery-answer '<json>'` | Pages the ledger, and hands the owner's answer to the running crew. With no crew running nothing is written |
| `server/pipelines/adaptive-recovery.js` | `recoveryLine`, `pauseReasons`, `bounded`, `earlierRecovery` | Pure: the line for Develop, the history of earlier runs and the pauses the ledger replaces |
| `server/pipelines/recovery-relay.js` | `createRecoveryRelay`: `sync`, `deliver`, `tick`, `openHolds`, `start`, `stop` | Copies the ledger to the journal every 5 seconds and hands over stored answers |
| `server/pipelines/adaptive-verification.js` | `checkVerifierEligibility`, `validateTestOnlyPatch`, `classifyVerificationFailure`, `evaluateAdaptiveAcceptance` | Applies independence and acceptance rules. Delegates retained test identities and execution conditions to `lostCheck` |
| `server/pipelines/verify-workspace.js` | `openVerifyWorkspace`, `readWorkspaceChanges`, `promoteWorkspaceChanges`, `discardVerifyWorkspace` | Copies the integrated candidate, including dirty files and its own copy of each ignored `node_modules`, into a disposable Verify workspace. Reads the complete candidate diff, dependencies included, and promotes accepted edits with identity checks and rollback |
| `server/pipelines/test-inventory.js` | `lostCheck(before, after, path)` | Compares suite paths, test titles, cases, execution conditions and each live assertion, one to one. Reports a weakened test or an ambiguous comparison to the patch validator |
| `server/__tests__/adaptive-verify-isolation.test.js` | Vitest filter `adaptive-verify-isolation` | Exercises workspace isolation, refusal, concurrent writes, promotion, restart and re-verification through the engine |
| `server/__tests__/adaptive-verifier-session.test.js` | Vitest filter `adaptive-verifier-session` | Exercises current and historical Develop terminals against Verify allocation, Resume and closure for Adaptive |
| `server/__tests__/adaptive-retained-checks.test.js` | Vitest filter `adaptive-retained-checks` | Exercises blocked test weakening and accepted test correction through Verify |
| `server/pipelines/board-records.js` | `createBoardRecords`: `read`, `tick`, `start`, `stop`; `BOARD_RECORD_KIND` | Reads the staffing and reuse pages every 10 seconds into the journal. A failed read leaves one gap record |
| `shared/staffing-estimate.mjs` | `checkedEstimate` | Validates staffing estimates for board ingestion. Discovered through its consumers and recorded in the workflow audit |
| `scripts/workflow-audit.mjs` | `sharedImports`, `discover`, `inventory`; `node scripts/workflow-audit.mjs --check` | Scans named workflow sources and follows their shared imports transitively. Compares discovered operations with the approved register |
| `server/pipelines/adaptive-visibility.js` | `RECORD_KINDS`, `RECORD_STATES`, `filterAndPageRecords`, `projectStaffingRecords`, `projectReuseRecords`, `summarizeStopLag` | Pure: turns the stored rows into the records of `GET /runs/:id/adaptive/records` |
| `server/pipelines/adaptive-learning.js` | `validateTrustedPool`, `selectTrustedReviewer`, `createAdaptiveLearning`: `getPool`, `savePool`, `getCorroboration`, `enqueue`, `tick`, `requireCorroborated` | Trusted agents and the independent review of a proposal |
| `server/pipelines/workflow-experiments.js`, `shared/workflow-experiments.mjs` | `createWorkflowExperiments`; `planErrors`, `validatePlan`, `validateExperiment`. A plan has `developerId`, an experiment `team: {developer, verifier}` | Paired trials. An Adaptive plan needs a saved Developer other than the verifier (`agentId`) |
| `server/evals/workflow-executor.js` | `createWorkflowExecutor`, `incompatibility(workflow, caseRow, agent, developer)`, `experimentCase` | Runs one arm with the case's obligations and both presets pinned. Refuses an Adaptive arm without a Developer |
| `client/src/components/tasks/RunHoldsPanel.jsx` | default | **Blocked work** in the task view, with the owner's answer, over `getRunHolds` and `answerHold` in `objectiveApi.js` |
| `client/src/components/tasks/RunAdaptiveRecordsPanel.jsx` | default | **Adaptive activity** in the task view: the records, by kind, in pages |
| `client/src/components/pipelines/builder/TrustedAgents.jsx`, `ProposalCorroboration.jsx`, `WorkflowExperiments.jsx` | default of each | Choose trusted agents, read the independent review, start a trial, undo an adoption |
| `client/src/utils/adaptiveLearningApi.js` | `getTrustedAgents`, `putTrustedAgents`, `getCorroboration`, `startControlledTrial`, `rollbackAdoption` | Validated client of those three |
| `crew/test-support/project.js`, `crew/test-support/recovery.js` | `project`; `recoveryProject`, `recoveryLine`; `STANDIN_MODE=recovery` | A project with a stand-in agent, without the caller's tmux pane, and on it a round of three repairs over the real ledger |
| `server/__tests__/adaptive-journeys.test.js`, `helpers/adaptive-journeys.js` | `startStage`, `preview`, `start`, `verify`, `crash`, `close` | A17: the four kinds of request from preview to verdict, with the real member program and scripted turns |
| `server/__tests__/adaptive-recovery-journey.test.js`, `helpers/adaptive-recovery-journey.js` | `startStage`, `verify`, `answer`, `restart`, `close` | A09 and A10: one rule that cannot be repaired, to the owner's answer |
| `server/__tests__/adaptive-legacy.test.js`, `client/src/utils/__tests__/adaptiveLegacy.test.js` | fixtures inside the tests | Runs and responses from before this change |
| `server/__tests__/adaptive-trials.test.js` | fixture inside the test | An Adaptive trial through the production executor |
| `server/__tests__/adaptive-release-readiness.test.js`, `adaptive-publish.test.js` | fixtures inside the tests | Replay of the decisions of every phase, and what the gate offers |
| `client/src/components/pipelines/AdaptivePreview.jsx`, `client/src/utils/pipelinesApi.js` | default, `useAttachmentIdentities`, `checkAdaptive` | The preview in the Run workflow dialog, every field checked |
| `server/__tests__/helpers/adaptive-intake-journey.js` | `startStage`, `preview`, `start`, `runSteps`, `resumeWithOwnedPlan`, `restart`, `close` | HTTP, Git, SQLite and scripted terminals for journeys. Also used by the client flow test and the Chrome script |
| `client/e2e/adaptive-intake.mjs` | `PLAYWRIGHT_PACKAGE=<folder> node client/e2e/adaptive-intake.mjs` | Chrome journey of the picker at two widths |
| `client/e2e/adaptive-visibility.mjs` | `PLAYWRIGHT_PACKAGE=<folder> node client/e2e/adaptive-visibility.mjs` | A14 in Chrome at two widths: records, holds and answers, over `objective-journey.js` |

### Session — 2026-12-27 (Phase 7 verification)

**Completed**: Phase 7 — A14 exercised at 1280 px and 390 px in Chrome with real HTTP and disposable SQLite.
**Red**: Chrome showed native button disabling moved focus away on failed Refresh and on reaching the final page.
**Green**: `client/e2e/adaptive-visibility.mjs` passed both viewports, including pinned last-page holds during live writes, failed refresh/restart, an unavailable measurement source, lost acknowledgements, idempotent retries and stale answers in a second tab. The SQLite API suite also proved simultaneous duplicate operations invoke the answer callback once.
**Targeted evidence**: 79 server visibility/recovery/accounting tests, 22 client activity/holds tests, and the client build passed on Node 22. The build emitted its chunk-size advisory.
**Key files**: `client/e2e/adaptive-visibility.mjs`, `client/src/components/tasks/RunAdaptiveRecordsPanel.jsx`.
**Next**: Phase 8 — trusted independent corroboration, controlled trials and owner adoption or rollback. Final full regression remains in Phase 9.

### Deviations

- **Phase 7 — Feature selected from worktree context**
  - **Planned**: With no argument, scan incomplete todos alphabetically.
  - **Found**: This worktree is named and branched for Adaptive Workflow and contains its in-progress implementation and an explicit Phase 7 browser handoff. Alphabetical selection would start Improvement Loop.
  - **Did**: Resumed Adaptive Workflow in the dedicated worktree.
  - **Follow-up**: None.

### Session — 2026-12-27 (Phase 8)

### Deviations

- **Phase 8 — Controlled trial executor lacks Adaptive run pins**
  - **Planned**: Run the current and proposed revisions through the existing paired experiment execution path.
  - **Found**: The existing executor assigns one preset to every step and does not supply the Adaptive obligations and launch bindings. Its result could approve a policy that was never exercised.
  - **Did**: Wire the existing ledger and paired comparison controls and require the executor to reject an Adaptive run it cannot faithfully start. Exercise the decision chain with an injected controlled executor.
  - **Follow-up**: Establish real local Adaptive experiment execution with independent role and obligation pins before exposing permanent adoption in Phase 9.

- **Phase 8 — Legacy recommendation routes lack the same control**
  - **Planned**: Reuse existing adoption paths while requiring corroboration and measured controls for Adaptive changes.
  - **Found**: The generic reviewer, runner and team recommendation paths use different comparison inputs. They can otherwise change defaults based on Adaptive history without the pinned workflow comparison.
  - **Did**: Require the owner-controlled workflow comparison for Adaptive prompt adoption. Hold the other automatic proposal paths at their start or adoption edge.
  - **Follow-up**: Use the same review and comparison contract before enabling Adaptive recommendations for shared team or runner defaults.

**Completed**: A15 and A16 passed with a scripted reviewer and experiment arms. The owner can pin trusted profiles, inspect an independent judgement, explicitly start a paired trial, adopt a current passing result once, and roll it back. Pending work continues through reviewer outage, and a pool change cannot reopen unchanged disputed evidence.
**Red**: Legacy adoption accepted a trial receipt without corroboration. A newly selected reviewer could override a disagreement on identical evidence. A legacy team trial could start from Adaptive scope. A new protected endpoint initially lacked the problem-detail instance.
**Green**: 149 scoped server tests and two focused API tests. 52 client tests and the client build passed on Node 22. The build emitted its chunk-size advisory. The audit inventory check reported 330 files, 58 events and commands, and 152 premises. No live provider, browser or release was exercised in this phase.
**Key files**: `server/pipelines/adaptive-learning.js`, `server/pipelines/improvements.js`, `server/pipelines/workflow-experiments.js`, `server/evals/workflow-executor.js`, `client/src/components/pipelines/builder/ProposalCorroboration.jsx`.
**Next**: Phase 9 begins with an unavailable trial-execution capability check. Pin the original obligations and independent saved role assignments in both arms before enabling real Adaptive comparisons. Full regression remains in Phase 9.

### Session — 2026-12-27 (Phase 9 — partial)

**Completed**: Unblocked `server/evals/workflow-executor.js` for Adaptive arms that supply an independent `developer` preset alongside the verifier `agent`, verified all six Adaptive end-to-end journeys, ran `test:premises`, and fixed 9 `it.each` format-placeholder proof titles in `docs/workflow-audit/crew.json`.
**Red**:
- `server/__tests__/workflow-executor.test.js`: new test `pins original obligations and independent verifier/developer presets for an Adaptive arm` failed against the unconditional Adaptive refusal.
- `node scripts/workflow-audit.mjs --verify`: failed on `adaptive-staffing-admission` because `crew.json` used literal `%s`/`%j` template titles instead of non-placeholder substrings.
- `scripts/workflow-audit.test.mjs`: failed because `server/evals/workflow-executor.js` was modified since the last `--inventory`.
**Green (Node v22.22.0, `--maxWorkers=1`)**:
- `server/__tests__/workflow-executor.test.js`: 10/10 passed.
- `server` learning/verification/visibility/experiments (6 files): 154/154 passed.
- `server` end-to-end journeys (6 files: accounting, intake, staffing, reuse, recovery, verification): 37/37 passed (70.17s).
- `npm run test:premises`: passed (16 crew files + 18 server files, 716/716 server tests).
- `npm run check:catches` (1393 files, no empty catch) and `npm run check:crew` (no boundary crossing).
- `node scripts/workflow-audit.mjs --inventory && --render && --check` (330 files, 58 events and commands, 152 premises, 108 critical) and `node --test scripts/workflow-audit.test.mjs` (18/18 passed).
- `cd client && npm run build`: built in 4.72s (existing chunk-size advisory); `RunHoldsPanel`, `RunObjectivePanel`, `RunAdaptiveRecordsPanel` (3 files): 34/34 passed.
**Key files**: `server/evals/workflow-executor.js`, `server/__tests__/workflow-executor.test.js`, `docs/workflow-audit/crew.json`, `docs/workflow-audit/operations.json`, `docs/workflow-audit/register.md`.
**Remaining for Phase 9** (*corrected 2026-12-28: all four are done, see the two sessions below*):
- Wire independent `developer` preset selection into `workflow-experiments.js` / `shared/workflow-experiments.mjs` for Adaptive prompt trials (the executor still refuses single-preset Adaptive calls).
- Re-run `npm run audit:workflow` (`--verify`) end-to-end after the `crew.json` proof-title fixes.
- Run full sequential suites in `crew`, `server`, and `client`, `crew` Docker checks (`npm run test:docker`), and affected local browser checks (`client/e2e/`).
- Update user documentation and only then publish `ADAPTIVE_TEMPLATE` into the local picker.

### Session — 2026-12-28 (Phase 9 — completed)

**Completed**: Phase 9. Final regression recorded in `docs/reports/2026-12-28-adaptive-workflow-release.md`, named as `localReleaseEvidence`; the Adaptive workflow is now offered in the picker as `new`, never seeded or saved by itself.
**Red**: `adaptive-publish.test.js` "this release" flipped to `missing: []` failed with `expected [ 'localReleaseEvidence' ] to deeply equal []`. `workflow-builtin-routes.test.js` then failed on the first page, which now starts with `adaptive-workflow`.
**Green (Node v22.12.0, one worker)**: crew 2675/2675 (101 files); server 14966 passed, 8 skipped (396 files, 3 skipped); client 4271/4271 (180 files, second run); crew Docker 8/8; client build; `adaptive-intake`, `adaptive-accounting`, `adaptive-visibility` browser journeys at 1280 and 390 px; `workflow-audit --check` (332 files, 58 events and commands, 167 premises), `audit:workflow` 21/21, `check:crew`, `check:catches` (1407 files). After publishing: 13 affected server files 980 passed, 2 skipped; publish 27/27; built-in routes 7/7; `WorkflowBuiltins` 24/24.
**Docs**: `product.md`, `structure.md`, `api-standards.md` now say the workflow is offered and how to withdraw it. Cost, trusted review, rollback and blocked repairs were already documented.
**Key files**: `server/pipelines/adaptive-definition.js`, `server/__tests__/adaptive-publish.test.js`, `server/__tests__/workflow-builtin-routes.test.js`, `docs/reports/2026-12-28-adaptive-workflow-release.md`.
**Next**: See the Develop pass 4 note for the repairs requested after this regression.

### Deviations

- **Phase 9 — Unrelated client flake fixed during the regression**
  - **Planned**: Full client suite passes as-is.
  - **Found**: `PipelineSettings.test.jsx` › closes the editor of a workflow that is deleted while being edited failed once (`expected true to be false`, line 1132), passed alone 131/131; the file is unchanged on this branch. The dirty flag reaches the test through two effects and was asserted outside `waitFor`.
  - **Did**: Wrapped that assertion and the identical one in the preceding test in `waitFor`, then ran the full client suite again (4271/4271). No red reproduction: the race only showed under full-suite load.
  - **Follow-up**: none.
- **Phase 9 — Built-in listing test now follows the offer**
  - **Planned**: spec silent.
  - **Found**: `workflow-builtin-routes.test.js` hard-coded the ordinary templates for the default gate.
  - **Did**: Derived the expected page and total from `builtinOffer()`, so withdrawing the workflow later needs no test edit there.
  - **Follow-up**: none.
- **Phase 9 — `test:premises` not rerun separately** (its files run inside the full crew and server suites).
  - **Follow-up**: none.

### Session — 2026-12-28 (Crew pass, phases 5 to 9)

What the Crew built from 2026-12-27 on, up to its last merge. The session above ran beside it and published the workflow.

**Repairs asked for by Verify:** Five checks reopened after this build. See Develop pass 4 below.

**Added per phase**

- **Phase 5:** the repair ledger with its rules, commands and page (P64 to P68, P76), the relay, routes and engine guards (P69 to P71), Blocked work in the task view (P72), one journey through HTTP, SQLite and the real member program (P73), and the audit rows (P74).
- **Phase 5, later:** a case found after the diagnosis blocks `crew finish` until `crew diagnose` covers it. No attempt is used for that (P82).
- **Phase 6:** the verification rules were pure functions that only partly reached a run. The engine, test protocol and closure now apply them (P79). A test patch cannot swap one skip for another, or change a path without a digest (P79, P91).
- **Phase 7:** the real App had no staffing or investigation records, because nothing read them. `board-records.js` does now (P80).
- **Phase 8:** a trial names a saved Developer beside the independent verifier, and a change of either voids it (P81). The trial, undo and plan messages were shown without their text (P93).
- **Phase 9:** the readiness gate and the replay of decisions (P77, P78), the four journeys (P83), older runs and clients (P84), the offer in the picker (P85), the audit register (P86), the documentation (P88) and a second full regression (P87).

**Found by the second regression**: 25 `crew` tests failed because the test project passed `TMUX` and `TMUX_PANE` of the calling terminal to the program. It no longer does. All of `crew` then passed, 2676 tests. Results, skips and gaps are in the [second regression](../reports/2026-12-27-adaptive-workflow-regression.md), beside the [release record](../reports/2026-12-28-adaptive-workflow-release.md).

**Known limits**

- The owner's answer to a blocked repair is protected by a token file. Members run as the same user, so a hostile member could read it and allow itself an attempt.
- See the workspace and test inventory limits in the Develop pass 4 note below. They supersede the earlier candidate and skip comparison rules.
- When Verify reports COMPLETE while a later phase is open, the run ends in an error until the owner presses Resume. Nothing is closed wrongly, but it is a stop the owner should not need.
- The four journeys script the members' turns, Setup and Verify's notes. No recorded check ran the Adaptive workflow with a real agent CLI.
- Older than this change and not repaired: the browser scripts `client/e2e/team-improvements.mjs` and `client/e2e/terminal-driver.mjs` fail on outdated fixtures. One test of `server/__tests__/suggestion-scheduler-backend.test.js` failed once in the full suite and passed three times alone.

### Develop pass 4 (2026-12-28)

| Verify check | Cause and repaired rule | Focused regression |
| --- | --- | --- |
| `intent.diagnosis` (P96) | Clause recognition assumed plain prose and a known investigation verb. `requestIntent` now normalises paired emphasis before reading clauses and treats an explicit request for a report only as a ban on product edits. A mixed request receives an actionable refusal. This governs preflight, Start, stored authority and the Develop signal. | `adaptive-intake.test.js`, `adaptive-intake-journey.test.js`: bold Diagnosis only, bold Explain why and Please provide a diagnosis only failed on the old code. Plain Diagnosis only and Move Save were controls. All 11 proof cases passed after the repair. |
| `verification.session` (P97, P105) | The engine applied Adaptive independence only to delivery. `verifierEligibility` and `assertIndependentVerifier` in `run-engine.js` now exclude current and previous Develop terminals for diagnosis and delivery at selection, after allocation, on Resume and at close. Delivery recovery and legacy workflow rules retain their existing scope. | `adaptive-verifier-session.test.js`: stops before Verify when handed Develop's terminal, refuses Resume and close when that terminal becomes ineligible, and completes in a terminal of its own. P105 makes the Resume fixture assert its expected timeout. |
| `verification.checks` (P98) | The patch validator compared skip markers without tracking active checks. `validateTestOnlyPatch` now uses `lostCheck` to retain each suite and test identity, its cases and its execution conditions. It refuses removal, replacement, new skip options, body skips and ambiguous comparisons before restart. | `adaptive-verification.test.js`, `adaptive-retained-checks.test.js`: skip option, t.skip call and unrelated replacement failed on the old code. Direct it.skip refusal and corrected sum were controls. |
| `verification.atomic` (P99, P100, P102) | Verify could edit the integrated checkout before the patch was judged. `test-protocol.js` now opens a disposable workspace from the integrated candidate, including dirty bytes. It compares the whole diff, rechecks the integrated candidate and promotes only accepted test changes on a real signal. Refusal leaves the integrated checkout and concurrent edits intact. The accepted patch is pinned for re-verification. | `verify-workspace.test.js`, `adaptive-verification-engine.test.js`, `adaptive-verify-isolation.test.js`: mixed and product-only edits leave the checkout byte for byte, concurrent work survives and a valid correction is promoted and reverified. The clean checkout and saved-workflow paths are controls. |
| `audit.staffing` (P101, P104) | The inventory assumed filename prefixes would cover workflow operations in `shared/`. `discover` now follows the shared imports of the listed workflow sources transitively through `sharedImports`. The register includes `checkedEstimate` and its linked premises. | `scripts/workflow-audit.test.mjs`: shared staffing estimate failed on the old discovery rule. Shared objective records and server board records were controls. A new operation in a discovered file triggers drift. |

**Intermittent intake regression (P106, `4bc235fe`).** The test “lists the intake that never became a run, and only where accounting was asked for” expected the ID tie-break even when the two reservations received different creation times. It failed in two linked audit runs and passed six times alone. A controlled one-second clock advance reproduced the old failure. The test now asserts ID order for two reservations made at the same instant, then asserts that a third reservation with an earlier-sorting ID appears last because it was made later. `cd server && npx vitest run --maxWorkers=1 adaptive-accounting-intake` passed all 13 tests. Product code was unchanged.

**Known limits from this pass.** Workspace copies live inside the run notes area. Root-level test globs must exclude `.codedeck` (N96). The test inventory checks that assertions remain active. It cannot establish their strength, and the parser cannot see every indirect helper or rebinding. Examples include some computed globals and indirect aliases. Assertions moved into unused functions are refused since pass 5. Non-JavaScript test languages are read structurally. Unreadable or ambiguous test changes return to Develop (N97, N98).

**Next**: Run the integrated audit and repair proofs on the final merged tree. The full suites are left to Verify.

### Develop pass 5 (2026-12-28)

Three repairs asked for by Verify. No phase was open and no task was ticked.

| Verify check | Cause and repaired rule | Focused regression |
| --- | --- | --- |
| `intent.report.authority`, `review-1-2-1` (P109, P110) | Pass 4 knew a report request only by certain positions of "only" and at most two listed modifiers. Anything else fell through to a delivery. `readReport` now finds the requested noun by its head and judges "only" separately. A plain diagnosis request is an investigation, one with "only" also bans changes, and a report as part of a product ("Add a diagnosis panel") stays a delivery. This governs preview, Start, the stored intent, the Develop signal and read-only trials. | `adaptive-intake.test.js`; `adaptive-intake-journey.test.js`: repair proof for; `workflow-executor.test.js`: read-only Adaptive trial eligibility. "Please provide a diagnosis.", the "diagnosis-only report" and the "brief written concise diagnosis only" failed on the old code. Move Save beside Cancel was the control. |
| `verification.partial.assertion`, `review-1-2-2` (P111, P113, P115, P116) | Pass 4 asked whether any assertion of a test was still live. `lostCheck` now matches every live assertion, with its shape and conditions, one to one and in order. An assertion kept in name only is refused too (P115): its failure caught or skipped, its callback not waited for, its name declared or imported anew, or its operator changed. An unbraced guard on the line above and an async helper left unawaited count as new conditions (P116). | `adaptive-verification.test.js`: each live assertion of a test stays in a correction, an assertion cannot be kept in name only; `adaptive-retained-checks.test.js`: judges the correction. Removing the second assertion, guarding it with `if (false)` and moving it into an uncalled function or arrow failed on the old code. Correcting 7 to 6 was the control. |
| `verification.dependency.bytes`, `review-1-2-3` (P112, P113) | Pass 4 took ignored `node_modules` for read-only and linked it to the checkout, outside the diff. The workspace now has its own copy, compared byte for byte at each signal. A changed dependency is refused, also beside a valid correction or with a matching repair PROOF. | `verify-workspace.test.js`: preserves the candidate; `adaptive-verify-isolation.test.js`: ignored dependencies of the checkout. A dependency edit alone and one beside a product edit failed on the old code. An unchanged dependency read was the control. |

**Measured here** (P112, `node_modules` of 1.2 GB and 35,000 files, on a file system that clones): open 4.1 s, compare about 2 s, discard 1.3 s. Where files cannot be cloned each attempt copies them in full; that was not measured.

**Repair proof.** The 33 recorded cases are in `.codedeck/runs/adb418db/repair-tests/*-5.test.mjs`. Run `node .codedeck/runs/adb418db/repair-tests/run-5.mjs green` from the worktree root on the final tree. Do not edit those files: that voids the recorded failures.

**Known limits.** Only `node_modules` is copied; other ignored dependency folders, such as a Python `.venv`, are absent from the workspace. The comparison is with the checkout as it is at the signal: a change of the checkout's own `node_modules` during Verify is refused as a difference, but is not undone, and one made in both places alike is not seen. The strength of an assertion is still not judged. The limits of pass 4 above hold otherwise.

**What the assertion check does not see** (N109, N110). It reads the structure of a test and proves nothing about its run. A correction could still weaken a test through:

- a catch handler that asserts but never throws, or `Promise.allSettled`, `any` or `race` around a chain
- a sequence or ternary inside the asserted expression
- `expect.extend`, or an assignment to a member of an assertion
- a tuple or augmented assignment in Python, Go, Java or Kotlin
- a helper that is not `async` but returns a promise, or an async callback in `forEach` or `map`, that nothing awaits
- an unbraced guard whose condition spans several lines or follows another statement on its line

The first four were left open by choice: they take a deliberately evasive edit, or refusing them would refuse ordinary corrections too.

**Next**: Nothing is left to build. The full suites are left to Verify.

### Integrated verification after the owner stopped the workflow, 28 December 2026

Completed separately from the stopped run. Additional diagnosis requests, conflicting instructions and suppressed assertions failed the first independent checks. The repairs cover the observed cases, including handlers that swallow failures, unused callback assertions and method replacement. The earlier notes above describe the pre-repair limits. Unrecognized prose and dynamic test behavior remain reasons to retain independent verification.

The [integrated release report](../reports/2026-12-28-adaptive-workflow-release.md) records the full regression, seeded faults, Docker and browser results, the corrected owner browser assertion and conditional skips. The original run remains stopped.
