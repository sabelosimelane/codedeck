# Step Outcome Files

**Spec**: `docs/specifications/2026-12-09-133653-step-outcome-files-spec.md`
**Status**: In Progress
**Created**: 2026-12-09

Tests use scripted terminals and fixture folders in place of agent CLIs (`pipeline-run-engine.test.js`,
`pipeline-run-live.test.js`, `terminal-workflow.test.js`). Nothing here needs a real agent, a remote host
or the owner's projects; a remote host is covered through injected host file tools. Run Vitest with
`--maxWorkers=1`, and with Node 22 on `PATH`.

About 190 test lines in ten files end a pass by printing a signal today:
- `terminal-workflow` 82;
- `pipeline-run-engine` 47;
- `terminal-workflow-ws` 12;
- `workflow-handoff` 10;
- `pipeline-run-live` 13;
- `eval-run` 7;
- `pipeline-input-request` 4;
- `workflow-muse-canary` 2;
- `eval-pipeline` 1;
- `ws-handler-remote` 1.

Phase 1 adds the file path beside the screen path, so these keep passing. Phase 2 removes the
screen path and moves them, which is most of Phase 2's work.

## Phase 1: An outcome file ends a pass
> A pass is accepted from `outcomes/<identifier>.txt` for all three statuses, and the agent is told to write it.
> **Inputs:** the run notes folder, the current identifier, the file the agent writes
> **Outputs:** the pass accepted with its status (and questions for NEEDS_INPUT); `signal_accepted` audited
> **Closed when:** parser unit tests, engine tests and the live harness pass with outcomes given only by file

- [ ] `server/pipelines/outcome-file.js`: pure `parseOutcomeFile(text, fileName)` → `incomplete | valid | invalid`, one guard per field and rule (Spec §4, §4.1, §8.1 — `END` first, 8 KiB, header identifier equals file name, QUESTIONS exactly for NEEDS_INPUT, digest)
- [ ] Unit tests: each rule of §4 broken then corrected, including a code fence and a heading; each status; CRLF; blank lines inside and outside the questions; the 8 KiB boundary; a wrong-shape identifier (Spec §9.4, §9.5)
- [ ] `outcomePath(definition, identifier)` in `server/pipelines/run-notes.js`, a `readOutcome` returning the read results of §5.2, and `listOutcomes`; both injected with host file tools like `readNote` in `server/index.js` (Spec §5.2, §8.9)
- [ ] `accept(identifier, status)` on the terminal workflow: `false` for a stale issued identifier, throws for a never-issued one or an unknown status; accepted digests kept and exported (Spec §8.2, §9.9)
- [ ] Engine: read the current identifier's outcome on the 2 s poll; accept with no screen gate; each (identifier, digest) once; COMPLETE and CONTINUE still through `confirmStepSignal` and closing evidence (Spec §8.2)
- [ ] Engine tests: NEEDS_INPUT accepted while the screen reads working, idle and background shells; COMPLETE declined until the note is fresh, then accepted; closing Test still needs VERDICT and SUITE; an incomplete file is not accepted (Spec §9.2–§9.4)
- [ ] The closing-note correction (`buildCorrectionPrompt` in `server/terminal-workflow.js`) ends by asking for the outcome file `<identifier>.txt` to be written again, not for the screen signal; test that its text names the file and no `[[CDW:` parts (Spec §8.2, §8.6)
- [ ] What the agent is told: `buildPrompt` keeps `WORKFLOW_INSTRUCTION` and gives the outcome-file instruction with the filled-in template; step-guidance run-notes line and notes README reworded; no `[[CDW:` in any of them or in the prompt preview (Spec §8.6, §9.12)
- [ ] Live harness: the scripted agent writes outcome files; Develop → Test loop and closing Test complete (Spec §9.14)

## Phase 2: Questions, corrections, and no screen signals
> NEEDS_INPUT questions come only from the file, wrong or missing outcomes get one correction, and nothing reads a signal from the screen.
> **Inputs:** NEEDS_INPUT files; invalid, misnamed or missing files; owner answers by form and by terminal
> **Outputs:** owner question form, agents-decide answers and `brief.md` from the file; corrections and failures audited; screen protocol gone
> **Closed when:** every test file listed above passes on outcome files, and `grep -rn "CDW" server shared client/src` finds no non-test code

- [ ] `extractQuestions` takes the file's question text; its screen-marker search is removed; joining and the 4000-character limit unchanged (Spec §8.4)
- [ ] `readInputRequest`, `decideForOwner`, the owner's answer form and `brief.md` take the questions from the accepted outcome (Spec §8.4)
- [ ] Owner answers: by form, only `outcomes/<new id>.txt` ends the pass; typed in the terminal, the unchanged NEEDS_INPUT file is not accepted again and a rewritten one is (Spec §8.2, §9.6)
- [ ] Listing of `outcomes/` before each prompt or answer that hands out an identifier; misnamed only for names not in it (Spec §8.5, §9.7)
- [ ] Corrections: invalid, misnamed and idle-without-file, each with path and template, once, then fail; idle reminder worded so a working agent carries on; deadline restarts on output and working readings; audit `outcome_invalid`, `outcome_misnamed`, `disposition_requested` (Spec §8.5, §9.7, §9.8)
- [ ] `run-audit.js` allow-list: add `outcome_invalid`, `outcome_misnamed`, `outcome_unreadable`; keep `signal_held` for reading existing rows (Spec §7)
- [ ] Remove the screen protocol: `findPassSignal`, the signal search in `output()`, `replayScreen` and its engine call, `IDENTIFIER_SHAPE` quote filtering, `leftoverIdentifiers`, the screen-signal parsing in `observeTurn`, the reattach `hasSignalOnScreen` check (Spec §8.7)
- [ ] Move the tests listed at the top to outcome files, keeping each test's intent; delete those that only exercise removed screen parsing (Spec §8.7)
- [ ] Regression test: signal text of every status for the current identifier on screen with no file leaves the pass running (Spec §9.1)
- [ ] Evals: scripted agents in `eval-run.test.js` and the `eval-pipeline.test.js` fake write outcome files; eval runs score from `signal_accepted` (Spec §8.10, §9.13)

## Phase 3: Restart, cutover, old runs and remote hosts
> A run survives a backend restart on the file protocol, passes from the screen protocol are interrupted honestly, and unreadable files fail visibly.
> **Inputs:** saved state with and without `outcomeProtocol`; runs without a notes folder; host file tools that fail
> **Outputs:** outcomes accepted after reattach; `interrupted` runs with the cutover message; 409 on Resume without notes; `outcome_unreadable`
> **Closed when:** engine and route tests for each case pass

- [ ] `exportState` writes `outcomeProtocol: 'file'` and accepted digests; reattach reads the current outcome at once (Spec §8.8, §9.10)
- [ ] A saved state without it marks the run `interrupted` with the §8.8 message; Resume re-sends the step under a new identifier (Spec §8.8, §9.10)
- [ ] `computeActions`: `resume` unavailable for `notesDir: null` with the §8.8 reason; route test for `409` and the RFC 9457 envelope with `traceId`, and that nothing changed (Spec §6, §8.8, §9.11)
- [ ] Unreadable reads: audit once, keep polling, fail after `handoffIdleMs` of consecutive failures, reset on success; tested with failing injected host file tools (Spec §8.9)
- [ ] Setup step answered by file; engine test with a new task's Setup (Spec §8.8)

## Phase 4: Final verification and documentation
> Local verification only.

- [ ] Full server test suite, one run (`cd server && npx vitest run --maxWorkers=1`)
- [ ] Client tests and build for the question form and preview (`cd client && npx vitest run --maxWorkers=1 && npx vite build`)
- [ ] README "Workflow pipelines": how a step gives its outcome and that a mention in the terminal no longer moves a run; remove the OpenCode single-bracket note
- [ ] `docs/steering/structure.md`: `outcome-file.js`, `readOutcome`/`listOutcomes`, the removed screen signal code

After merge, the owner checks it live, because a worktree cannot run a second CodeDeck: a run with a CLI
that shows its reasoning should pause on NEEDS_INPUT with the file's questions and close through a
closing Test. This is not a task of this todo.
