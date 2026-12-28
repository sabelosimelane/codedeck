# Testing the rule behind a repair

Start with the first product defect. A single failing example shows where the bug appeared. An adjacent example and a working control help tell whether a proposed change protects the rule in other circumstances.

This applies to new work attempts that send a verifier back to a development step with workflow notes, whether a single agent or Crew does the work. Crew also applies the checks to internal product repairs and standalone product repairs. Evaluation runs and historical instructions keep their original requirements.

## Before assignment

Use a short stable ID for the behavior. Keep it when a different task, path, check, agent or team exposes the same failure. For each canonical product finding, record the actions that depend on the rule and what varies between examples. For example, these lines could appear in the first verifier note alongside the normal verification evidence.

```text
REPAIR 1 AC-4 | src/packet.js | Task 4.5, trimming loses a later correction
IMPACT 1 AC-4 product
PREMISE 1 AC-4 advisor.correction
PROBES 1 AC-4 | text | select history and publish advice | equivalent wording before and after trimming
CASES 1 AC-4 | Preserve the correction or withhold advice | inline-code Swap after six continuations=fail; Substitute after six continuations=fail; in lieu of after six continuations=fail; plain Swap after six continuations=pass
```

Give three to six distinct examples with their actual baseline outcomes. Put the reported failure first and a working control last. Vary wording, order, size and formatting for text. Change state at the last wait before each affected action. Include repository checks triggered by edited files. The agent chooses the examples. The engine checks the structure, distinct names and recorded outcomes. A reviewer still needs to judge whether the tests exercise the right behavior.

Use `REPAIR_ALIAS` for additional checks of one defect and `REPAIR_ORIGIN` for each known original piece. Leave uncertain links open. A changed requirement needs both a specification cause and a separate `SCOPE` line explaining the new request. Infrastructure failures, established baseline failures and verification maintenance have their own classification.

## Execute the plan

1. Write all focused tests before editing the implementation. Use the runner path and individual case tokens supplied in the assignment.
2. At the Git root, run each case once on the same original checkout using the red stage. A known failure needs a named assertion failure. The control must pass. A missing dependency, a skipped test or an empty selection cannot establish the failure.
3. Apply the fix. Repeat each command with the green stage. Every case must pass on the same final checkout. Rerun the green set after further source edits. Changing a test or selector requires a new matched baseline.
4. Report a blocked check with the reason and seek a decision. Missing or stale receipts prevent acceptance. Keep the permanent tests in the repository.

For example, with the supplied runner path and the token for one case, use the following command on the old code. Repeat with `green` after the fix.

```sh
node "$runner" red "$token" regression.test.cjs correction_inline -- node --test --test-reporter=tap --test-name-pattern=correction_inline regression.test.cjs
```

The runner recognizes Node TAP, verbose Vitest with `--maxWorkers=1` and verbose pytest. Use one uniquely named assertion per invocation. Other reporters need a compatible adapter. The controller reads receipts and never runs commands from a note. Each receipt binds the assignment, case, test bytes, selector, command and Git-visible file snapshot. The snapshot includes untracked, nonignored files and excludes the workflow notes. The named test file has its own digest. Git-ignored dependencies and services are outside the snapshot. The protocol assumes a trusted test runner and checkout writer.

For an internal Crew repair, supply `--premise` with the rule key, rule text and cases. For an automatic standalone final-check failure, diagnose it and submit the object under `premise` with `crew premise --file`. Follow `repairProof` in `crew status`. For a split workflow assignment, the planner runs the shared red tests in the workflow checkout before assigning pieces. The shared harness lives under the run notes in `repair-tests/`. Members keep focused tests with their changes. The reporter reruns the unchanged harness after integration. Standalone Crew retains its comprehensive checks.

## Independent verification and recurrence

The workflow verifier owns full verification. Keep an adjacent case out of the developer brief. On return, report a fresh pass for each repaired rule before completion or phase advance. For example, use `HOLDOUT 2 advisor.correction | reordered correction at the trimming boundary | pass`. A failure goes back as a product repair with the same rule ID. The verifier reports this independent result. The engine checks the label and status but does not independently execute that case.

When a repaired rule fails again, review the earlier assumption, the new counterexample and every caller. The development assignment requires a `REDESIGN` line with the earlier assumption, structural change and affected callers. Follow any additional `DESIGN` and `REGRESSION` instructions in the prompt. Internal Crew uses the review fields `assumption`, `change` and `callers`. Earlier cases return as controls unless explicitly reproduced as failures. Prove the combined set before returning the repair.

## In an adaptive run

The [Adaptive workflow](steering/product.md#adaptive-workflow) keeps the evidence above and replaces the pause. In every other workflow nothing changes.

| | Existing workflows | Adaptive delivery |
|---|---|---|
| A rule fails again | The run pauses for **Design review** until the owner chooses Resume | The original developer must record a diagnosis with a changed approach and a regression for every case (`crew diagnose`) before finishing. The run goes on |
| It fails after that | It pauses again | One fresh specialist gets one attempt, then the rule is held for the owner |
| What waits | The whole run | The rule and what depends on it |
| What the owner gives | Resume | An answer in words, which allows one attempt |

The diagnoses are the source of the `REDESIGN` lines. `DESIGN`, `REGRESSION`, the red and green receipts and the `HOLDOUT` of the verifier stay required. An internal repair and a Verify finding of the same failure use one attempt together. After a Resume the red proofs are asked again for every rule of the repair, also for a piece that was merged already.

The crew's rules are in [its README](../crew/README.md#repairs-that-fail-again). A case found after the diagnosis is new: the repair cannot be finished until `crew diagnose` gives it a regression too, and the approach may stay the same for that. CodeDeck checks that the approach is worded differently and that each case has a named test. Whether the diagnosis is right is for Verify to find out.

Verify sends a product rule back only with a failing `PROOF` of the same ID on the current candidate. A fault of a test or its evidence is its own work. See [independent verification](steering/api-standards.md#independent-verification).

## Evaluate the change

Compare [workflow performance](workflow-performance.md) within the same workflow type and revision, with the verified, failed and stopped counts visible. Attribute a reopening to the first fixer and the later effort to the agent who performed it. A second report already open when the first fix closed cannot establish a reopening. The dashboard counts a reopening only after another accepted fix. An unresolved recurrence can therefore precede its appearance in this metric.

Compare measured repeat time per verified delivery with first-pass yield, overall active time, escaped defects, missing attribution, focused test time and owner assessments. Focused time covers accepted red and green receipts. It can overlap repair time and excludes discarded attempts. Owner assessments count reviewed verifier repairs. One pause can cover several repairs. Leave missing assessments and missing historical proof unmeasured.

The completed CodeDeck workflow provides a historical check of 11 repeat fixes totaling 1,718,830 ms and 36 first-pass originals out of 51. It predates executable proofs. The [engine replay](../server/__tests__/review-engine.test.js) uses the [historical packet fixture](../server/__tests__/fixtures/packet-retention.cjs) to reproduce three losses after six continuations and exercises a test-only candidate that withholds advice. The replay establishes that the gate detects these examples. It cannot establish how much time a live run would save.
