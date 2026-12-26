# Workflow engine promises and tests

A workflow instance succeeds when it delivers the requested change with the required evidence. A turn ending, a merge landing and a verifier accepting the result are separate events. At each handoff, identify who can advance the work, who must wait, what survives a restart and which attempt pays for it.

Run `npm run test:premises` from the repository root. CI runs the same command on pull requests and pushes to main. It discovers `*-premises.test.js` in Crew and the server, plus the existing integration, repair and storage checks named in the script. Both workspaces use one Vitest worker. The tests use temporary repositories, SQLite, controlled promises, scripted agents and simulated evidence. No paid model is needed.

The [coverage register](workflow-audit/register.md) links each rule to its owner and executable evidence. Run `npm run audit:workflow` to check drift, execute those cases and inject deliberate faults. Follow the [five-phase audit](workflow-audit/README.md) to add a rule or investigate a missing scenario.

## What the suite enforces

| Boundary | Required observation | Repeatable experiment |
|---|---|---|
| [Scheduling](../crew/__tests__/scheduling-premises.test.js) | After submission the queue owns integration. The holder gets zero new turns while merging. Refusal restores a repair opportunity. Success merges once. | Cross manual and automatic scheduling with busy peers, ownership state, wake messages and independent work. End the turn before a real queue accepts or rejects the piece in both workflow and standalone modes. |
| [Coordinator](../crew/__tests__/coordinator-premises.test.js) | Another developer can start independent work even if no developer turn is currently running. | Block the first merge, end the submitter's turn, observe whether the teammate starts before the queue drains, then check both files. |
| [Repair attribution](../server/__tests__/crew-quality-premises.test.js) | Later repairs count once against the original submission. Ambiguous evidence stays unassigned. | Switch agents and teams, duplicate a verifier request, follow a chain of internal repairs, then compare counts and pinned revisions across workflow and Crew views. |
| [Repair creation](../crew/__tests__/quality.test.js) | A reporter supplies origins or cause evidence. A service failure records its actual check. | Vary first claim, reassignment, restart, workflow, failed check, evidence and submitted ranges. |
| [Verifier dispatch](../server/__tests__/pipeline-run-engine.test.js) | An outstanding request survives limits and restart before a new developer turn. | Compare explicit and [closure-only](../server/__tests__/review-engine.test.js) repairs, phase advancement, fenced examples, different verifier roles and a failed journal write. |
| [Issue identity](../server/__tests__/verifier-issue-premises.test.js) | Each verifier attempt keeps every proof even when several checks identify one issue. | Save a same-rule alias, restart, change the note, drop a check or switch attempts. Reject conflicting or cyclic aliases. |
| [Crew follow-ups](../crew/__tests__/repair-issues-premises.test.js) | Every planned or added piece in a marked round names its issues and activity. Every issue stays covered. | Replay a plan, reuse a piece number on a second board, drop the only link, add a test on another path or corrupt an event. |
| [Reconciliation](../server/__tests__/verifier-trace-premises.test.js) | Count checks, issues, original assignments and fixing pieces independently. | Replay 16 checks, five issues and six pieces. Lose one link, change the team, or leave supporting effort untimed. |
| [Repair assessment](../server/__tests__/repair-accountability-premises.test.js) | Each applicable repair needs an evidenced, pinned original before assessment is complete. | Remove a row, charge effort twice, cite later work, cross a board or workflow boundary, race two reviews and follow a correction through a repair chain. |
| [Turn accounting](../crew/__tests__/turn-premises.test.js) | One open turn per member in a round. Only an open turn may record its outcome and usage. Closing it cannot revive a retired or failed member. | Inject a parallel start, missing turn, duplicate result, timeout, restart and stale completion during retry. Compare the entire board around rejected writes and check usage deltas. |
| [Test ownership](../crew/__tests__/workflow-checks.test.js) | Linked Crew requires focused evidence. Standalone Crew keeps comprehensive checks. Test owns final verification in a workflow with a verifier. | Reject missing or broad evidence. Check [next-phase guidance](../server/__tests__/pipeline-repair-evidence.test.js) and [merge reservations](../crew/__tests__/merge-reservations.test.js). |
| [Run transitions](../server/__tests__/run-machine-premises.test.js) | Only legal owner actions change a run. Grants respect the configured ceilings. Invalid events cannot mutate the input. | Combine owner states, worktree availability and actions. Vary repeated steps, loop layout, interrupted attempts and grants at the limit. |
| [Terminal and restore](../server/__tests__/terminal-premises.test.js) | A stopped request has no authority over a replacement. Only identifiers issued for the pass may complete it. | Delay and reject callbacks across Stop and replacement. Corrupt [persisted state](../server/__tests__/pipeline-run-store.test.js) before write and after direct SQLite injection. Check for pending timers and partial state. |
| [Verification](../server/__tests__/verification-premises.test.js) | Test, Commit and completion require current evidence. An outstanding repair prevents closure, including when the line is indented. | Vary proof, notes, findings, attempt identity and repair order. Recheck after a preview and after a failed gate. |
| [Agent and team attribution](../server/__tests__/attribution-premises.test.js) | Replaying a recorded attempt preserves its agent and team revisions. A different assignment requires a new attempt. | Reconcile known active and waiting times across 875 combinations of initial, retry and final assignment and outcome. Include missing attribution, simultaneous runs and synthetic timeouts. |

## Reading verifier follow-up in Performance

Open the workflow instance for the full result. A board shows only the issues connected to that board. The verifier keeps one proof per failed check. A line such as `REPAIR_ALIAS 1 check-b check-a` groups a second failure with its canonical check for the same defect. The developer receives one issue ID per group. Matching paths alone never group checks. A later attempt gets new IDs.

Before dispatch, the engine checks the saved obligations against the handoff. When Test or independent Review provides a final manifest, a different checkout prevents first dispatch. Resuming a partially applied fix keeps its issue ID. A manifest identifies a checkout. Git history and the delivery's first parent provide separate evidence of origin. Where evidence is incomplete, repairs can proceed while attribution remains open.

The incident fixture has five groups of 5, 3, 3, 2 and 3 checks. P58 addresses both packet issues. P59–P61 address binding, scheduling and the toast. P62 tests the toast and P63 covers four issues on other paths. Counting by board and piece gives 685,430 ms of implementation and 1,034,273 ms of supporting work. That measures effort. It does not determine how much was preventable.

Use the explicit link counts before judging individual performance. An override may have no executing team even when the workflow has a team. A baseline or infrastructure decision can close a review without crediting an author. Historical work without issue IDs stays visible as unallocated time, which can overlap inferred repair effort. Never add those totals. Review any uncertain origin against the original delivery and assignment. A historical decision on an alias alone needs a decision about the grouped issue.

### Verify 3 and the next six pieces

The [Verify 3 replay](../server/__tests__/verify-three-premises.test.js) has five checks, three verifier issues and one internal omission. The new board restarts numbering. The key includes the board and piece, and the original assignment uses the recorded developer attempt. P67 and P68 were earlier repairs, so neither increases the first-pass denominator.

| Request | Original decision or delivery | Follow-up pieces |
| --- | --- | --- |
| External draft | Prior P67, m2, Develop 5 | P2, P3, P5 |
| Emphasis | Prior P68, m3, Develop 5 | P1, P4, P5, P6 |
| Replacement verbs | Prior P68, m3, Develop 5 | P1, P4, P5 |
| Missing session notes | New P0 split, m1, Develop 6 | P5 |

The six unique pieces account for 423,355 ms of implementation and 293,558 ms of supporting work. The three earlier deliveries in the fixture lack issue links. They still count against workflow-wide completeness. The simulated override preserves the workflow team's revision 8 as context. A second case assigns the executing team directly and checks its revision.

* **At handoff**, freeze merged delivery references for the attempt. Independent reviewers see them only after their first judgment. A known file requires a matching source claim or a reason for leaving it unresolved. Claims establish what the verifier reported. Membership alone cannot establish causation.
* **For historical implementation fixes**, check the dispatch record, tree continuity, first linked implementation change and unchanged file before that change. [Git proof](../server/__tests__/delivery-preimage.test.js) requires one eligible delivery for all removed lines, including the reported line when present. Unavailable history, mixed sources and additions alone cannot confirm an author. A replaced line identifies a contributor. Scope and preventability need separate evidence.
* **For omitted work**, retain the [split actor and turn](../crew/__tests__/plan-origin-premises.test.js). Only use that decision when an earlier assignment does not cover the omission and the evidence is unambiguous. An existing assignment, a reporter and a later writer have distinct roles.

## How to extend the suite

1. State the outcome and the actor allowed to change it before consulting the implementation. Give the expected count, forbidden effects and the event that should resume progress. Derive expectations from the product rule independently of the code being tested.
2. Write the smallest successful trace. At each handoff change one fact, then combine facts that share a resource, identity or clock. Try a stop, duplicate, timeout, late reply and restart on both sides of persistence. Exercise both orderings of concurrent events.
3. Observe durable effects as well as returned values. Count command starts, turns, merges and verdicts. A negative case must show what did not change. Add a positive control showing the legitimate next action still works. Prefer an explicit barrier or controlled clock to elapsed sleeps.
4. Keep a reproducible case name or input table. Run the failing assertion before the fix, verify its cause, then rerun the affected tests. Keep the counterexample in the normal suite. If only the prompt was checked, also test the command or recorded effect where possible.
5. Compare the same observations against [workflow performance](workflow-performance.md). Separate wall time from summed agent time. Record accepted work, retries with no additional submission and unknown effort separately. A timeout alone does not establish loss.

## Evidence limits

The matrix covers the listed rules and interleavings. It cannot prove every provider, command or crash sequence safe. Developer reports are self-reported. A model can still invoke a broad shell command directly. Custom workflows without a verifier gain no automatic independent review. The tests simulate those parts of delivery that depend on external evidence.

For a local terminal check with scripted providers and isolated tmux, run `cd server && npx vitest run --maxWorkers=1 __tests__/crew-live.test.js`. For standalone command counts and recovery run `cd crew && npx vitest run --maxWorkers=1 __tests__/run.test.js __tests__/recovery.test.js`. These longer checks are separate from the fast CI job.
