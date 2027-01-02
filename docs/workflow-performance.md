# Workflow performance

See [Workflow engine promises and tests](workflow-premises.md) for the repeatable checks behind scheduling, verification and attribution.

Open **Performance** in the sidebar. Its badge counts distinct workflows with an Action needed or Watch signal on their current work revision. A live issue on an older revision also counts. Evaluations stay separate in the dashboard. The compact sidebar shows the same count beside the gauge. An exclamation mark means data is unavailable.

In **Workflow builder**, the workflow list shows the current revision’s work signal, completion count and rate, and median active time. Use **History** for older revisions or **All revisions** to compare them. The default **Current** view includes older revisions while they have live issues. In a running task, **Slow run** compares active time with the recent median for that revision. These signals are advisory and never stop, resume or modify runs.

You can also open **Settings → Workflows → Open the workflow builder → Performance**. Choose a workflow, purpose or attention level. **Show runs** lists the evidence behind the card, including the run ID, update time, outcome and timing windows, status, reason for stopping, quality signal, clocks and loop count. Each card lists individual incidents under the highest-priority recommendation. Inspect the other measures before acting.

## Compare workflow instances, steps, agents, crews and teams

Open **Compare components** on a workflow revision. Start with one question. **Of the work we took on, how often did we deliver a verified result, and where did we spend time getting there?**

For delivery workflows, use **verified / settled** as the outcome measure. If eight of ten runs complete and six pass verification, the verified yield is 6/10. The existing card's 6/8 tells you how many *completions* passed. Read both to distinguish work that failed to finish from work that finished without sufficient evidence. For report workflows and replays, the result concerns the report. Keep those populations separate from delivery.

The comparison uses the latest ten settled instances in the same workflow revision and purpose, ordered by update time. It uses the card's [outcome window](../server/pipelines/workflow-performance.js), including errors and non-user stops. Live work, waiting, interruptions and deliberate stops stay outside that window, subject to the existing delivered-replay rule. Review these counts on the parent card so a rise in cancellations cannot masquerade as improvement.

| Goal | Signal and measure | What to inspect |
| --- | --- | --- |
| Deliver useful work | Completed / settled and verified / settled for runs involving the component | Flagged completions, unknown verification and the final decision in **Show runs** |
| Locate failures | Instances with an error transition or a final non-user stop at the component / participating instances | Inspect a run ID. Check the step and its audit timeline, including earlier failures that recovered |
| Reduce repeated work | Instances where the component handled an attempt numbered above one / participating instances | Distinguish expected review loops, repairs, interruptions and assignment changes |
| Reduce delay | Median active and owner-wait time per participating instance, plus timed / settled | Compare like workloads and inspect time coverage. A short failed run can lower the median |
| Understand resource use | Local Crew effort, failed or timed-out effort share and reported usage | Compare effort with time saved and verified outcomes. Check reporting coverage first |

Select a component name for its contributing run IDs. Select an ID to isolate the instance, or **All settled runs** to return. A row counts an instance once even if it participated in several attempts. Rows overlap. For example, an agent can finish Build successfully on every run and still be associated with three failed workflows because Verify stopped. Check where the errors occurred and why. Finding a defect in Verify can indicate that Verify is doing its job.

### How attribution works

- The [run clock](../server/pipelines/run-clock.js) supplies running, input and approval intervals. Each row sums its own intervals per instance before taking medians over all timed instances, including failures. The card's separate trend uses recent timed **completions**. The two medians can differ.
- The [assignment journal](../server/pipelines/team-attribution.js) records step index, attempt, agent ID and revision, and team ID and revision where applicable. A team row covers its assignments. An override can have no team. Mixed runs can contribute to multiple rows. These are participation measures, separate from eligibility for team trials.
- [Component scoring](../server/pipelines/component-performance.js) identifies a Crew launcher from a pinned agent with the same ID and revision. **Executor** means an assignment exists but the launch type cannot be confirmed. **Unattributed** covers clock intervals or errors without a recorded assignment, including pre-launch work. Historical and evaluation runs can have limited attribution. Missing clocks do not count as zero time.
- A workflow revisited after a resume can move within or out of the ten-run window. The read is rejected if the stored version changed since the monitor sampled it. The next refresh uses the new version.

### Local Crew diagnostics

Open **Performance → Show runs → Crew effort** for a live or historical workflow instance. For a settled run in the comparison window, you can also choose an agent or team under **Compare components**, select its run ID and expand **Crew effort**. To start from a local Crew run, use **Performance → Crew → Crew effort**. Each [Crew summary](../crew/src/performance.js) spans all its rounds. The title and staffing describe the latest recorded phase and profile.

The [member report](../crew/src/effort.js) links each recorded turn to one workflow instance, step and attempt. A workflow can use several Crew runs and the same Crew can receive a new assignment. The workflow view shows only turns linked to that instance. The Crew view includes all its turns, even unlinked ones. Hover over shortened IDs or assignment names for full IDs. Steps start at 1 in the display.

Read the rows in descending order of failed or timed-out effort. For each Crew, round and attempt, the member ID and recorded provider, model and reasoning effort identify who ran the turn. A member ID such as `m1` is local to its Crew. A configuration change splits the row. Reporting is a separate member. **Agent** and **Team** come from the workflow assignment at that exact attempt. **Origin team** is the first team recorded in the journal. A later assignment can belong to a different team or an override with no team. Names require the matching revision.

Older turns and standalone briefs can lack workflow links. Missing assignment history or model data stays unknown. Never infer a link from the current settings, time or shared worktree. An empty workflow view means there are no matching local records. Check the Crew view for unlinked work.

Active time counts the union of closed turns. Agent effort adds their durations, including reporting. Parallel time requires at least two distinct developers at once and excludes the reporter. Open records can represent active or interrupted work and are excluded. Failed or timed-out effort is a *possible* loss. Partial work can survive. Stops, usage limits, failed checks, finish refusals and repairs can overlap and must not be summed as a defect count. Tokens require both input and output figures. Cost and token coverage count the closed turns that supplied each figure. Some providers report cumulative usage after an earlier gap. For newly recorded turns, a cumulative reading spanning multiple attempts after a gap stays in the Crew total. Its ambiguous token or cost delta is left unassigned in the attempt report. The next reading can establish a separate delta. Earlier records without this marker cannot be separated retrospectively.

For example, two parallel 30-minute timeouts account for 60 minutes of member effort. If all closed turns in that selection took 120 member-minutes, the share is 50%. Divide summed failed and timed-out durations by summed closed durations. Never add row percentages or count the same work again in the Crew summary. Check failures and conflicts stay at Crew level. Review the attempt timeline for common causes before assigning responsibility. Crew completion and piece merges alone do not certify a workflow outcome.

### First-pass quality and repairs

Open **Performance → First-pass quality** on a workflow revision for its latest ten settled runs. Under **Show runs**, open the same control for an individual run, including one still in progress. **Performance → Crew → First-pass quality** shows internal repairs plus verifier requests linked to originals on that board. Path matching considers all boards in the workflow before narrowing to one board. Standalone boards have only internal repairs. Only the workflow views include verified outcomes.

Use **Show evidence → Quality by** to break down each rate by Crew, executing team, workflow agent, Crew member or model. Workflow revisions pool counts and milliseconds before division. The same filters apply on individual runs and standalone boards. A missing or zero denominator shows N/A. Workflows with no measured Crew pieces or turns retain their verifier evidence without receiving a fabricated score.

**Performed** records the fixing assignment. **Linked** shows that time against the recorded source assignments. Read either column independently. A fix with multiple owners in the selected dimension goes under **Shared** once. Unconfirmed or missing ownership goes under **Unattributed**. Partial findings retain known source links and remain open for review. Members are scoped to a board and model. Teams and workflow agents retain their assignment revisions. **Individual override** leaves the workflow template team unscored.

A complete executed trace is read one field at a time so UI states such as “pending” do not combine with a command path to create a proof warning. Genuine proof warnings still count.

For older notes without a verification journal, a “same rule as” explanation combines two checks only when both recorded rules agree. Different rules stay as separate checks. Explicit aliases and new submissions still require consistent evidence. A missing reference remains an error.

| Measure | How to read it |
| --- | --- |
| First-pass yield | Distinct merged originals with no linked internal repair or verifier request divided by all merged originals. A later request can change this figure. |
| Repeat implementation | Time on verifier-linked implementation fixes whose confirmed sources were all prior repairs, divided by all timed verifier-linked implementation fixes. Missing, inferred, partial and mixed sources cannot establish repetition. Tests, documentation and evidence belong in total repair time. Repeat work alone does not establish preventability. |
| First repairs reopened | Of the rules with an accepted executable repair, how many needed a later accepted repair for that same ID? Count each rule once per workflow instance or standalone board. Count a reopening only when the next finding arrived after the first fix passed. Attribute it to the first fixing assignment. Unfinished repairs and older reports without executable proofs cannot establish a reopening. |
| Repeat time per verified delivery | Add confirmed repeat implementation time and measured work on reopened rules, counting each fixing piece or solo attempt once. Include unsuccessful runs in effort and divide by verified deliveries in this selection. Each group uses that same denominator so its contribution can be compared with the total. Standalone boards show measured time only. |
| Focused test time | Total before and after test durations for accepted proofs. This can overlap the repair effort. Failed attempts without accepted proofs and the additional cost over earlier practice are unknown. |
| Unnecessary design pauses | Owner-assessed verifier repairs marked **Unnecessary** divided by those marked **Useful** or **Unnecessary**. Count the latest review per repair. A pause may concern more than one repair. Unassessed repairs are excluded and no assessments gives N/A. |
| Repair share of Crew time | Distinct timed repairs performed in the selection divided by all closed Crew turn durations, including reporting. This measures agent effort. Parallel work overlaps in elapsed time. A board can show an incoming repair from another board in the evidence without charging that time to its own members. |
| Internal repair rate | Distinct originals linked to at least one reporter addition or service repair divided by merged originals. Dropped pieces, planning splits and ordinary retries are excluded. |
| Escaped defect rate | Distinct originals with a linked Verify request marked `product` divided by merged originals. This measures defects found at Verify. Test, evidence and unclassified findings stay visible and affect first-pass yield. |
| Rework effort | Sum of closed developer turns attributable to distinct repair pieces. A single fix for two findings costs time once. The timed count excludes pieces without closed turns or with shared turns. The total measures effort, including useful work that fixed a problem. |
| Repair attribution | Linked repairs divided by repairs that need an original. Includes inferred links. Documented baseline and infrastructure exceptions stay in the captured total. Inspect **Original work**, **Repaired by** and **Requested by** separately. An unknown team can mean an individual assignment. |
| Cost per verified outcome | Reported local Crew spend across the selection, including failures, divided by verified outcomes. Requires at least one verified outcome and full turn pricing for every workflow, with no unresolved turns. Excludes costs outside Crew. |

A merged original is a work piece outside a follow-up round, excluding internal repairs. Count each original once in each applicable rate. A piece can need both kinds of repair. An unlinked repair remains visible and can make first-pass yield look too high. Check attribution coverage before comparing teams. For example, three internal repairs with one unique match give one affected original and 1/3 attribution coverage if all three need originals.

A solo repair uses active time from the recorded developer attempt, excluding waits. An attempt or piece shared between new and reopened work stays untimed unless its entire duration already qualifies as confirmed repeat implementation. Inspect untimed counts before comparing results. A zero denominator or missing evidence shows N/A. Compare like workflow revisions and purposes, checking active time, first-pass yield, escaped defects, failed and stopped runs and missing attributions alongside the new measures.

### Investigating a repair

Open **First-pass quality → Show evidence → Pending review** on the workflow run. Use **Original work** to inspect a piece, its covered units, recorded commit and full board/piece reference. **Review** saves a classification, original references and a private reason. For a verifier repair, choose **Useful** or **Unnecessary** under **Design pause** only if you observed that pause. Choose **No pause or unsure** to omit the assessment. A correction appends a version. If another reviewer saves first, reload the evidence before trying again. Use the workflow view for comparisons across boards. The same reviewed repair can appear on both its originating and fixing boards.

| Accountability check | What must hold for a complete assessment |
| --- | --- |
| Captured | One distinct row per non-dropped internal repair and per verifier step, attempt and check in the selection. A board includes only verifier links back to that board. |
| Classified | Every request has an evidenced classification other than `unresolved`. |
| Linked originals | Every applicable request has an original. Only `infrastructure` and `baseline` are exempt. |
| Pinned assignments | Every linked contributor has its original agent and revision and, where assigned, team and revision. Crew also requires the member. Standalone Crew has member identity only. |
| Pending review | Zero missing, ambiguous, inferred, unclassified or incompletely pinned attributions. |
| Duplicate effort | Zero excess milliseconds when the aggregate is compared with distinct fixing pieces. Several findings can share a fix. Unknown effort stays unmeasured. |

These checks describe the evidence available at the time of the read. A complete assessment does not certify that the work passed verification or that every repair was preventable. An unresolved cause stays visible without triggering retries or delaying repairs. The workflow still requires its normal acceptance evidence. A journal write failure prevents dispatch.

**Where the evidence comes from**

- For a local workflow, CodeDeck checks historical commits in the home repository recorded at launch. Removing or reusing the task checkout leaves that lookup intact. A verified delivery requires matching candidate content and a unique earlier source for the replaced lines. If Git objects have been pruned, the report can still use explicit references and saved reviews. A file match alone cannot confirm an origin.
- Crew records the covered units and first claimant before implementation. Submission identifies the contributor for completed work. A later reassignment can change the submitter. For missing work the initial owner matters. Newly recorded merges include the submitted commit, actual changed paths and available post-change line ranges. Deletion-only changes and binary files can lack lines.
- The reporter names merged originals on this board, including earlier rounds, with `crew piece add --repairs P1,P2` alongside the usual arguments. A linked repair can use its goal as evidence. For multiple findings or inherited work use `--findings` with `--classification <cause> --reason "<evidence>"` as described in the [Crew guide](../crew/README.md). Confirming the cause with the same original pieces keeps each finding visible. Unassigned findings still need review. Shared time counts once. For missing work use `--classification missing --check-id T1 --reason "required unit has no implementation"` with T1 covered by the repair. An integrated check failure creates a service repair with a private failure record and command fingerprint. It starts unresolved.
- A developer records `DELIVERED 1 AC-1` in the handoff for a check implemented on attempt 1. A verifier records `REPAIR 1 AC-1 | src/app.js:23 | observed failure`. Add `REPAIR_ORIGIN 1 AC-1 <board-uuid>/P1` once per known original and `REPAIR_CAUSE 1 AC-1 implementation | observed evidence`. Cause and the existing `IMPACT` marker answer different questions. A cause explains the repair. Impact describes what failed.
- The engine journals requests before sending work back, including closure failures that have no explicit repair line. A repeated check on the same step and attempt counts once across passes. A new attempt counts separately. Advancing a phase, quoting examples, stopping on a repeated decision and retrying the verifier alone create no additional developer request.

**How to resolve uncertainty**

Choose `implementation`, `missing` or `integration` for evidenced work. Supply comma-separated board UUID/piece references for multiple contributors. A reviewed reference can reach an earlier board with the same recorded workflow. For a single workflow step use `step/0/1` for the first step, first attempt. A prior written handoff and matching assignment are required. Select `specification` for a requirements or planning mistake and `verification` for a checking mistake. Select `baseline` or `infrastructure` with evidence when there is no responsible work item. Keep `unresolved` when evidence is insufficient.

A unique earlier file, line range, unit or common developer assignment can suggest an owner. Such matches require review. Explicit references take precedence, and one invalid reference prevents partial attribution. Historical Crew records can lack a workflow or classification. The report preserves those gaps. A later assignment never supplies an earlier identity. Only a unique subsequent follow-up on the same file supplies inferred fix effort. Review reasons, filenames, prompts and note bodies stay out of the dashboard response.

**Linking historical follow-up effort**

For work that predates explicit issue links, compare the verifier request, dispatch, assignment and merged change. Record confirmed links locally in `~/.codedeck/effort-reviews/<workflowRunId>.json` (maximum 4 MiB). Use one object with `version` set to 1, the exact `workflowRunId` and a nonempty `links` array. Each entry has these fields.

| Field | Evidence |
| --- | --- |
| `crewRunId`, `pieceId`, `round`, `commit` | Exact board, piece, round number and submitted commit from the merged follow-up. |
| `issueIds` | Distinct canonical verifier row IDs from the workflow quality response. List all issues addressed by this piece in one entry. |
| `activity` | Primary activity, one of `implementation`, `test`, `documentation` or `evidence`. |
| `reason` | Private evidence for the association, up to 1,000 characters. |

Cover every external follow-up in each reviewed board round and every canonical issue in the corresponding verifier attempt. A piece must have measured effort and must fall in that request's dispatch interval. An invalid review fails the whole read. Native links, internal repairs, original assignments, durations and classifications cannot be overwritten by this file. The report counts each board and piece once, including when several issues share the fix. Compare distinct pieces before and after review because earlier file matches may already have contributed time.

**Reading an active workflow**

The monitor samples every ten seconds. For a single open workflow that remains pending or running with the same status and stop reason, a newer stored update can be read immediately. The response uses the read time. A changed outcome, a backwards timestamp or a stale settled run still returns HTTP 503. Revision comparisons require all selected runs to match the same sample.

### From a signal to a decision

1. **Observe.** During a weekly review, the workflow owner records the revision, purpose, sample size, affected IDs, baseline, quality gaps and any owner feedback. Use the existing card signals to choose where to look. Small or dissimilar samples are leads.
2. **Choose one change.** State a hypothesis, target, review date and guardrails. For example, if Develop repeatedly times out, try a smaller assignment on comparable tasks. Set a target for fewer repeat attempts while protecting verified yield, escaped defects and owner wait.
3. **Test and review.** Keep the workload, agent versions, verification rules and budget comparable. For a Crew trial, pair the same scope with one developer in the same harness. Record total effort and usage coverage alongside elapsed time. Compare the next independent sample, avoiding overlap with the baseline.
4. **Act.** Keep, revise or undo the change based on evidence and owner feedback. If quality or measurement coverage fell, investigate before crediting a speed gain. The scorecard stays available after the time-bound experiment ends.

## In-app alerts

Keep CodeDeck open to see alerts for work runs and new evaluation incidents. Evaluation alerts are labeled separately and do not increase the Work badge. The server samples every 10 seconds and the browser checks every 10 seconds after the previous request finishes. Allow about 20 seconds plus request time. A short-lived condition that clears between samples may be missed. If collection fails, the sidebar shows **!**.

On opening CodeDeck, live incidents are shown immediately after loading. Earlier recorded incidents remain on their cards. New alerts identify the workflow, revision, step, run ID, reason and suggested action. Use **Dismiss** to silence that incident until it clears or changes. This does not acknowledge the underlying issue for other users. Refreshing the page resets dismissals.

- A running step with an unchanged screen outside the ready prompt uses the configured stall warning timeout. Check terminal output before restarting. A quiet command can still be doing useful work.
- Three distinct consecutive attempts at one step, a round with no progress reported by the engine, and a stop for lack of progress warrant inspection. Productive loops alone do not trigger alerts.
- With fewer than five timed completions or no positive median, two hours of active execution triggers a check. With a usable baseline the threshold is twice the median.
- Two failures at the same step among the five latest settled outcomes indicate repeated failures. For a trend warning, the alert identifies the latest contributing observation. For completion risks, the step is where the run finished. Inspect the underlying review and verification evidence before attributing the issue to that step.
- Input requests, approvals and round limits are decisions for the owner. A quality warning signals a possible gap. A filename such as `evidence.py:231` in an executed test trace no longer counts as a pending check. Report-only workflows match the review to its attempt since they do not produce a delivery candidate.

## Reading the evidence

- **Delivery** checks the final verification decision and latest snapshot. Structured PROOF lines use the recorded outcome. A scenario describing a potential failure can pass. Malformed proofs, failing outcomes, flaky results and independent warnings in prose still require inspection.
- **Report** checks that the final report exists and that the required review attempts have structured findings. High and critical counts describe the reviewed work and may repeat across reports. Explicit severity totals and “no findings” claims are compared with the findings. This check cannot establish consistency of every sentence.
- **Older Review only runs** sometimes stored just a reconciliation marker after an empty initial review. Quality and Performance reconstruct findings from the archived independent review when the final report corroborates each numbered finding by severity, file and overlapping lines. The attempt, pass, candidate and snapshot must match. Explicit structured results take precedence. The original records stay unchanged.
- **Evaluation** separates benchmark execution from Work. The frozen, read-only, single-round historical benchmark uses the matching verification report and audit sequence to credit a report delivered before a manual stop. The recorded status stays visible. Replay incidents include older execution errors even when the completion rate uses only ten outcomes.
- **Exceptions** show accepted owner checks, baseline failures and explicit deferrals. A later passing check must match the same run, candidate, snapshot, step and check ID. Grouped aliases all need evidence. Resolution alone does not rewrite the original closure. A failed retest warrants attention.
- **Cause** identifies the likely source using recorded errors and run state. Provider, verification, infrastructure, agent and owner signals have distinct guidance. Unrecognized step failures use the general workflow category. Inspect the underlying run before attributing fault.

## Round limits and verification progress

Use **Settings → Workflows → Defaults** to set the overall ceiling, rounds per development phase and rounds without progress. The defaults are 40, 3 and 2. In the workflow builder, edit a loop's individual fields to override them or choose **Use global** to inherit again. Clearing the phase field disables phase budgets.

Existing phased loops inherit the defaults. Existing loops without phase budgets keep their overall ceiling. A work run records the effective values at launch. Changing settings leaves those values in place. If an older run paused at its Final checks phase limit, explicitly continuing it applies the current limits and counts the paused round once.

Final checks use the rounds left under the overall ceiling. If two consecutive verification rounds show the same unresolved problem after a repair, the run pauses. A passing retest of a failed check for the same risk or a distinct new failing check with a separate procedure can demonstrate progress. Keep check IDs stable and account for earlier failures. Source edits or reworded notes alone do not demonstrate progress. The pause message identifies the attempts to compare.

### Repeated failures and the cost of another repair

[Executable repair checks](executable-repairs.md) begin at the first product repair. The workflow verifier supplies a stable rule, a failing example, an adjacent case and a passing control. The developer or Crew proves the old and new outcomes with focused tests. The verifier retains an independent example and runs comprehensive checks. Standalone Crew keeps its full checks.

In a work run, the engine compares accepted handoffs from the same verification step. A product failure on the same task or requirement and repository file in two rounds pauses the next automatic repair for **Design review**. The rounds may be separated by other work. A successful retest of an earlier probe does not cancel a new failure of that rule. Multiple probes or aliases in one round count once. An interrupted attempt, a rejected progress snapshot, or a test-only or evidence-only issue cannot supply a second product failure.

Start each repair reason with a reference such as `Task 2.3, ` or `Requirement REQ-7: `. Add `PREMISE 2 check-id stable-rule` on a separate line. The number is the Verify attempt. Reuse the stable name for the behavior even when the task, check or file changes. The pause lists the path the rule took across the tasks. The engine keeps the original checks and cases for the repair.

For older reports, the engine strips line numbers from paths and compares task and file. In consecutive accepted rounds it can follow a move within the same directory and file extension. A same-task file move requires an established recurrence and a shared dotted check prefix. Across tasks, the final segment of both dotted check IDs must appear in both `CASES` rules alongside another shared term. The failing cases must also share a term other than that segment. Only canonical checks supply this evidence. A shared passing control is insufficient. Ambiguous moves and conflicting stable names stay separate. Different vocabulary can still hide a recurrence. A match calls for review and does not establish a shared cause.

Review the affected rules and attempts in the pause message. **Resume** sends the developer the prior check IDs and current findings. The handoff must identify the cause and design change in a `DESIGN` line per rule and name a passing `REGRESSION` test for every recorded case, including cases that passed, plus a positive control. The same named case can reuse its test across rounds. For rounds without recorded cases, name one test per failed round. The prompt supplies the exact lines. Crew runs targeted tests. The engine checks the reported coverage and the workflow verifier independently evaluates the fix and runs full verification.

Each verifier loop also has a **180-minute active budget**. The clock includes verification and subsequent repair work, excludes initial development, owner waits and clean phase handoffs, and counts interrupted work through the last recorded activity. At a failed verification boundary, the engine asks the owner before starting another repair if the budget is spent. It lets a running check finish. **Resume** after the budget message grants a fresh block. A design review by itself leaves the remaining time unchanged. Existing round limits still apply.

A full suite that fails only on tests that already failed before the change does not start another round. Verify runs the same suite on the base commit and records the result as proof, and the run pauses for you. Defer the check with a reason and choose **Resume** to close the run as deferred. The deferral covers the failure you saw: if a later pass reports a different one, the run asks you again. Without that proof, or with any failure that the base does not have, the suite goes back for repair as before. CodeDeck checks that the proof names the same command, base and failure text. It does not compare the lists of failing tests itself.

### Repeated failures in an adaptive run

An adaptive delivery has no Design review pause. Its members keep one chain of attempts per rule instead: the first repair, a changed design, one specialist, then a question to the owner. See [the differences](executable-repairs.md#in-an-adaptive-run).

- The two stops for a whole run without progress stand down only while every finding is a product rule of that ledger. One maintenance finding among them brings them back.
- The 180-minute active budget, the round and phase limits and Stop stay as they are, and come before the next repair.
- Repair records and answers are no part of the times, tokens and costs of an objective. The members' turns for a repair are counted like any other turn.

Not covered: the figures do not say what one rule or one attempt cost. The question in Blocked work names the minutes of each attempt, not its tokens or cost.

## Continuous improvement for one workflow

- **Task → Performance** shows the revision pinned when that task began. The panel remains available without a speed warning. Open it to see the objective, likely bottleneck, proposed experiment and measurable target. **Show runs** opens the supporting evidence. A new task may await its first 10-second sample.
- **Workflow builder → Revision history** opens the current definition's analysis over the whole window, with a [time frame](#time-frames-in-revision-history) to choose. Choose another revision in the table to see its recommendation, results and evidence. History stays separate by workflow ID and purpose. The sidebar counts each affected workflow once.
- **Improvements → Workflows → Continuous improvement** lists the latest work revision for each workflow. The workflow and revision filters narrow the list. The date inputs control the existing review reports. Recommendations always use the monitor's evidence windows. Open **Performance → Revision comparison** for evaluation runs.

Each refresh compares a revision with the nearest lower revision that has runs for the same workflow and purpose. It skips unused definitions as baselines. With no earlier sample the verdict is **Baseline**. With fewer than five settled outcomes on either side the verdict is **Learning**. Both completion and verified completion use settled outcomes as their denominator in the history table. The dashboard also shows verification coverage among completions.

A change of 10 percentage points in either rate or 20% in median active time counts as a directional change. Timing comparisons require five timed completions on each side and a positive earlier median. Opposing signals give **Mixed**. Lower verified completion, unknown verification, quality risks and confirmed escapes block an **Improved** verdict. **Steady** means the measured differences did not cross the thresholds. **Regressed** means at least one measure worsened beyond its threshold with no offsetting improvement. These rules are decision aids for small samples, not a significance test.

The monitor also checks the earlier revision's specific target independently. For example, two user stops among five recent updates suggest checking prerequisites at launch. The following revision needs five finished runs among its five latest updates to test whether fewer than two were stopped by the user. A pending check reports the available sample. A met target does not prove the change caused it. Targets and recommendations are recomputed from the current evidence on each refresh, so later defect reports or resumed runs can revise the conclusion. There is no automatic editing, model invocation or approval.

### Time frames in Revision history

**Latest 10 runs** is the view the window opens on, and the one behind the verdict on its button. **24 hours**, **7 days**, **30 days**, **90 days**, **All time** and **Custom** recompute the comparison, the table and **Show runs** for that period.

- A run belongs to a period by its last update. Custom dates are days on your own clock, and both days count.
- A period counts every settled run in it, not only ten, and its medians use every timed completion. Its figures therefore differ from **Latest 10 runs** even when both hold the same recent work.
- Only revisions with runs in the period are listed, and a revision is compared with the nearest lower one that has runs there.
- The bottleneck, hypothesis, target and the follow-up of the earlier target keep their windows of ten and five, applied to the runs of the period.
- A user stop counts as recovered also when the completion that recovered it came after the period.

The period is not remembered: the window opens on **Latest 10 runs** again. The Performance page, alerts, the sidebar count and Improvements do not use it.

## What counts as success

The goal is dependable completion with evidence, within a reasonable amount of execution and owner time. Completion is an operational outcome. Verification means the run reached a recorded final decision against the latest quality snapshot. Neither establishes deployment, customer satisfaction or business value. Evaluation runs describe execution of the evaluation workflow. The evaluation's own rubric determines whether the agent succeeded.

The server computes the scorecards at startup and every 10 seconds, even with no browser open or reviewer model configured. It reads existing records, keeps the current analysis in memory and rebuilds it after restart. The dashboard polls every 10 seconds and timestamps each response. A failed collection makes the report unavailable until a successful refresh. A browser that still has an earlier result labels it as stale on a failed read.

## Objective accounting

A run started with the `objective` field is counted under one objective together with the runs that continue it and the fix runs linked to it. Runs without the field are not counted. A run of the Adaptive workflow needs no field: CodeDeck starts it as a new objective when the start names none. See `api-standards.md` for the routes; the rules are in `server/pipelines/objective-accounting.js`.

| Figure | Rule |
|---|---|
| Agent time | The sum of each member's measured intervals. One member's own overlaps count once. |
| Active time | The union of all intervals. Wall time runs from intake to verification. Owner wait is no agent time. |
| Container agents | A step run by an agent that launches others adds no time or tokens of its own. Missing member receipts are a gap. |
| Tokens | Input plus output. Cache reads are inside input and reasoning inside output. Cumulative session counters are differenced; a decrease is a gap. Shared usage counts once. |
| Missing figures | An open turn, a null time or a missing count is a gap and the figure is marked incomplete. A null cost stays null. Nothing missing counts as zero. |
| Corrections | A superseded receipt leaves the totals; both stay recorded. A replayed receipt adds nothing. |

| Outcome | Rule |
|---|---|
| Accepted objective (success) | Every original criterion met, verification `verified`, no confirmed reopening within `windowDays` after verification, and the owner has not withdrawn it. |
| Cohort | Objectives registered in `[from, to)` UTC. Evaluation runs never mix with work. Failed, refused, stopped and abandoned objectives stay in it with their effort. |
| Maturity | Failed and stopped objectives count at once; verified ones once the reopening window has passed. |
| Ratio | Agent time of the cohort per successful objective, with status `complete`, `incomplete`, `immature` or `undefined` (nothing succeeded). |

### Recorded decisions

- **Owner acceptance is optional.** An objective without a decision is not removed from the successes or the denominator. A withdrawal does remove the success. Requiring acceptance would make every unreviewed result read as a failure.
- **The cohort endpoint was added.** `GET /api/pipelines/improvements/objectives` was not in the specification's endpoint list. The ratio is defined over a cohort, so it is computed by the server rather than assembled by a client from single objectives.

### Rollback limit

Accounting adds no tables: it appends the kinds `objective`, `measurement` and `acceptance` to the quality journal, and `reuse`, `recovery`, `answer`, `clarification` and `board_visibility` for adaptive runs. An older build does not know these kinds and reports the quality records of runs that opted in as corrupt. Runs that did not opt in are unaffected. Keep the database and go forward again to read them.

## Adaptive workflow

The [product overview](steering/product.md#adaptive-workflow) says how to start it, and [the API standards](steering/api-standards.md#adaptive-workflow) hold the contracts.

### Reading what a run cost

Open the task. **Objective result** has the agent time, wall time, active time, your waiting time, tokens and cost of the whole objective, with its retries and repairs.

- Agent time is effort, wall time is how long you waited. A peer can shorten the wall time and raise the agent time.
- "Incomplete" or "Not recorded" means that turns are missing from the figure, never that they cost nothing. The count of turns says how many. Do not compare an incomplete cost.
- Compare over a period under **Objectives**: agent time for each successful objective, with the failed and stopped ones left in. One run proves nothing.

Why a peer joined, what a member investigated and which checks were reused is under **Adaptive activity** in the task view, with a filter by kind. The same records are served by `GET /api/pipelines/runs/:id/adaptive/records`.

### Verification attempts

In Adaptive delivery, Verify runs a test correction in its disposable workspace, which has its own copy of the installed dependencies. An accepted correction produces a new candidate digest, which a fresh Verify attempt must check. Use the attempt and candidate digest when reading evidence for a correction. A test-only issue cannot supply the second product failure that triggers a design review.

### Reviewing a proposed change

1. **Trust reviewers.** In **Improvements → Trusted agents**, add saved Claude Code or Codex agents whose command names a model, and put them in order. A reviewer is pinned at its revision: after a change of the agent, choose **Refresh revision** and save. An empty list switches the review off and leaves everything else working.
2. **Independent review.** CodeDeck asks one trusted agent that is not the proposer, one on a different model first. The reviewer gets the problem, the change and the evidence, not the proposer's reasoning. The result is under **Independent corroboration** on the proposal.
3. **Trial.** In **Experiments**, save a plan with the independent verifier, a different Developer, 5 to 20 cases and a daily cap. Then choose **Start controlled trial** on the corroborated proposal. Nothing is spent on a trial before that. Both arms use the same two agents.
4. **Adopt.** **Approve workflow edit** appears only after a completed trial that recommends the change. It makes one new revision. A run at work keeps the revision it started with.
5. **Undo.** **Roll back adoption** restores the earlier instruction as a new revision. It is refused when the workflow was edited after the adoption: edit the step by hand then.

A disputed or insufficient review withholds the proposal. An unchanged proposal is not reviewed again to get another answer, and a reviewer that failed is not asked again for it until the list of trusted agents changes. Reviews share the limit of six workflow review calls a day.

### Agents that take turns to start

The agents of a Crew profile [take turns](../crew/README.md#who-starts-a-run) to start a run. That makes them comparable: over time each gets a similar mix of easy and hard work. **Settings → Agents → Crew** shows under each agent what it has to show for the runs it started, and marks one that is not holding its place. **Run workflow** repeats the mark for the profile that will build.

| Shown | Meaning |
| --- | --- |
| Sent back per run | The measure: how often the independent check returned the work for repair, on average. A round counts once, however many defects it found |
| Completed | Checked runs that completed. Stopped and failed ones stay in the total |
| Time a run | The time all members spent, added up. Read it beside the measure: an agent can be sent back less because it costs more |

- **What counts.** Runs of the last 10 rotations that one agent started alone, that have ended and that the independent check has judged at least once. Evals, runs in progress and briefs typed by hand count as started only.
- **When an agent is marked.** It has at least 5 checked runs, the others have at least 5 together, its runs are sent back at least twice as often as theirs, and at least once more per run.
- **What to do.** Raise its effort. If the same model already started with less effort in this profile, or there is no higher one, replace it. Both make a new agent, which starts without a record. CodeDeck changes nothing by itself.

The thresholds are provisional. They were chosen by simulation from seven runs, all started by one agent. If future runs vary like those, about 1 in 25 profiles of three equal agents gets a wrong mark within 10 rotations, and an agent that is sent back twice as often is marked in about half the cases after 5 rotations and 7 in 10 after 10. When single runs vary far more, wrong marks become common. Review the thresholds once each agent has 5 checked runs, and look at the marked runs before you replace an agent. A result shared with peers says less about the starter than one it built alone. A checker may also be milder on work of its own model family, so use the same checker for all of them and read a small lead of its relatives with care.

### What is not covered

- The four journeys run with scripted members and a scripted verifier, not with real agent CLIs. They show that the rules hold, not that the workflow is faster or better.
- A failed approach that is only worded differently is not recognised as the same approach.
- The review judges the evidence it is given. A trusted agent on the same model can share the blind spots of the proposer.
- The owner check of these routes looks at browser headers. It is no sign-in: a local process can send them.
- When Verify gives COMPLETE while a later phase is open, the run ends in an error that names the open task. **Resume** goes on.

## Signals and decision rules

Each group uses a workflow ID, the revision pinned when the run started and its purpose. A renamed or revised workflow cannot inherit a speed baseline from another revision. The All revisions view includes unused current definitions. Projects, teams and task sizes can vary within a revision, so a signal is a reason to investigate. It does not establish the cause.

| Signal | Measurement and proposed intervention |
| --- | --- |
| Completion | Count completions among the latest ten completions, errors and non-user stops, ordered by last update with run ID breaking ties. Below 80% after five outcomes triggers action. At the floor, one miss in five still warrants review. |
| Quality | A single risky completion in that window triggers action. Accepted deferrals alone stay flagged and unverified without raising a defect alert. Check accepted limits, deferred or blocked checks, inconsistent or missing required closure, corrupt evidence, urgent learning signals and confirmed escapes. A flag can indicate missing records. Inspect the underlying work before calling it a defect. |
| Verification coverage | Verified delivery requires a matching final snapshot and a verified completion closure with no risk flag. An ordinary completion without a verification decision is unknown. Unknown evidence precludes a stable rating. |
| Flow | Report median active time and owner wait for up to five recent timed completions in the outcome window. Compare with the preceding five timed completions from the same group. A rise of at least 50% over a positive prior median warrants review. An active run at twice a positive recent median or a median wait exceeding execution also warrants review. Each timing decision needs five observations in each window used. |
| Interventions | An interruption, pending decision, error or non-user stop warrants review. Two unrecovered user stops among the five most recently updated runs prompt a check for abandonment. All stops remain recorded. A verified or deferred completion started later on the same task, project, input, purpose and mode clears that stop from this warning. A user stop stays out of completion arithmetic. Resuming updates the same run once. |
| Rework | Count runs with recorded loop rounds in the outcome window. Iteration can catch defects and is never penalized on its own. |

**Action needed** takes precedence over **Watch**. **Learning** means too few observations or insufficient verification or timing coverage for a stable judgment. **Stable** requires five timed completions, all recent outcomes verified and no higher priority signal. The preceding ten settled outcomes are labeled baseline for outcome inspection. Timing windows are sampled separately. All-history counts include active runs, owner waits and limit pauses, interruptions and user stops.

## Change and execution

Treat these thresholds as starting hypotheses. Five observations keep one extreme duration from defining the median. Ten outcomes give one miss a weight of ten percentage points when the window is full. The 80% floor allows two misses in ten before escalation, while a single quality concern overrides the rate. The 50% and twofold ratios separate a shift in typical time from one unusually long run. These are operational tolerances, not statistical confidence limits.

The workflow owner can use a weekly review to turn a breach into one measurable improvement. For example, if six of ten runs finish, inspect the failing steps and ask why users stopped related runs. Test one change through **Improvements**. Aim for at least eight of the next ten comparable outcomes complete with zero flagged completions, and check how many have evidence. Compare the old and new revision cards deliberately. Keep the change only when the evidence supports it. The monitor never edits definitions, resumes runs, buys model calls or sends external notifications.

## Evidence and implementation

- The [monitor](../server/pipelines/performance-monitor.js) reads run state and pinned definitions from the run store. The [clock](../server/pipelines/run-clock.js) supplies status transitions. Running time excludes pauses and owner wait. Only input and approval count as owner wait. No initial clock means timing is unavailable.
- The quality journal, current improvement outcomes and active confirmed defect links supply quality evidence. Learning flags can arrive after a run ends. Later confirmation or withdrawal of a link is checked every refresh.
- The [scoring rules](../server/pipelines/workflow-performance.js) return counts, medians, evidence windows and a recommended action. There is no individual performance ranking.
- Run the [Chrome check](../client/e2e/workflow-performance.mjs) with `node client/e2e/workflow-performance.mjs` from the repository root with Playwright and Chrome available. Its fixture serves browser requests in memory.

## Reducing repeated work

CodeDeck uses the same dispatch rules across work workflows with verification notes. The rules act on new dispatches. They do not change saved definitions or remove acceptance criteria.

- **Verification scope.** Test the current phase, failing probes and affected interactions first. Independent Test derives its own cases before it receives previous findings. When a phased plan still has open work, the Test protocol defers the final suite template. The closing gate still checks the required suites on the final candidate. A prompt cannot prevent an agent from independently launching extra commands.
- **Demonstrated repairs.** Local verification can attach up to four single-file patches from disposable trials. Each needs a matching REPAIR ID, the original source and patch hashes, a probe, failing and passing exit codes, and the receipt hash. CodeDeck validates the files and runs `git apply --check`. Development receives the references and must independently reproduce the failure and retest the authorized change. Reported probe results are agent evidence. The controller never executes probe text or applies a patch.
- **Test time.** Add a line such as `TIMING {"test":"client.checkout.unit","durationMs":12800}` for a measured suite. Use stable identifiers for the same scope and options. Exclude sleep and idle time. CodeDeck flags a duration strictly above twice the median of the previous 3–10 observations for that workflow, project, host and test. Evaluation runs are excluded. The task displays up to three warnings. Further dispatches request investigation until a comparable result recovers. Missing timings are unknown.
- **Repair loops.** Add one line such as `IMPACT 2 AC-1 test` per current repair. Use `product` for any product defect or uncertainty. Use `test` or `evidence` only for maintenance. Two consecutive fully classified maintenance rounds pause the loop for inspection before another developer pass. Product findings, unclassified findings and new phases break that sequence. Existing limits, owner decisions and unchanged-source guards still apply. Resume continues the work with all final checks intact.
- **Developer comparisons.** In **Improvements → Experiments**, select a workflow with a Developer step before the first gate. Choose the baseline preset and **Compare Developer with**, select 5–20 ready cases across the four required categories, then authorize a daily run cap. A saved version queues one comparison before prompt trials under the same cap. Each case uses two runs from the same starting commit, alternating which preset goes first. Only the Developer preset varies. A recommendation requires at least 10% less total active time, wins on at least 80% of pairs, successful candidate cases and all existing quality safeguards. The evidence does not switch agents. Changing the plan or its pinned inputs invalidates the comparison.

## Performance API contracts

`GET /api/crew-performance` reads the local CLI's read-only snapshot. Use `page` 0–100000 (default 0), `size` 1–100 (default 20), optional exact run `status`, and `sort=createdAt,asc|desc` (descending by default, then ascending ID). The standard page envelope adds `asOf`. A missing store yields an empty page. Invalid queries or request bodies return 400, unknown subpaths 404, other methods 405 and an unreadable report 500. Errors carry traced Problem Details. [Response contract](../shared/crew-performance.mjs).

`GET /api/crew-performance/effort` requires exactly one UUID filter, either `workflowRunId` or `crewRunId`. The same paging, snapshot envelope and traced errors apply. Sort by `errorMs,desc` (default) or `errorMs,asc`, then by group identity. Each group contains a Crew, round, member and configuration, with the workflow run, zero-based step and attempt when recorded. The server looks up agent and team revisions by exact attempt. The report is read-only. Unknown attribution remains null.

`GET /api/pipelines/improvements/performance/components` requires `workflowId`, `revision` and `purpose` as for the runs endpoint. Optional `runId` (UUID) isolates an instance within the revision’s latest ten settled outcomes. Filter by exact `kind` and sort by `id` (ascending by default) or `name` with an ID tiebreaker. Use zero-based `page` and `size` 1–100 (default 20). The standard response includes `asOf`, per-component measures and at most ten supporting IDs per row. Unmatched groups return an empty page. Invalid filters return 400 and unavailable or changed samples return 503 through the shared traced Problem Details handler. [Contract](../shared/component-performance.mjs) and [metric definitions](#compare-workflow-instances-steps-agents-crews-and-teams).

`GET /api/crew-performance/quality` takes exactly one of `workflowRunId`, `crewRunId` or the complete set `workflowId`, `revision` (positive integer) and `purpose` (`work` or `eval`). Paging, sorting and traced errors follow the Crew run list. Use optional `source=internal` or `source=verifier` to filter requests, or `source=work` to inspect each merged original and its counts for both kinds of repair. Use `source=pending` for outstanding reviews. Use `source=crew`, `team`, `agent`, `member` or `model` for paged groups. Each group reports originals, first-pass count and the same millisecond fields as `summary.metrics`. The fields are `crewMs` (null if unavailable), `repairMs`, `implementationMs`, `repeatMs`, `linkedRepairMs` and `linkedRepeatMs`. Each group and the full summary also expose `prevention` with `firstRepairs`, `reopened`, `executions` (accepted proofs), `testMs`, `repeatMs` and `untimed` (repeat jobs without isolated time). For a workflow verifier repair, `PUT /api/crew-performance/quality/review` accepts optional `designPause` with the exact value `useful` or `unnecessary`. Omitting it saves an unassessed review, leaving prior versions intact. The latest assessment is returned on the repair row. The summary counts `prevention.assessedPauses` and `prevention.unnecessaryPauses` across all pages. The summary includes `prevention.failed` and `prevention.stopped` for unverified outcomes. The broader `prevention.repeatMs` already includes `metrics.repeatMs`. Never add them. Groups have a stable ID and a null creation timestamp. Sort by `createdAt` or `id` with `,asc` or `,desc`. The [response](../shared/crew-quality.mjs) includes the selected source and a full-selection summary on every page. Without a source filter each internal repair or verifier request appears once, with all its linked originals. A missing workflow instance returns 404. An unavailable workflow snapshot or a changed workflow version returns 503.
