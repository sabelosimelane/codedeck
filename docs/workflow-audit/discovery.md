# Discovery log

The initial inventory starts at workflow definition and launch, follows the run state machine, step dispatch, owner decisions, terminal sessions, Crew scheduling and merge, then follows independent review, proof, closure, cleanup, and the records used to measure and improve later runs. Include failure, pause, transfer, recovery and cancellation at every boundary.

## First open questions from the inventory

| Premise | Evidence before this audit | Missing experiment |
|---|---|---|
| Linked integration belongs to one attempt. | Standalone crash recovery in crew/__tests__/recovery.test.js. Linked turns in server/__tests__/crew-live.test.js. | Interrupt linked integration across Git and SQLite, recover twice, check counts, broad checks and attribution. |
| Replacement after quota exhaustion owns the remaining pass. | Takeover and interrupted launch in server/__tests__/pipeline-run-engine.test.js. Synthetic accounting in server/__tests__/attribution-premises.test.js. | Deliver late output from the old session after takeover. Check dispatch, terminal authority and charges. |
| Cleanup may only act on the original checkout. | External release and real Git cleanup in server/__tests__/pipeline-run-engine.test.js. | Interrupt after successful removal and before persistence. Check retries with an absent path and a replacement. |
| Every transition has an explicit owner and legal starting state. | 22 handlers in server/pipelines/run-machine.js. 15 named in the original dedicated premise file. Related assertions for the other seven live elsewhere. | Map the existing assertions and exercise the other seven transitions directly with invalid predecessors. |

A missing experiment is a question until an assertion fails. Keep this starting point separate from the current register so changes to the evidence remain visible.

## Results of the first pass

| Test | Observation and disposition |
|---|---|
| [Linked integration](../../crew/__tests__/linked-recovery-premises.test.js) and [usage](../../crew/__tests__/usage-recovery-premises.test.js) | Four interruption points exercised with Git and SQLite. Merge counts survived recovery. A cumulative usage reading spanning two attempts charged the replacement for both. Preserve the aggregate and mark the ambiguous metric unknown for the attempt. |
| [Quota transfer](../../server/__tests__/pipeline-run-engine.test.js) | After takeover, both a late result and a delayed failure from the previous session left the new attempt in charge. Active time reconciled. No correction needed for those sequences. |
| [Cleanup](../../server/__tests__/cleanup-premises.test.js) | A lost completion write let a retry remove a replacement checkout. Reserve the revision before Git. A missing or malformed response leaves removal unconfirmed. A definite refusal remains retryable. The shared helper returns uncertainty to task callers so they retain partial progress. |
| [Transitions](../../server/__tests__/run-machine-premises.test.js) and [storage](../../server/__tests__/pipeline-run-store.test.js) | Matching invalid pass counters could authorize takeover. Validate the safe integer range at write, read and transfer. Zero is valid before a pass begins. |
| [Crew protocol](../../crew/__tests__/protocol-premises.test.js) | The validator removed rejected fields from the caller's plan. Reusing that plan could succeed. Normalize a private copy and check command identity and argument shape before dispatch. |

## What still needs observation

- Compare live linked runs with the earlier timeout trace. Measure developer time spent waiting, integrated work retained and verifier cost. Historical traces without turn links cannot supply attempt-level attribution.
- Probe additional critical rules marked with a dash in the register. Start with owner authorization, attachment identity and terminal reuse. A successful linked assertion does not establish sensitivity to every fault.
- Test representative external transports separately. The local interruption fixtures exercise real Git and SQLite with controlled failures and scripted providers.
