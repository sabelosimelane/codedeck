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

## Objective accounting

The scanner now reads `server/routes/objectives.js` and `shared/objective-*`. The journal event kinds `objective`, `measurement` and `acceptance`, the Crew board event `turn_closed` and the `activity` command are no run-machine events or Crew protocol commands, so `mapping.json` has no key for them; the accounting rows name the files that own them.

| Premise | Disposition |
|---|---|
| [Accounting](../../server/__tests__/adaptive-accounting-premises.test.js) | One objective per run, one charge per receipt, acceptance beside an unchanged verdict, nothing for an ordinary run and no product success from an eval: each held, with its forbidden case, over the real SQLite stores and routes. |

No fault probe exercises these rows yet, so their linked assertions have not been shown to detect a fault. The inventory update also records operations of the suggestion and driver code in `server/index.js`, `server/ws-handler.js` and `server/terminal-driver/service.js` that the previous inventory did not list; their existing rows still cover those files.

## Adaptive intake

The Adaptive workflow adds conditions to existing operations: a start, a signal, a claim and a merge can now be refused. It adds no run-machine event and no Crew protocol command, so `mapping.json` is unchanged. The `--policy` and `--intent` options belong to the launch of the program and have a row of their own.

| Premise | Disposition |
|---|---|
| [Launch and diagnosis](../../server/__tests__/adaptive-intake-premises.test.js) | A current preview, what one member can do, the one-member command, measurement, and no file changed by a diagnosis. Each held with its forbidden case over the real router, engine and SQLite stores. Git identity, the task service and the saved profile are stand-ins there; [the API cases](../../server/__tests__/adaptive-intake-api.test.js) use real Git. |
| [The board of one member](../../crew/__tests__/adaptive-intake-board.test.js) and [its rounds](../../crew/__tests__/adaptive-intake.test.js) | No newcomer, the order of the plan, pinned obligations and a diagnosis without a change held, with the ordinary rounds as controls. |

Each of these rules was removed by hand once and a linked assertion failed: the required and the current preview, the refusal of capability problems, several repositories, the developer as verifier, the opt-out, the one-member command, measurement, the diagnosis gate of the engine, recruiting, the order of the plan, one piece at a time, the pinned digest, the option checks, the self staffing check and the diagnosis check of the merge queue. No permanent fault probe is registered for any of them.

The scanner reads `shared/adaptive-*`, so the definition and the validator of the pinned block in `shared/adaptive-workflow.mjs` are part of the inventory. The first inventory of this section left that file out.

### After the merge

The rules above were recorded before three repairs of the same phase were merged. Each piece passed `--check` alone and the merged tree did not. The new operations were reviewed with the refresh:

| Operations | Disposition |
|---|---|
| `progressSourceOf` in `server/pipelines/run-progress.js` | [The phases of an adaptive run](../../server/__tests__/adaptive-intake-premises.test.js) come from its pinned progress file only, never from the plan in its own notes. The notes plan of an ordinary run is the control. With the check removed by hand, the linked assertion failed. |
| `sentencesOf`, `readClause` and `starts` in `server/pipelines/adaptive-intake.js` | The intent is read from every sentence, not only the first words. It has a row of its own, because a wrong diagnosis blocks a delivery. |
| `reportBlocks`, `proseItems`, `onlyIntroduces` and `requestItems` in the same file | What a request asks for beside its list is an item. When it is unclear whether a sentence only introduces the list, it is kept. |
| `cutOf`, `redacted` and `withoutKeys` in the same file | Every item was cut after 1000 characters in the step all sources share, and only text beside a list had been split before it. The split is now in that shared step, after redaction, so the request, its list items, the todo and the attachments follow one rule. |

These functions only read text and files. They write nothing, start nothing and add no event or command, so `mapping.json` is still unchanged. Reading the wording of a request stays a matter of vocabulary: the linked cases show the sentences that were tried, not every way to ask.

## Staffing of an adaptive round

An adaptive round may now add a peer. The earlier rule that it recruits nobody is replaced: a round begins with one member, and a peer is added only by an admitted request. The new run events `staffing_decision` and `staffing_outcome` are rows of the Crew board, no run-machine events. `recruit` keeps its command name, and `staffing` is a command of the program, not of the member protocol. `mapping.json` therefore has no new key.

| Operations | Disposition |
|---|---|
| `validateEstimate`, `projectFinish`, `scheduleFinish`, `admit` and `relatedPiece` with their helpers in `crew/src/admission.js`; `roundBudget` in `crew/src/budget.js` | Pure or read-only. They decide from the board and the estimate they are given. |
| `recruitAdaptive`, `reservePiece`, `recordStaffing`, `sendHandoff`, `replayStaffing` and `attachStaffing` in `crew/src/board/board.js` | The writes of one request, in one immediate transaction. A replay writes nothing. `replayReply` reads the outcome, so that a repeated request does not promise a peer that is gone. |
| `observeStaffing`, `resumeStarts` and `startFailed` there; `giveUpStart` in `crew/src/crew.js` | The end of a reservation: merged, released or never started. |
| `crew/src/board/path-aliases.js` | Reads links of the checkout for comparing paths. It writes nothing. |
| `crew/src/board/staffing-records.js`, `crew/src/staffing-page.js`, `staffing` in `server/crew-settings.js` and `validateCrewStaffingPage` in `shared/crew-performance.mjs` | The record and its read-only page. Every field is checked where it is written and where it is read. |

| Premise | Disposition |
|---|---|
| [Other rounds and older boards](../../crew/__tests__/adaptive-staffing-premises.test.js) | Fixed, self and paired rounds kept their rules, one member at most recruits nobody, and a board without a decision went on. The older board is made by the present build, without staffing records: `crew/src/board/db.js` did not change in this phase. |

An estimate is the word of the member who asks. The rules check that it is complete and what follows from it, not that it is true. Five rules were removed by hand in a copy, and a case of the premises above failed each time: refusing an estimate elsewhere, keeping admission to adaptive rounds, the limit of active members, the scheduler's refusal, and waking a member without a piece. No permanent fault probe is registered for these rows. The agents in the linked cases are scripted.

## Investigations, stops and reused checks

An adaptive round can investigate causes before building. The new records are rows of the Crew board and of the quality journal, no run-machine events. `investigate`, `evidence`, `conclude` and `test` are new member commands and have keys in `mapping.json`; `reuse` is a command of the program.

| Operations | Disposition |
|---|---|
| `crew/src/investigation.js` | Pure. It decides duplicates, what evidence qualifies and what a confirmed cause leaves redundant. |
| `crew/src/board/investigations.js` and its wiring in `board.js` | The writes of one command, in one immediate transaction. A replay or a duplicate writes nothing. Stops are handed on only after the commit. |
| `crew/src/check-identity.js`, `crew/src/dependency-map.js` | Read the worktree, Git and the installed packages to describe the inputs of a check. They write nothing and keep digests, never a value of the environment. |
| `crew/src/board/reuse-records.js`, `crew/src/reuse-page.js`, `reuse` in `server/crew-settings.js` and `validateCrewReusePage` in `shared/crew-performance.mjs` | The record and its read-only page, checked where written and where read. |
| `server/pipelines/proof-reuse.js` and `recordReuse`, `recordStale` in `server/pipelines/test-protocol.js` | Name what `assessChecks` decided about Verify's earlier proofs, for the quality journal. They never widen what counts. |

The linked cases use a real board and invented records. Who runs a focused check and how its receipt is shared are covered with that program's own rules. No permanent fault probe is registered for these rows.

Shared checks and live stops were reviewed when they merged.

| Operations | Disposition |
|---|---|
| `crew/src/checks.js` | Records each run, result and use of a focused check. Between the last read of the inputs and the record it waits for nothing, so two requests cannot both find nothing running. Output that did not pass is kept in the run's folder. |
| `crew/src/focused-test.js` | Starts one named test, without a shell and without the board's variables, and ends it with everything it started. |
| `onStops`, `dispatchStop`, `confirmStop` and `test` in `crew/src/crew.js`; `checkClaim` in `crew/src/merge.js`; `waitForGroupExit` in `crew/src/processes.js`; `finished` in `crew/src/turns.js` | End a revoked turn after the cancellation is committed, confirm it only when its processes are gone, and keep a revoked claim from reaching the integration ref. |
| `track`, `askStart`, `settle` and `write` in `crew/src/processes.js` | Write the record of a started group at once with the crew's clock, then put the start `ps` gives in its place. A late or missing answer changes nothing: a record that was removed or written anew stays as it is. |
| `endLeftovers` in `crew/src/processes.js`; `notice` in `crew/src/crew.js` | A leftover group still running 10 seconds after SIGKILL fails the start with its number and keeps its record. A turn goes on waiting for its group, because what still runs can still write, and says so once. |

## Repairs that fail again

An adaptive round keeps a repair ledger and holds only what is blocked. The ledger is made of rows of the Crew board, copied into the quality journal; there is no new run-machine event. `diagnose`, `unable`, `reconcile` and `recovery.answer` are new commands with keys in `mapping.json`. `recovery` and `recovery-answer` are commands of the program.

| Operations | Disposition |
|---|---|
| `crew/src/recovery.js` | Pure. It folds the records, matches rules and decides the next stage, the specialist and the scope of a hold. The board checks the current diagnosis for a new regression before granting further repair after a failed retest. |
| `crew/src/board/recovery.js` and its wiring in `board.js` | The writes of one brief, command or answer, each in one transaction. A replay writes nothing. |
| `crew/src/board/recovery-records.js`, `crew/src/recovery-page.js`, `recovery` in `server/crew-settings.js` and `validateCrewRecoveryPage` in `shared/crew-performance.mjs` | The record and its read-only page, checked where written and where read. |
| `takeRecoveryAnswer` in `crew/src/crew.js`, `crew/src/recovery-answer.js`, `readOwnerFile` in `crew/src/report.js` | The two ways of an answer to the board: the terminal and the owner's socket. |
| `grantsOf` in `crew/src/budget.js`, `placesQuestion` in `crew/src/service-questions.js`, `free` in `crew/src/staffing.js` | One more place after a yes, and no turn for held work. |
| `server/pipelines/adaptive-recovery.js`; `adaptiveDelivery`, `assertIndependentVerifier` and `repairIssueIds` in `run-engine.js` | Decide for an adaptive delivery only. Existing workflows keep their pauses and shared terminals. |
| `server/pipelines/recovery-relay.js` with `server/index.js`; `holds`, `pendingAnswers` and the other new readers in `objective-journal.js` | Import, delivery and continuing the terminal. Stop is read again before each delivery. |
| `recoveryRecords` in `objective-projection.js`; `parseAnswer` and `ownerBrowser` in `server/routes/objectives.js` | What the owner reads, and the one write they can make. |

What the linked cases do not show:

- The members, the first Develop pass and the Verify passes of the journey are scripted, and its run is written to the store, not started through the preview. Engine, stores, relay, routes, tmux and the Crew program are real.
- When only the Crew program is started again by hand after a crash, an accepted answer waits until the owner chooses Resume.
- The owner check of the route reads two headers, and the owner's token is a file of the same user. Neither proves that a person answered.
- The task view is outside the scanned folders. Its cases are in `RunHoldsPanel.test.jsx` and `adaptiveRecoveryApi.test.js`.
- No permanent fault probe is registered for these rows.

## Shared modules by use

The scanner listed shared modules by the start of their file name, and twice a new module fell outside the list: the pinned block validator and then the staffing estimate validator. It now also follows the imports of every scanned source into `shared/`. This added four files, each with a row and a direct proof in [support](support.json).

| Operations | Disposition |
|---|---|
| `checkedEstimate` in `shared/staffing-estimate.mjs` | Pure. [Its cases](../../server/__tests__/staffing-estimate.test.js) accept and refuse per field. |
| `shared/naming-providers.mjs`, `shared/suggestion-protocol.mjs`, `shared/prompt-suggestions.mjs` | Fixed profiles and field checks of the driver and of prompt suggestions. Existing cases are linked. |

No fault probe is registered for these four rows.

## Remote hosts, more providers and the driver chat

Several merges changed about 40 scanned files without updating the snapshot, so the audit failed on `main`. This pass recorded them and gave the 17 files without a rule one.

| Operations | Disposition |
|---|---|
| `crew/src/bootstrap.js`; `checkProject` and `committedFiles` in `crew/bin/` | First setup of a project that has documents alone, and the checks found in a commit. Two new rules in [Crew](crew.json). |
| `crew/bin/portable.mjs`, `crew/src/portable-database.js`, `crew/src/portable-cleanup.js`; `bundle`, `terminalLaunch` and `targetFor` in `server/crew-settings.js` | The program for another host, its board and its launch. |
| `crew/src/adapters/agy.js`, `cursor.js`, `cursor-stream.js`, `grok.js` | One rule per provider: who starts, which conversation is resumed and what counts as a result. |
| `priorTimings` and `serial_plan` in `crew/src/board/board.js` | A read of earlier rounds, and one more record of a plan. |
| `server/pipelines/remote-manifest.js`, `remote-verification.js`, `verify-host.js`; `committed-documents.js` | Reads and corrections on the host of the run. A case was added for the fixed words of a failed host command, and one for reading the selected base branch. |
| `capabilityProblems` in `server/pipelines/adaptive-capability.js` | Its rule still said that an adaptive run starts only on this machine. Runs on a configured host were added on purpose, so the rule now says so. |
| `attachRemoteBackground` and the attach queue in `server/ws-handler.js` | One attachment for a workflow and a browser. |
| `server/terminal-driver/chat.js`, `chat-packet.js`, `chat-store.js`; `ownedByTaskDriver` in `start-rules.js` | The chat is kept apart from the decisions, and a driver yields to a task driver. |

What the linked cases do not show:

- No case reaches another machine. SSH is replaced by a local process or a stub, and the Node of the host is described to the launcher.
- The provider cases read invented output. No provider CLI is started.
- The pane and the two helper scripts inside the portable program are packaged but not run.
- No permanent fault probe is registered for these rows.

## Planned checks between phases

Planned checks changed 15 scanned files without updating the snapshot, so the audit failed on `main`. Three of the files were new. This pass recorded them and added eight rules in [engine](engine.json).

| Operations | Disposition |
|---|---|
| `server/pipelines/developer-turns.js`, `planned-checks.js` | Pure. When Develop hands over, what a check covers and which result the plan allows. |
| `settleDevelopment`, `checkAtStep`, `settledResult`, `endOfCheck` and `passGate` in `server/pipelines/run-engine.js`; `reopen` in `server/terminal-workflow.js`; `statCheckSupport` in `run-notes.js` | One reading decides the result. A change before it is stored reopens the pass. |
| `server/pipelines/run-turn-store.js` and its use in `run-store.js` | Turns and checks are written with the run transition they belong to. |
| `phaseNames`, `phaseNumbers`, `coveredList` in `review-scope.js`; `checkGuidance` in `step-guidance.js`; `pinCoverage` in `handoff-channel.js` | What the checker is told, and the pinned list where the command has no room for it. |
| `checksToSave` and the other settings helpers in `shared/pipeline-definitions.mjs`; `workflow-store.js`, `role-migration.js`, `server/routes/pipelines.js` | Where the settings are accepted, kept or refused. |

The probe `skip-execution` named a condition that this work had reworded. It now names the new one. Two probes were added: `planned-check-unfinished` and `planned-check-changed-note`.

What the linked cases do not show:

- On another host there is no file stat. Two readings that agree stand in for it, so an edit that is undone between them is not seen.
- `server/routes/run-turns.js` is outside the scanned places. Its own cases cover it, and no rule is registered for it.
- No agent is started. The terminal and its signals are replaced in the engine cases.

## Worktree sizes, run cache and repair holds

Five scanned files changed without updating the snapshot, one of them new. This pass recorded them and added six rules in [engine](engine.json) and [support](support.json).

| Operations | Disposition |
|---|---|
| `server/tasks/project-worktrees.js`; `projectWorktreeView` in `server/routes/tasks.js` | Read only: lists with Git and measures with `du`. |
| `sync` in `server/pipelines/board-records.js` | Ended runs that were read to the end are skipped until they change. |
| `hydrateRow`, `sameRawRow`, `deepFreeze`, `listActive` in `server/pipelines/run-store.js` | A cache over the stored row, which stays the source of truth. |
| `decideForOwner` in `server/pipelines/run-engine.js` | Bounded automatic retries of a held repair. |
| `recheckControl`, `rejectedControl`, `matches` in `server/pipelines/run-engine.js` | Resume rechecks a corrected control against its original receipts. |

What the linked cases do not show:

- No permanent fault probe is registered for these rows.

## Worktree standing and removal

Removing a merged worktree from the Worktrees dialog added one source and two rules in [support](support.json).

| Operations | Disposition |
|---|---|
| `standing`, `lastUpdate`, `neverMoved`, `branchOf` in `server/tasks/project-worktrees.js` | Read only: Git without optional locks, and the times of changed files. |
| `remove`, `inspect`, `removeFree`, `openFolders` in `server/tasks/worktree-removal.js`; the DELETE route in `server/routes/tasks.js` | Deletes a folder after reading every reason not to again. |
| `exclusive`, `ignoredAtRisk` in `server/tasks/task-landing.js` | Removal waits its turn among the landing actions and uses their check of ignored files. |

What the linked cases do not show:

- A program that starts in the folder between the check and the removal is not seen. Git then still refuses changed or untracked files.
- Programs of another user cannot be seen.
- No permanent fault probe is registered for these rows.

## Team change on the next iteration

Changing a run's team for its next iteration added `isLiveAssignmentStatus` in `shared/pipeline-definitions.mjs`, a pure reading of the run's status. The rule for the change is in [engine](engine.json). No permanent fault probe is registered for it.
