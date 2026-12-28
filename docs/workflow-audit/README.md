# Auditing workflow behaviour

Start with the [coverage register](register.md). Look up the outcome at risk, who may change it and which test should catch a violation. The [discovery log](discovery.md) records the initial gaps and the experiments that followed. [Workflow performance](../workflow-performance.md) defines the measures used to compare a run, step, Crew, agent or team.

## Five phases

1. **Inventory the operations.** Follow the request from launch to final acceptance and cleanup, including terminal reuse, parallel work, approvals, time limits, reports and learning. [The snapshot](operations.json) records named functions and methods, selected calls such as writes, launches and timers under their enclosing scope, and explicit event and command keys. Repeated entries preserve counts. The file list and side effect vocabulary live in [the scanner](../../scripts/workflow-audit.mjs). A shared module is also scanned when a scanned source imports it, directly or through another shared module, so it needs no list entry; a dynamic import whose target is not a literal fails the scan. Check new folders and aliases when reviewing a change.
2. **Write the promises.** Derive the expected outcome from product decisions and specifications. Separately inspect successful and interrupted traces. For each operation ask who owns it, what can run concurrently, how progress resumes, what may be charged, what evidence survives and what can never happen. Open a question in the discovery log when intent is unclear. Prioritize loss of work, false acceptance, duplicate paid work, indefinite waits and wrong attribution.
3. **Link the evidence.** Assign a stable ID, responsible component, risk, rule, source paths and proof pairs in [engine](engine.json), [support](support.json) or [Crew](crew.json). Each pair refers to a test path and literal title fragment. [Map](mapping.json) every event and command to its primary rule. Read the assertions for each rule, including forbidden effects. File membership by itself only identifies an area to review.
4. **Challenge each gap.** Establish a valid trace. Change one prerequisite, vary ordering on both sides of a write or external effect, and retry twice after restart. Compare the actual persisted result, session ownership, charges and effects with independent expectations. Record any failing assertion, fix the cause and keep the counterexample. Check the surrounding callers of shared helpers.
5. **Check for drift and weak assertions.** CI runs the premise suites and audit on pull requests and main. The audit checks the inventory, mapping, rendered register and proof declarations, runs linked cases with one worker and requires passing results at the declared paths. Each Crew command needs its own acceptance and rejection cases. [Fault probes](../../scripts/workflow-faults.mjs) then change one expression in memory per process. Only a failure of a targeted assertion after a passing control counts. A timeout or import failure fails the audit.

## Commands from the repository root

| Command | Use |
|---|---|
| `node scripts/workflow-audit.mjs --check` | Inspect inventory and proof link drift without running Vitest. |
| `npm run test:premises` | Exercise the [scenario matrix](../workflow-premises.md) and companion integration suites. |
| `npm run test:regression` | Run the full Crew, server and client suites once each in sequence, reconcile the workflow proofs and run all fault probes. |
| `npm run audit:workflow` | Test the auditor, reconcile linked test results and inject the registered faults. |
| `node scripts/workflow-audit.mjs --inventory` | Regenerate the source snapshot. Review its diff and account for each new operation before committing. |
| `node scripts/workflow-audit.mjs --render` | Rebuild the readable register after updating the rules, links, command map or probes. |

## Full regression with workflow verification

Use `npm run test:regression` from the Git checkout when both full regression and the workflow audit are required. It checks the inventory, runs each workspace with one worker, and checks the linked passing assertions directly from those fresh results. It runs every injected fault separately. The focused audit command remains available for audit-only work.

Keep the checkout unchanged during this command. Changes to source, tests, configuration or the audit register invalidate the run. The temporary reports are private to the command and cannot be supplied by a previous run. Docker tests, browser journeys and the client build are separate checks.

## How to read a passing run

Count each registered business rule once. Count separately the critical rules with a fault probe, observed failures, and open questions. Test totals overlap between commands. CI verifies the listed evidence at the revision under test. Coverage of the registered rules cannot estimate the number of unknown rules. Conditions inside existing functions, indirect effects, provider behaviour, user interfaces and omitted requirements need separate review. Review at least one clean and one interrupted trace when changing an ownership boundary. Keep the run, step, attempt, Crew, round and member identities separate. Leave missing attribution unknown.
