# Next prompt suggestions acceptance record

## Scope

Phase 6 targeted verification ran against the merged provider matrix, socket and browser races, provider journeys, and server and client guards. The socket tests use real loopback WebSockets, file-backed SQLite, the suggestion service and advisor subprocesses. The Chrome runs use the CodeDeck App with simulated terminals. Provider transcripts and advisor programs are fixtures. Live CLI and model behavior remains unverified. Verify owns the full suites, repository-wide checks and builds.

Commands below use Node v22.12.0 and a single Vitest worker. Unless a command changes directory, run it from the repository root.

## Verification conditions

| Condition | Proving checks and observed result |
| --- | --- |
| V1 · Context | The server journey matrix passed the eight complete packets and their identities, the paired missing evidence cases, and the reason checks. The socket races checked same-folder context isolation. P48 passed 68 context integration tests covering reader behavior. |
| V2 · Settings | The Chrome provider journey passed first-use settings, Claude off before enablement, one shared advisor, and explicit command setup. The server guards checked reserved settings access. The client filter passed 26 guide checks among its 140 tests. |
| V3 · Advice only | The server matrix passed output validation. The socket and Chrome journeys passed the exact-context and call-count assertions, including explicit advisor execution. The server guards covered process isolation and credential-shaped arguments. |
| V4 · Scheduling | The server socket races and Chrome races passed the foreground, stale result, interruption and replacement checks. In P48 the control-switch test passed when it waited for a settled state. |
| V5 · User control | The client filter passed the bar and keyboard assertions. Chrome passed click and shortcut insertion, editing and one manual submission for all eight providers. The narrow-pane case also passed. |
| V6 · Cross-phase journey | The server provider socket suite and Chrome provider journey passed all eight positive and withheld pairs below. One advisor served all eight Chrome terminals, and an explicit custom command served two terminals. |

## Commands and counts

| Targeted command | Observed result |
| --- | --- |
| `cd server && ../node_modules/.bin/vitest run --maxWorkers=1 suggestion-journey` | 4 files, 216 tests passed. |
| `cd client && ../node_modules/.bin/vitest run --maxWorkers=1 SuggestionJourney` | 3 files, 140 tests passed. |
| `node client/e2e/suggestion-journey.mjs` | Passed in 20.2 seconds in Chrome. Eight positive and eight withheld cases, plus first-use switches, advisor selection and explicit command setup. |
| `node client/e2e/suggestion-races.mjs` | 7 cases passed in Chrome, with 0 failures and 0 skips. |
| `git diff --check` | Passed, with no whitespace errors reported. |

## Per-provider results

Every positive case checked one advisor start, one insertion and one manual submission. The Chrome journey also asserted editing. Each withheld case checked its exact reason and zero advisor starts.

| Provider | Socket and Chrome positive | Socket and Chrome withheld |
| --- | --- | --- |
| Claude Code | Passed after enabling. With the switch off, zero starts. | Passed · `missing_objective` |
| Codex | Passed | Passed · `incomplete_history` |
| Cursor | Passed | Passed · `missing_reply` |
| Antigravity | Passed | Passed · `missing_objective` |
| OpenCode | Passed | Passed · `incomplete_history` |
| Muse | Passed | Passed · `incomplete_history` |
| Kiro | Passed | Passed · `missing_objective` |
| Aider | Passed | Passed · `missing_reply` |

The seventeenth socket provider test confirmed one explicit advisor served three terminals, including two Aider sessions in the same folder with separate fixture histories.

## Failures, skips and intermittency

- The guide test first reported 26 failures with the guide and README link missing. Its next run passed 26.
- Running both filters at the repository root did not load the client DOM setup. The first client-only attempts also exposed a Node environment override and a file-URL lookup that did not work under the client test configuration. The client rerun with fixtures loaded as text passed all 36 checks.
- The scheduler control-switch test reproduced `pending` at the old 700 ms deadline with a delayed advisor. It passed after waiting for a settled state.
- The previous phase reported intermittent `TerminalAreaMaximize` failures and one Chrome run ending with `agent_unavailable`. This pass has no fresh result for either observation.
- The merged targeted runs reported no failures or skips.
- Repository-wide checks (`check:catches` and `check:crew`), full suites and builds remain with Verify.

## Repairs after the first verification

Verify found five defects. Each was reproduced by a failing test before it was repaired.

| Defect | Repair |
| --- | --- |
| Advice was shown or inserted although a newer turn existed, or its record or project instructions were gone or changed. | The scheduler reads the evidence again before it shows and before it inserts. On any difference it drops the advice, and asks once about a new completed turn. |
| A conversation that moved to another folder kept the old project's instructions. | The binder binds again when the working folder changes. |
| With four or five earlier exchanges, only two or one reached the advisor. | The latest exchanges are sent, six at most. |
| "Replace X with Y", "in place of", "switch to" and "change X to Y" were lost behind six newer exchanges. | They are kept as corrections. |
| The notification after saving the settings covered **Insert** and **Dismiss**. | Notifications stand above the suggestion bar. |

`server/__tests__/suggestion-journey-freshness.test.js` checks the first four over real sockets, SQLite, provider records and advisor processes. Before the repairs, 54 of its 64 tests failed. `client/e2e/suggestion-toast.mjs` checks the last one in Chrome. With all repairs merged, these commands were run:

| Targeted command | Observed result |
| --- | --- |
| `cd server && npx vitest run --maxWorkers=1 suggestion-journey-freshness suggestion-journey-races` | 2 files, 89 tests passed. |
| `node client/e2e/suggestion-toast.mjs` | 7 cases passed in Chrome, with 0 failures and 0 skips. |

## Local verification on 2026-12-27

Tested the six phases on `codex/next-prompt-suggestions` at `cc7a89ca` with the working tree repairs described below. The results cover this branch in isolation. The running workspace and `main` were left unchanged.

Node 22.22.0, Vitest 4.1.4 with one worker, macOS and headless Chrome. A short temporary directory outside Git kept the tmux sockets within the path limit and kept the Aider records outside any enclosing checkout. The backend harness booted `server/index.js` on loopback with a disposable home and SQLite database. Both settings resources were read and written over HTTP, checked again after restart and protected against foreign origins and generic configuration access. The browser used the real App and suggestion service, with invented terminal sessions, provider transcripts and local advisor processes.

### Repairs reproduced in this pass

| What failed before the repair | What the regression now checks |
| --- | --- |
| An external draft appeared while the scheduler checked the live binding. The advisor started once. | Inspect the pane after that lookup. Claim nothing while the draft is present. Ask once after it clears. |
| A new turn finished between polls in the same conversation. The old call or bar survived even though the pane changed. | A changed screen triggers an evidence comparison. A redraw preserves the offer. A different completed turn cancels the old work and gets its own offer. Idle ticks do not reread transcripts. |
| A settings refresh changed the advisor and discarded a command being edited. Reloading after a conflict could do the same. | Check the command at response time. Defer a conflicting automatic refresh until editing ends. Confirm before loading settings that would discard an edited command. |
| Copying terminal text kept expired advice and buttons visible after eligibility changed. | Hide them immediately, reserving space until copying ends. Chrome verifies the terminal height stays fixed, the new turn appears after Escape and no input is sent. |

Three scheduler assertions and eight client cases failed before the fixes. Afterward the scheduler file passed 216 tests, the focused client run passed 661 and the six targeted backend files passed 58. The pre-repair run of all nine server journey files passed 379 tests. Those counts overlap the full runs below.

The first Chrome race run also caught an early layout measurement. At the first read the terminal bottom was at 802 px and the bar began at 647 px. One frame later the bottom was at 634 px. The test now waits for the resize observer to run before checking the same bounds and clipping assertions.

### Browser results

- `node client/e2e/suggestion-journey.mjs` passed all eight positive and eight withheld cases in the provider table above. With Claude disabled, there were zero starts. Each eligible turn produced one advisor start. Insert allowed editing and submission occurred only after a manual Enter. The explicit command worked across two terminals and saving it launched nothing.
- `node client/e2e/suggestion-insert.mjs` passed click, held shortcut, editing, dismissal, paste, focus, two panes, selection, 500-character suggestions in a 360 px pane and unavailable reasons.
- `node client/e2e/suggestion-races.mjs` passed 8 of 8, including reconnect, switching, interruption, advisor replacement, typing during inference and the new turn during copying.
- `node client/e2e/suggestion-toast.mjs` passed 7 of 7, including the right pane with a notification present and reversed session order.

### Regression results and verdict

| Check | Result |
| --- | --- |
| `cd server && ../node_modules/.bin/vitest run --maxWorkers=1` | 12,340 passed, 8 skipped, 1 timeout. All 3,163 suggestion tests in 52 files passed. |
| `cd server && ../node_modules/.bin/vitest run --maxWorkers=1 __tests__/pipeline-run-live.test.js` | 18 of 18 passed after correcting the test agent, including the Analyse timeout. |
| `cd client && ../node_modules/.bin/vitest run --maxWorkers=1` | All 3,930 tests in 163 files passed, including 618 suggestion tests in 10 files. |
| `npm --prefix client run build` | Passed with a large chunk warning. |
| `npm run check:catches`, `npm run check:crew`, `git diff --check 36b184e1`, `git diff --check` | Passed. |

The Analyse timeout reproduced in isolation. The test agent answered with the first five characters of a split iteration identifier. It now waits for the line ending before replying. The isolated case passed, followed by the entire affected file. Replacing that file’s results in the initial run gives 12,341 server passes and 8 unrelated skips. The full server suite did not run again after this test-only change. Skips covered live Aider, Muse and driver checks, two owner browser sizes, tmux isolation and two remote Muse checks.

For the recurring stale advice issue, the Meadows and Senge analysis of delayed feedback (§§4.1–4.2) directed the check to the point after the asynchronous lookup. Rechecking evidence on screen changes also catches turns completed between polls without reading transcripts on every idle tick. Revisit that trigger if a provider completes a turn with no observable screen or activity change. An external writer can still change the pane after its final capture.

**Phase 6 — FULLY TESTED locally.** All 3,781 suggestion tests and four Chrome journeys passed. These checks cover V1–V6. [Optional live integration](../integration/2026-12-26-115529-next-prompt-suggestions-integration.md), real model usefulness and the combined result with current `main` remain unverified.
