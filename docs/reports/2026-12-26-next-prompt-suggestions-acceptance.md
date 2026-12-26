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
