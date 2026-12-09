# Step Answer Files

**Spec**: `docs/specifications/2026-12-09-133653-step-answer-files-spec.md`
**Status**: In Progress
**Created**: 2026-12-09

Tests use scripted terminals and fixture folders in place of agent CLIs (`pipeline-run-engine.test.js`,
`pipeline-run-live.test.js`, `terminal-workflow.test.js`). Nothing here needs a real agent, a remote
host or the owner's projects. A remote host is covered through the injected host-aware reader.
Run Vitest with `--maxWorkers=1`, and with Node 22 on `PATH`.

## Phase 1: The answer file ends a pass
> A step's pass is accepted from `answers/<identifier>.md`, for all three statuses, and the agent is told to write it.
> **Inputs:** the run notes folder, the current identifier, the file the agent writes
> **Outputs:** the pass accepted with its status (and questions for NEEDS_INPUT), `signal_accepted` audited
> **Closed when:** parser unit tests, engine tests and the live harness pass with answers given only by file

- [ ] `server/pipelines/answer-file.js`: pure `parseAnswerFile(text, fileName)` → `incomplete | valid | invalid` with a guard per field and per rule (Spec §4, §4.1, §8.1 — `END` first, 8 KiB, header identifier equals file name, QUESTIONS only and always for NEEDS_INPUT)
- [ ] Unit tests: every rule of §4 broken once and then corrected, each status, CRLF, blank lines inside and outside the questions, 8 KiB boundary, an identifier of the wrong shape (Spec §9.4, §9.5)
- [ ] `answerPath(definition, identifier)` in `server/pipelines/run-notes.js`, and a host-aware `readAnswer` beside `readNote` returning the read results of Spec §5.2 (Spec §5.2, §8.9)
- [ ] `accept(identifier, status)` on the terminal workflow: validates both arguments and throws on any other identifier or status; ends the pass through the existing `endPass` (Spec §8.7)
- [ ] Engine: read the current identifier's answer on the existing 2 s poll and when the screen first reads idle; accept a valid answer with no working/idle gate; COMPLETE and CONTINUE still go through `confirmStepSignal` and closing evidence unchanged (Spec §8.2, §8.3)
- [ ] Engine tests: NEEDS_INPUT accepted while the screen reads working; COMPLETE declined until the note is fresh, then accepted; a closing Test still needs VERDICT and SUITE; an incomplete file is not accepted (Spec §9.2, §9.3, §9.4)
- [ ] `buildPrompt`: keep `WORKFLOW_INSTRUCTION`; replace the signal instructions with the answer-file instruction and a filled-in template; no `[[CDW:` anywhere (Spec §8.6). Update the prompt-preview route test (Spec §9.11)
- [ ] Live harness: the scripted agent in `pipeline-run-live.test.js` writes answer files instead of printing signals; Develop → Test loop and closing Test complete (Spec §9.13)

## Phase 2: Questions, corrections, and no screen signals
> NEEDS_INPUT questions come only from the file, wrong answers get one correction, and the screen signal protocol is gone.
> **Inputs:** a NEEDS_INPUT answer file; invalid, misnamed or missing answer files
> **Outputs:** the owner's question form, agents-decide answers and `brief.md` built from the file; corrections and failures audited
> **Closed when:** terminal-workflow, input-request and engine tests pass, and no code reads a signal from the screen

- [ ] `extractQuestions` takes the file's question text; screen-marker search removed; joining and the 4000-character limit unchanged (Spec §8.4)
- [ ] `readInputRequest`, `decideForOwner`, the owner's answer form and `brief.md` take the questions from the accepted answer (Spec §8.4)
- [ ] Owner answer round trip: the old identifier's file is ignored, `answers/<new id>.md` ends the pass (Spec §8.2, §9.8)
- [ ] Corrections of Spec §8.5: invalid file, misnamed file (identifier shape, never issued), idle without a file. One each, then fail with the named message; audit `answer_invalid`, `answer_misnamed`, `disposition_requested` (Spec §7, §8.5, §9.6, §9.7)
- [ ] `run-audit.js` allow-list: add `answer_invalid`, `answer_misnamed`, `answer_unreadable`; remove `signal_held` (Spec §7)
- [ ] Remove the screen protocol and its tests: `findPassSignal`, the signal search in `output()`, `replayScreen` and its engine call, `holdsNeedsInput`, `IDENTIFIER_SHAPE` quote filtering, `leftoverIdentifiers`, the screen-signal parsing in `observeTurn`'s idle branch (Spec §8.7)
- [ ] Regression test: signal text of every status for the current identifier printed on screen while no file exists leaves the pass running (Spec §9.1)
- [ ] Eval runs: the role-eval tests pass unchanged, scored from `signal_accepted` (Spec §9.12)

## Phase 3: Restart, cutover, old runs and remote hosts
> A run survives a backend restart on the file protocol, runs from the old protocol are interrupted honestly, and unreadable files fail visibly.
> **Inputs:** saved workflow state with and without `answerProtocol`, runs without a notes folder, a reader that fails
> **Outputs:** accepted answers after reattach, `interrupted` runs with the cutover message, 409 on Resume of runs without notes, `answer_unreadable`
> **Closed when:** engine and route tests for each case pass

- [ ] `exportState` writes `answerProtocol: 'file'`; reattach reads the current answer at once (Spec §8.8, §9.9)
- [ ] A saved state without it marks the run `interrupted` with the Spec §8.8 message; Resume re-sends the step under a new identifier (Spec §8.8, §9.9)
- [ ] Resume of a run with `notesDir: null` returns 409 with the Spec §8.8 problem detail (RFC 9457, `traceId`) and changes nothing; route integration test (Spec §8.8, §9.10)
- [ ] Unreadable reads: audit once, keep polling, fail after `handoffIdleMs` of consecutive failures, reset on a successful read; tested with an injected remote reader (Spec §8.9)
- [ ] Setup step: answered by file like any other step; engine test with a new task's Setup (Spec §8.8)

## Phase 4: Final verification and documentation
> Local verification only.

- [ ] Full server test suite, one run (`cd server && npx vitest run --maxWorkers=1`)
- [ ] Client tests and build for the question form and preview (`cd client && npx vitest run --maxWorkers=1 && npx vite build`)
- [ ] `grep -rn "CDW" server shared client/src` finds nothing outside tests that assert its absence
- [ ] README "Workflow pipelines": how a step gives its answer, and that a mention in the terminal no longer moves a run; remove the OpenCode single-bracket note
- [ ] `docs/steering/structure.md`: `answer-file.js`, `readAnswer`, the removed screen signal code; `docs/steering/product.md` if a business rule changed

After merge, the owner checks it live: CodeDeck cannot run a second instance from a worktree. A run with a
CLI that shows its reasoning (OpenCode with GLM) should pause on NEEDS_INPUT with the file's questions
and close through a closing Test. This is not a task of this todo.
