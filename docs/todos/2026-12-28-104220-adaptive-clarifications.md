# Adaptive Workflow — Clarifications and deferred work

**Spec**: `docs/specifications/2026-12-28-104220-adaptive-clarifications-spec.md`
**Schema**: `docs/schemas/schema.dbml`
**Plan**: `docs/plans/2026-12-28-104220-adaptive-clarifications-design.md`
**Status**: In Progress
**Last completed**: Phase 2: Keep eligible work moving (independently verified on 30 December 2026)
**Created**: 2026-12-28

[Read the contract](../specifications/2026-12-28-104220-adaptive-clarifications-spec.md) · [Design and evidence](../plans/2026-12-28-104220-adaptive-clarifications-design.md) · [SQLite model](../schemas/schema.dbml)

### Working agreement

**External Level 3 passed on 28 December 2026.** [Design §2](../plans/2026-12-28-104220-adaptive-clarifications-design.md#2-readiness-before-implementation) records the matched stages, blocked baseline, separate diagnostics and trial limits. This is pre-build evidence. Track product progress only in the seven phases below.

Use synthetic data, real temporary SQLite stores, disposable Git repositories, local HTTP, controlled clocks and scripted independent sessions. Recreate Spec §12.1–§12.4 locally with varied labels and IDs. No external archive, live model, service, real project data or human response is needed for acceptance.

For each changed behaviour and field guard start with a failing assertion. Check the failure is the one expected. Then implement the smallest change and capture the passing evidence. Test input, construction and hydration. Keep policy pure and inject adapters for time, storage, Git and terminals. Stop after three consecutive failures in an area and diagnose before further edits.

Use Node 22. Each phase gives a test filter for its new cases. From each named workspace run `npx vitest run --maxWorkers=1 <filter>`, narrowing with `-t` as needed. For each route include the six dimensions and envelopes in Spec §12. Check each assignment, effect and refusal in the phase that introduces it. Count executions from actual traces. Reuse unchanged passing evidence. Reserve the full regression for the final phase. Record red and green evidence, coverage, exclusions and the next step in Session notes.

## Phase 1: Protect individual owner decisions

> **Inputs:** New pinned Adaptive run, ambiguous or documented request, normal technical question and owner session.
> **Outputs:** Individually answerable questions enforced from intake to the board and visible in task details.
> **Closed when:** C01–C03 pass with Agents decide on and off. One reply cannot answer a second question or grant extra authority.

- [x] Start red with the same mixed technical and owner request in Develop and Verify. Cover an unseen technical paraphrase, one question for a missing target and outcome, a shared choice with derived effects, separate grants, conflicts, malformed records and all decision variants (Spec §3, §9.1 and §12.1).
- [x] Bind detection to ordinary intake, Develop and Verify using pinned capabilities. Protect owner decisions before automatic and raw replies. Reject unbound effects. Preserve supported technical autonomy, repair counters, legacy contracts and the intake snapshot (Spec §1, §3 and §9.1).
- [x] Bind each operation to one exact versioned decision and effect. Commit with pending delivery, reconcile acknowledgements and refuse stale commands. Extend the run summary, records and answers API. Provide compact keyboard actions for individual answers and recommendations with separate drafts (Spec §9.1, §10.1–§10.2 and §11).
- [x] Run `adaptive-owner-question` in crew, server and client. Use SQLite and local HTTP to race identical and changed retries, same wording on different targets, cross-question ID reuse, stale recommendations and lost acknowledgements across restart. Check both automation settings and the documented control (Spec §10.4, §12 C01–C03 and §12.1).

## Phase 2: Keep eligible work moving

> **Inputs:** Protected questions, work graph, current claims, budget and stop state.
> **Outputs:** Safe subsequent turns and a durable idle state for the remaining blocked work.
> **Closed when:** C04–C05 pass with a sole worker and with peers. Restart and waiting create no paid turns.

- [x] Start red with a held first item hiding a ready one. Cover colliding labels, two holds on one dependant, a direct claim racing a new hold, cycles, phase barriers, shared writes, distinct hypotheses and global stops (Spec §4, §7 and §12.2).
- [x] Map holds by stable IDs. Filter before ranking and recheck atomically for direct claims, reassignments and retries. Recompute on graph, decision, merge and stop events. Allow safe later turns, cancel redundant probes and fence late writes. Keep diagnosis read-only (Spec §3.2, §4 and §7).
- [x] Persist waiting, current reasons and budget. Reconcile durable operations with board acknowledgements after restart. Display ready and held work together without restarting the terminal (Spec §4, §9.1 and §11).
- [x] Run `adaptive-ready-work` in crew, server and client. Use temporary Git and a controlled clock for solo, in-flight peer and later-turn peer cases in both event orders. Prove ready integration before reply, prerequisite order, refusal, stop, no paid turns on idle reopen and no preview call or write during diagnosis (Spec §12 C04–C05 and §12.1–§12.2).

## Phase 3: Verify ready work once

> **Inputs:** A stable integrated subset, previous receipts, pending decisions and independent verifier.
> **Outputs:** Per-criterion coverage and an explicit reuse or execution reason for every check.
> **Closed when:** C06–C07 and C14 pass. Eleven ready fixes are verified before the answer. No unchanged independent check repeats. Every public file rerun is explained.

- [ ] Start red on a pending-state assertion that wrongly survives an answer. Cover transitive imports, changed selectors, reservations, missing and superseded proof, distinct assertions, author exclusions and interaction coverage with pure policy tests (Spec §5 and §9.1).
- [ ] Schedule independent checks on safe subsets. Hold the next-phase choice and its dependant while keeping current-phase proof. Accept isolated gap tests, reject mixed verifier edits and return product findings to Crew (Spec §3.1, §5.1 and §12.1).
- [ ] Preserve interim assertions on state-specific fixtures. Bind receipts to current criteria. Run only missing or invalidated checks, including whole-feature and final interactions. Record reasons and costs at criterion, file and subtest level where observable (Spec §5.2 and §11).
- [ ] Run `adaptive-ready-verify` in server, crew and client. Retain the eleven-plus-one control and shared parser variant. In the carton case assert eleven reuses and three new checks after reply, then exactly 3 + 3 + 1 executions on damage, restoration and receipt loss. Check the affected IDs and outcomes, phase release and test-only authority (Spec §12 C06–C07, C14 and §12.2).

## Phase 4: Defer explicitly and preserve partial outcomes

> **Inputs:** One question, current dependency preview, original snapshot and verified subset.
> **Outputs:** Atomic deferral, partial history and durable project backlog after workspace cleanup.
> **Closed when:** C08 and the persistence portion of C09 pass. No waiting, partial or accepted result is presented as verified.

- [ ] Write red cases for preview scope, omitted dependants, shared questions, changed versions, all-deferred and unresolved failures. Use two pricing origins. Reject inferred rounding decisions, speculative shared edits and caller forks. Cover each new persisted field (Spec §3.2, §6.1, §9.2 and §12.3).
- [ ] Add the two proposed SQLite relations, indexes including partial active uniqueness, integrity checks and deletion restrictions. Test clean setup, upgrade, rollback and hydration against a real temporary store (Spec §9.2 and §13).
- [ ] Deliver the deferral command, per-origin journal entries, partial result, filtered backlog and source-run links. Keep selection and drafts through refresh, with explicit error and success feedback (Spec §6, §10.2–§10.4 and §11).
- [ ] Run `adaptive-defer` in server and client. Verify flag and trim before explicit deferral of two pairs. Exercise lost replies, changed dependencies and page boundaries. Complete normal disposable workspace cleanup, reopen the store and recover both partial histories without source checkouts. Preserve costs and permissions (Spec §12 C08–C09, C15 and §12.3).

## Phase 5: Resume across runs without duplicating work

> **Inputs:** A multi-origin selection, current project target, retained findings and outstanding permissions.
> **Outputs:** A linked Adaptive run with exclusive claims, one effort per established cause and preserved original criteria.
> **Closed when:** C09–C11 pass, including overlapping concurrent starts, a lost launch reply and false-positive matches.

- [ ] Write red pure cases for canonical selection, same-project and purpose boundaries, missing evidence, divergent bases, conflicting requests, confirmed overlaps and distinct causes with similar wording (Spec §6.2, §7 and §10.3).
- [ ] Extend selection, preview and start. Check versions and acquire the entire selection atomically. Recover a reservation after interruption and release unresolved claims on terminal outcomes (Spec §6.2, §9.2 and §10.3).
- [ ] Restore context and remaining limits, group confirmed work, cancel redundant investigation, preserve individual proof and update both views of the history. Keep a repeated deferral on its original item (Spec §5.2, §6.2, §7 and §11).
- [ ] Run `adaptive-follow-up` in server, crew and client. Restore both origins on a clean target. Race overlapping selections in both orders on separate SQLite connections. Prove a single winner and shared edit for cart and desk, retained aliases, no duplicate charge on replay and separate handling of conflicts, missing proof and distinct causes (Spec §12 C09–C11 and §12.3).

## Phase 6: Verify additional matches and guard scope

> **Inputs:** An authorised change and unselected deferred items in the same project.
> **Outputs:** Independently proved extra resolutions or precise, optional proposals for new work.
> **Closed when:** C12–C13 pass. Extra work cannot enter development without an explicit current approval.

- [ ] Start red on pure match eligibility, optional versus required checks, regression attribution, authority expiry, scope versioning and non-transferable approvals (Spec §8 and §9.1).
- [ ] Reserve only eligible extra checks, share matching proof, release inconclusive items and link verified outcomes to their original criteria. Prohibit unapproved repair, recruitment or scope changes (Spec §5, §7 and §8).
- [ ] Present the precise change. Close a declined offer permanently, expire proposals at run closure and require a fresh current proposal before approval. Preserve original delivery on silence. Recheck claims, version the approved scope and recompute affected proof only (Spec §8, §10.2 and §11).
- [ ] Run `adaptive-extra-coverage` in crew, server and client. Verify four quotes, resolve slip and leave legacy deferred. Test regression, budget, claim conflict, silence, stale, declined and late actions. With fresh approval change only legacy, run legacy and the joint check, reuse five passes and retain both original histories (Spec §12 C12–C13 and §12.3).

## Phase 7: Reconcile outcomes and verify the integrated workflow

> **Inputs:** All four Adaptive request types, legacy client fixtures, coverage and dispatch history.
> **Outputs:** Auditable measurements, complete local regression evidence and updated operator guidance.
> **Closed when:** C01–C16 pass locally, including the connected product paths in §12.4. Reconcile original and later outcomes. Record missing proof as a gap and keep the affected gate open.

- [ ] Write red accounting cases for shared costs, incomplete counters, zero versus unknown, optional coverage and a grouped test file with four collateral subtest repeats. Reconcile independent executions and reuse, file runs, idle turns, blocked stages, elapsed and worker time, token categories and known cost against the journal (Spec §6.2, §11 and §12.4).
- [ ] Run `adaptive-clarification-journeys` in server, crew and client across all four request types. Connect the real local owner UI, host, Crew and independent Verify with scripted terminals, Git and SQLite. Exercise two blockers, a claim race, interrupted delivery, restart, cleanup and receipt loss. Check keyboard and narrow layouts, drafts and terminal space in local browser cases (Spec §12 C01–C16 and §12.1–§12.4).
- [ ] Replay unchanged client and workflow fixtures. Check fail-loud validation, permissions, refusal logs, command audit and all route test dimensions. Review the full change and update user and API guidance for partial outcomes, controls, recovery and measurement (Spec §10.4, §11 and §12 C15–C16).
- [ ] Run root `node scripts/workflow-audit.mjs --check`, `npm run test:premises`, `npm run audit:workflow`, `npm run check:crew` and `npm run check:catches`. Reuse exact covered checks. Run `npx vitest run --maxWorkers=1` sequentially in crew, server and client, the local Crew Docker checks with one worker and `npx vite build` in client. Record coverage and skips, then confirm test processes are stopped (Spec §12 C16 and §13).

## Session notes

**2026-12-28 · Trial handoff** — Start Phase 1 by proving that a technical recommendation combined with a permission request cannot be auto-answered in either stage. Pair it with a documented technical choice that still proceeds under Agents decide. Vary the wording and keep the grader independent. The prototype's literal Node control is insufficient for product acceptance.

**2026-12-28 · Phase 1 built, not yet independently verified**

- **Red:** with the original engine put back under the new tests, 15 of 27 engine cases failed: it typed a general go-ahead for a runtime choice mixed with restricted access, in Develop and in Verify. With the original relay and answers route 14 of 24 host cases failed. Both were run after the build, in a throwaway copy, because the host guards had been written before their tests were run. The board refused `owner-v1` and batched technical with protected questions. The client had no `answerClarification` (42 of 43 failed). A changed effect under the same recommendation text was accepted until deliveries named `questionSeq`.
- **Green:** `adaptive-owner-question` passes in crew (25), server (158) and client (60). Neighbouring recovery, intake and request journeys pass (219 server, 226 client).
- **Scope:** new Adaptive runs pin `decisions: "owner-v1"`. Rules are in `shared/owner-questions.mjs`, the board in `crew/src/board/owner-questions.js`, the host review in `server/pipelines/owner-decisions.js`, the owner view in `RunClarificationsPanel.jsx`. Earlier runs and eval runs keep their rules.
- **Decision:** while a protected question is open the crew starts no new member turn. This keeps dependent work safe but also holds eligible work, which is what Phase 2 changes.
- **Gaps:** a peer already in a turn is not yet fenced from claiming work that depends on an open question (Phase 2). `deferred` and `extraVerified` are always 0 until Phases 4 and 6. The 320px layout and keyboard use were tested in jsdom and CSS only, not in a browser (Phase 7). Whether a live agent asks at the right moment rests on its instructions, and only scripted agents were used.
- **Next:** Phase 2, first task.

**2026-12-28 · Phase 1 repaired after the first verification, not yet verified again**

- **Red:** Verify returned eight rules. A focused test was written for each of its 33 cases before the code changed. On the old code 23 failed and 10 controls passed, as listed.
- **Green:** the same 33 cases pass on the merged code. `adaptive-owner-question` passes in crew (38), server (220) and client (60). With the recovery and intake neighbours: crew 108, server 366.
- **Rules now:** a repeated question must be equal in effects, options, advice and basis, or name `--revises`. A board decision must name `questionSeq`. A technical question that also asks for access is neither answered automatically nor by a general reply. Only intake may name `request`. A question ID has at most 163 characters. A board decision wakes only the request it is about. A stored answer is typed only while the step still declares and shows that question.
- **Gaps:** access requests are found by a list of words, so an unseen wording can still pass. A held mixed question ends only by Stop and Resume. The questions file is not read again between the paste and Enter.
- **Open defect:** `docs/workflow-audit/register.md` was not regenerated, so `node scripts/workflow-audit.mjs --check` fails. Run it with `--render` first; three rows change.
- **Next:** refresh the register, then Phase 2, first task.

**2026-12-28 · Phase 1 repaired after the second verification, not yet verified again**

- **Red:** Verify returned four rules (six checks). The focused harness has 43 cases, earlier ones included. On the old code each gave the listed outcome: 15 failed and 28 passed.
- **Green:** `adaptive-owner-question` with the recovery and intake neighbours passes: crew 111, server 439. The 43 cases are rerun after this note; the result is in the run note.
- **Rules now:** a request to destroy or hand out is read from its parts (how it asks, the act, the object), so every way of asking counts with every act. It is the owner's unless the object is plainly code. Neither automation nor a raw reply settles it, alone or in a batch. A cut request shows no question and wakes nothing. Every typed answer is checked again after the last wait before Enter; when its question changed the text is taken out and nothing is recorded.
- **Resolved:** the audit register was refreshed and `node scripts/workflow-audit.mjs --check` passes.
- **Gaps:** the acts and objects are still word lists, so an unseen verb can pass. Taking text out with Ctrl+U was tested against a scripted terminal only, not in the real CLIs. A held mixed question ends only by Stop and Resume.
- **Next:** Phase 2, first task.

**2026-12-28 · Phase 1 repaired after the third verification, not yet verified again**

- **Red:** Verify returned two rules (three checks): a technical question that also asked to email payroll data to a vendor was settled. The focused harness has 36 cases, earlier ones included. On the old code 8 failed and 28 passed, as listed. A second repair inside the round (`give`, `provide`, `show`, and code choices held by mistake) had 18 further red cases.
- **Green:** `adaptive-owner-question` passes in crew (53); with `adaptive-recovery-adapter` in server (489). The 36 cases are rerun after this note; the result is in the run note.
- **Rules now:** a person or firm outside in the place of a recipient makes the question the owner's, with any verb. Salary and payroll data does so by itself, other than a field of the code. A verb of passing on does so unless its object is plainly a part of the code. Neither automation nor a raw reply settles such a question, alone or in a batch, and the refusal asks for a separate permission question.
- **Resolved:** the audit register was refreshed and `node scripts/workflow-audit.mjs --check` passes.
- **Gaps:** recipients and code objects are word lists. A recipient given only by its own name is found only when the object is not plainly code. An unlisted code object is held: sharing a fixture, a cache or a connection now waits for the owner, which it did not before. A held mixed question ends only by Stop and Resume.
- **Next:** Phase 2, first task.

**2026-12-30 · Phase 2 built, not yet independently verified**

- **Red:** with the board and coordinator from before this phase under the new crew tests, 47 of 92 failed: all 8 rounds and 39 of 84 board tests. The other 45 are tests of the new pure files, or a control. On the same old crew code all 3 server journeys failed. With the host and client from before their change, 4 server and 27 client tests failed. These runs were made after the build, in throwaway copies.
- **Green:** `adaptive-ready-work` passes in crew (92) and server (10, needs tmux). With `adaptive-owner-question` it passes in client (89).
- **Rules now:** an open question holds the pieces of its targets and declared dependants, and what depends on those. It holds nothing else. An item two questions name waits for both. The hold is read again inside the transaction of a claim, a finish and a merge. A member whose piece waits gives it back without a release being counted, and its unfinished work is kept under a ref. Waiting starts no turn, also after a restart. An answer does not start a stopped run.
- **Changed on purpose:** a repeated identical brief no longer closes open questions. An answered item is built while another question is open.
- **Where:** `crew/src/owner-holds.js` (what waits), `crew/src/ready-scope.js` (what is shown), `board.js`, `crew.js` and `staffing.js` (`claimToSuspend`). The host serves it as `work`, and `RunClarificationsPanel.jsx` shows it.
- **Gaps:** stopping redundant probes after a confirmed cause is the earlier behaviour. Its tests (`adaptive-reuse-rounds`, `-board`, `-integration`) pass, but none has an owner question open at the same time. The new list was tested in jsdom, not in a browser. Only scripted agents were used. The full suites and `workflow-audit --verify` were not run.
- **Next:** Phase 3, first task.

**2026-12-30 · Phase 2 verified, repaired and brought together with `main`**

- **Verified:** the first independent check returned three defects, which a second run repaired and an independent agent then passed. A requirement of another phase, or one whose own line has another task with the same words, no longer holds that task. The task view refuses the same work summaries as the crew and the server. The progress record of a large round always fits.
- **Repaired after a review of the commit:** both red first, checked by tests only. A piece that waited only through work already built could be released by taking that dependency away; it goes on waiting (`demandStillWaiting` in `board.js`). An answer given to one request was shown after the round went on with another, also on a requirement that had taken over its number; `decided` now starts anew there.
- **With `main`:** a request can be limited to phases and protect its decisions at the same time, which `adaptive-intake-board` covers. A member that was retired, or whose piece came to wait, while it was prepared gets no turn.
- **Green on the merged code:** server 16,606, crew 2,999, `npm run audit:workflow`, and `client/e2e/adaptive-intake.mjs` in Chrome. Client 4,578, with 4 failures that `main` has as well: three in `TerminalFileDrop`, and `TerminalAreaMaximize`, which presses its shortcut before the handler is there when the computer is busy. Needs your input was looked at in Chrome at 1280 and 390 pixels.
- **Gaps:** only scripted agents have asked a protected question so far. No live run has used it.
- **Next:** Phase 3, first task.

Append the phase, red assertion, passing evidence, actual scope, remaining gaps and next task after each session.
