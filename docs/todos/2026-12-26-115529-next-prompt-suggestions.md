# Next prompt suggestions

**Spec**: `docs/specifications/2026-12-26-115529-next-prompt-suggestions-spec.md`

**Plan**: `docs/plans/2026-12-26-115529-next-prompt-suggestions-design.md`

**Status**: Phase 6 FULLY TESTED locally on 2026-12-27

**Last completed**: Phase 6: Final verification and cleanup

**Created**: 2026-12-26

[Specification](../specifications/2026-12-26-115529-next-prompt-suggestions-spec.md) · [Design](../plans/2026-12-26-115529-next-prompt-suggestions-design.md)

The [optional external checks](../integration/2026-12-26-115529-next-prompt-suggestions-integration.md) are separate from phase acceptance.

## Working agreement

Start each behavior and each guard with a failing assertion. Record the failing expectation, then the smallest change and passing evidence. Validate every field at creation, ingestion and database read. Keep decisions pure and exercise each real CodeDeck boundary separately. After three consecutive failures in one area stop editing, read the full test and implementation, document the root cause and try one targeted repair. Escalate if that repair also fails.

Commands run from the repository root, one at a time. Test filters beginning with `suggestion-`, `Suggestion` or `usePromptSuggestions` name proposed suites. Check that each intended suite actually ran. Use local test executables, invented transcripts, temporary SQLite, loopback HTTP and isolated terminal fixtures. Keep live replay off. No other checkout, actual account, API key, external model, deployment or human sign-off is required.

## Phase 1: Recover a verified completed turn

> **Inputs:** Synthetic launch, resume, conversation, completion and project instruction evidence for all eight providers.
>
> **Outputs:** One verified context packet or a specific reason to withhold it. No inference or terminal writes.
>
> **Closed when:** Pure validators and real adapter integrations prove V1 for each provider, including isolation between tabs.

- [x] 1.1 Pin first-use settings, saved advisor identity, command variants and exact context and result shapes with table-driven failing cases. Share the contracts so Phases 2 and 3 can work independently (Spec §4.1, §4.2 and §5 — field definitions and identity).
- [x] 1.2 Test turn correlation with duplicate completions, reversed event order, progress updates, aborted turns, edited prompts and native hints. Bind host, session, pane instance and conversation at start and resume (Spec §5.1 and §9.1 — stable identity).
- [x] 1.3 Replay Codex, Claude, Cursor and Antigravity raw fixture formats through their real readers. Prove exact user and final answer pairing past the history preview limit. Reject title-only matches (Spec §9.1 — first four positive paths).
- [x] 1.4 Replay OpenCode, Muse, Kiro and Aider input through provider-specific adapters. Reject prompt echoes, progress text, redraws and false prompt markers. Require one real parser path for every fixture (Spec §9.1 — remaining four positive paths).
- [x] 1.5 Unit-test ordered evidence selection, later corrections, Unicode byte limits, malformed fields, missing history and exclusion of sensitive content. Use temporary worktrees to test applicable instructions, absent files, unreadable files, path escape and host mismatch (Spec §5.2 and §9.2 — bounded context).
- [x] 1.6 Integrate reader, session registry and packet builder with two terminals in one folder, a replacement pane, a resumed conversation and a cleared session. Assert exact expected packet or reason and zero inference calls (Spec §6 and §11 V1 — provider matrix).

Verify with `(cd server && npx vitest run --maxWorkers=1 suggestion-context __tests__/agent-history/readers.test.js __tests__/terminal-runtime.test.js)`.

## Phase 2: Configure a shared advisor and eight switches

> **Inputs:** Phase 1 definitions, saved agents and the owner’s selections. Can run alongside Phase 3.
>
> **Outputs:** A working settings flow from the browser to SQLite and back, with no model invocation.
>
> **Closed when:** Pure validation, local router, persistence and client tests prove V2 independently of the inference runner.

- [x] 2.1 Test that first setup shows Claude off and the other seven on. Keep all saved agents selectable, including custom commands. Separate an unconfigured installation from corrupt settings (Spec §3 and §4.1 — activation and defaults).
- [x] 2.2 Implement reserved configuration access in temporary SQLite. Test each malformed row field, namespace protection, concurrent revisions, selected-agent rename or removal, restart and all-off persistence (Spec §4 and §10.4 — authoritative state).
- [x] 2.3 Test automatic recognition and explicit path and argument editing. Validate every field and agent revision on read and write. Confirm saving never runs a command, changes the interactive command or exposes it through generic config operations (Spec §4.2 and §9.3 — custom agents).
- [x] 2.4 Exercise both singleton resource pairs through the authorized loopback router. Verify all request and response fields, malformed input, bounds, nulls, denial, missing agents, concurrent PUTs, trace IDs, safe logs and released client compatibility (Spec §7 and §8.1–8.3 — settings API).
- [x] 2.5 Connect Settings → Agents to the full saved list. Display the effective destination, disclosure, setup reasons and independent toggles. Test loading, save feedback, errors, conflicting saves, reload and changing advisor without resetting switches (Spec §1.1 and §11 V2 — working owner flow).

Verify with `(cd server && npx vitest run --maxWorkers=1 suggestion-settings __tests__/session-naming-api.test.js)` and `(cd client && npx vitest run --maxWorkers=1 SuggestionSettings)`.

## Phase 3: Ask the configured agent for one text reply

> **Inputs:** Phase 1 contracts, verified context, saved-agent fixtures and controlled local processes. Can run alongside Phase 2.
>
> **Outputs:** One validated suggestion, explicit decline or named failure. No workflow or terminal side effects.
>
> **Closed when:** Pure response tests and local child-process tests prove V3 with both automatic and explicit configuration.

- [x] 3.1 Specify the advisory instructions with examples of scope limits, an earlier correction, completed work and an attempted approval. Test the exact packet and separate data from instructions (Spec §8.4 and §9.3 — advisory intent).
- [x] 3.2 Test resolver decisions for saved presets, model defaults, aliases, unsupported automatic detection, a missing agent and a custom launcher that would start work. Derive only verified background invocations and honor explicit configuration (Spec §4.2 and §9.3 — agent selection).
- [x] 3.3 Drive controlled child processes through the production runner. Assert literal arguments, stdin, isolated working area, restricted environment, no shell interpolation, no tools or project writes and refusal when isolation cannot be enforced (Spec §9.3 — process boundary).
- [x] 3.4 Unit-test one-line response and decline parsing, extra fields, controls, multiline text, malformed JSON, duplicate keys, Unicode boundaries and extra provider events (Spec §5.3 and §8.4 — permitted output).
- [x] 3.5 Integrate timeout, oversized streams, cancellation, abnormal exit and child cleanup. Verify safe errors, no sensitive logs, no alternative agent and breaker opening and recovery for any synchronous network dependency using loopback fakes (Spec §6, §9.3 and §11 V3 — bounded execution).

Verify with `(cd server && npx vitest run --maxWorkers=1 suggestion-inference __tests__/agent-session-naming.test.js)`.

## Phase 4: Generate once for the active terminal

> **Inputs:** Phases 1–3, focus and control state, completed turn evidence and a local advisor fixture.
>
> **Outputs:** The controlling terminal receives one current suggestion state or an explicit reason for no suggestion.
>
> **Closed when:** Pure eligibility tests and an integration journey through local sockets, real SQLite and the test runner prove V4.

- [x] 4.1 Test the active pane and foreground window rules against split views, hidden tabs, read-only clients, automated input, an approval, an empty draft, a partial draft and a shell (Spec §10.1 — eligibility).
- [x] 4.2 Validate focus and state messages on both sides. Bind identity to the authorized session and controller. Exercise malformed frames, ownership transfer, old clients and forged pane details (Spec §8.5 — terminal transport).
- [x] 4.3 Test atomic claim and latest-turn selection with competing clients, rapid focus changes, repeated completion, multiple background turns and restart. Validate every marker field at read and expire only at session end (Spec §4.3, §5.1 and §10.2 — duplicate prevention).
- [x] 4.4 Integrate delayed results, disabled settings, agent edits, draft updates, loss of control, reconnect and cancellation. Verify no stale display, no duplicate paid work and no blocking of regular input (Spec §6 and §10.2 — invalidation).
- [x] 4.5 Demonstrate zero calls on withheld evidence and a single call after valid new evidence. Distinguish an unavailable turn from malformed records, a declined suggestion and an execution failure (Spec §10.4 and §11 V4 — meaningful states).

Verify with `(cd server && npx vitest run --maxWorkers=1 suggestion-scheduler __tests__/terminal-multiclient.test.js)` and `(cd client && npx vitest run --maxWorkers=1 usePromptSuggestions TerminalMultiPaneFocus)`.

## Phase 5: Review and insert a suggestion

> **Inputs:** Phase 4 events and the active terminal’s live input state.
>
> **Outputs:** An accessible suggestion bar, dismiss action and one editable literal paste on explicit insertion.
>
> **Closed when:** Pure UI transition tests and an integrated terminal transport test prove V5 without any automatic submission.

- [x] 5.1 Test the bar’s visibility reducer for pending, visible, declined, withheld, error and dismissed states. Render below the active pane with keyboard-accessible reasons, wrapping and no stolen focus (Spec §6 and §10.3 — status and layout).
- [x] 5.2 Exercise click and shortcut acceptance, keyboard conflicts, explicit dismissal, native Claude hints and dismissal by typing or paste. Confirm ordinary keys remain available outside the bar (Spec §10.3 — keyboard and pointer behavior).
- [x] 5.3 Implement single-use insertion authorization and final input recheck. Test stale IDs, duplicate actions, altered drafts, disconnected sessions and control changes between click and authorization (Spec §8.5 and §10.3 — insertion race).
- [x] 5.4 Capture the bytes received by an isolated terminal. Assert exact literal paste with no appended Enter, no queued input after disconnect, an editable prompt and exactly one submission only after a deliberate user action (Spec §11 V5 — terminal integration).

Verify with `(cd client && npx vitest run --maxWorkers=1 SuggestionBar TerminalInputResume TerminalReadOnly TerminalMultiPaneFocus)` and `(cd server && npx vitest run --maxWorkers=1 suggestion-insert)`.

## Phase 6: Final verification and cleanup

> **Inputs:** All five working slices and a disposable local project with two terminals.
>
> **Outputs:** A complete local acceptance matrix, regression results, reviewed documentation and session notes.
>
> **Closed when:** Pure contract tests, the cross-phase local journey and regressions pass. Each provider must have a positive result as well as a withheld case.

- [x] 6.1 Run pure identity, evidence, output and UI invariants against a shared matrix. Pair each provider’s complete fixture with one missing required field. Record the expected reason and packet identity (Spec §11 V1–V5 — regression matrix).
- [x] 6.2 Use a local browser harness, test executables, temporary SQLite and isolated terminal transport to exercise setup through manual submission for all eight providers. Verify Claude off first, then enable it. Test one shared advisor across multiple terminals and an explicit custom command (Spec §11 V6 — full local journey).
- [x] 6.3 Repeat with two tabs sharing a repository, an interrupted turn, a stale result, a narrow pane, reconnect, an advisor change and typing during inference. Verify the exact call count, no mixed context, no private logs and no automatic send (Spec §9.2 and §10 — failure and race coverage).
- [x] 6.4 Review the diff against each V1–V6 condition. Verify reserved state access, input validation, isolation, child cleanup, keyboard accessibility, client compatibility and unchanged behavior when disabled. Correct defects test-first (Spec §1.2, §10.4 and §11 — code review).
- [x] 6.5 Document initial switches, advisor setup, information shared, unavailable reasons, shortcut and insertion semantics. Run the local final checks below. Record counts, failures, skips and limitations without equating a fixture with live proof (Spec §3, §10.3 and §11 V6 — handoff).

Run the proposed cross-phase suites first. Use test harnesses with disposable state. Use `./server.sh` for any separately managed local instance and stop only processes started for this check.

```sh
(cd server && npx vitest run --maxWorkers=1 suggestion-journey)
(cd client && npx vitest run --maxWorkers=1 SuggestionJourney)
(cd server && npx vitest run --maxWorkers=1)
(cd client && npx vitest run --maxWorkers=1)
npm --prefix client run build
npm run check:catches
npm run check:crew
git diff --check
```

## Session notes

After each completed phase update **Last completed**, mark only proven boxes and append the phase, changed areas, sanitized red and green evidence, outstanding risks and next dependency. Track Phases 2 and 3 separately if they finish out of order.

How to run tests: Node 22 (`~/.nvm/versions/node/v22.12.0/bin` first in PATH), then the phase's verify command.

**File map** (correct this list each pass, do not add another)

| File | What it gives |
| --- | --- |
| `shared/prompt-suggestions.mjs` | Providers, states, reasons, limits, config keys (`settingsKey`, `backgroundKey`, `claimKey`), `firstUseSettings`, and an `...Issues` / `require...` pair for settings, background, turn identity, claim marker, packet and advice (`requireAdvice`; one line without controls or bidirectional marks) |
| `server/prompt-suggestions/context.js` | `createSuggestionContext({ sessions, readersFor, instructionsFor, instructionsNow, report }).read(sessionId, hostId)` → `ready {identity, ordinal, packet}`, `waiting`, `withheld {reason}` or `failed invalid_data`. `confirms(binding, candidate)` reads the conversation again and then the project's instructions (`instructionsNow`), both synchronously, and is true only when they still give the same candidate. The host's readers and `instructionsNow` must therefore be synchronous: one that returns a promise throws a `TypeError` there |
| `server/prompt-suggestions/session-registry.js` | `createSuggestionSessions({ identify })`: `bind`, `current`, `reset`, `release`; `identityFor`. In memory only |
| `server/prompt-suggestions/conversation-binding.js` | `findConversation(input, deps)`: which conversation a terminal's processes run |
| `server/prompt-suggestions/turns.js` | `correlateTurns`: reader events to turns |
| `server/prompt-suggestions/packet.js` | `buildContextPacket({ conversation, instructions })`. Requests that state a limit or replace something (`LIMIT_WORDS`, and `statesReplacement` over `REPLACEMENT_CUE`) are required; the latest others fill what is left of the six exchanges. Replacement verbs include migrate, transition, convert, port, ditch, discard and scrap; Markdown emphasis that starts or ends at a cue is allowed (`EMPHASIS`: a run of `*` and `_` of any length, in any mix), and the exchange is sent as written |
| `server/prompt-suggestions/instructions.js` | `resolveInstructions({ hostId, provider, cwd, worktreeRoot }, { hostId, fs })`, and `resolveInstructionsNow` with the same input and answers, returned directly: its `fs` has the same method names (`lstat`, `realpath`, `readFile`) and answers synchronously. The rules stand once, in generators (`readAll`) that ask one file system question at a time; `readAsynchronously` and `readSynchronously` drive them |
| `server/prompt-suggestions/readers/index.js` | `createConversationReaders({ home, fs, Database })`: one `conversation({ conversationId, cwd })` per provider |
| `server/prompt-suggestions/readers/{opencode,muse,kiro,aider}.js` | The four new readers |
| `server/agent-history/{claude,codex,cursor,agy}.js` | `conversation()` added beside `list()`, which is unchanged |
| `server/__tests__/suggestion-context-*.test.js` | Tests; `-integration` runs all eight providers over the fixtures of `helpers/suggestion-providers.js` |
| `shared/prompt-advisor.mjs` | `describeAdvisor({ agent, background })` → `{ mode, provider, label, model, setup }`, where `setup` is null or `{ code, message }`; `AUTO_ADVISOR_PROVIDERS` (claude, codex); `TERMINAL_PROVIDER_LABELS`. Pure, runs nothing |
| `server/prompt-suggestions/settings-store.js` | `createSuggestionSettingsStore(db, { agentStore, checkExecutable })`: `settings()`, `saveSettings(value)`, `background(agentId)`, `saveBackground(agentId, value)`; `SuggestionSettingsError` (400, 404, 409) and `SuggestionRecordError` (damaged row); `checkLocalExecutable(file)`. In `server/index.js` it is `suggestionSettingsStore` |
| `server/prompt-suggestions/reserved-config.js` | `isReservedConfigKey(key)`; also covers `promptLastTurn.`, the claim markers |
| `server/routes/config.js` | `createConfigRouter({ db })`: the generic `/api/config` routes, moved out of `server/index.js`; reserved keys get 403 and are left out of the list |
| `server/routes/prompt-suggestions.js` | `createPromptSuggestionsRouter({ store, logger })`, `isSuggestionPath(path)`; mounted in `server/index.js` |
| `client/src/utils/promptSuggestionsApi.js` | `getSuggestionSettings`, `saveSuggestionSettings`, `getAgentBackground`, `saveAgentBackground`, `SuggestionApiError`; every request ends after 10 seconds with code `timeout` |
| `client/src/components/pipelines/SuggestionSettings.jsx` | The section in Settings → Agents, rendered by `AgentSettings.jsx`; styles in `suggestion-settings.css` |
| `server/__tests__/suggestion-settings-*.test.js` | Tests of advisor, store, API, reserved keys; `-backend` boots the real `server/index.js` |
| `client/src/**/__tests__/SuggestionSettings*` | `Api` (client), plain (screen, API mocked), `Flow` (real screen over real routes, store and SQLite) |
| `server/prompt-suggestions/advisor-service.js` | `createAdvisorService({ agentStore, settingsStore, blockedPorts, logger, home, environment, platform, limits, breaker })` → `suggest(context, { signal })` and `close()`. Wires the six modules below; `service.js` is its only caller |
| `server/prompt-suggestions/advisor.js` | `createSuggestionAdvisor`: one run per request behind the circuit breaker, safe reasons, log lines `suggestion.failed` and `suggestion.circuit` |
| `server/prompt-suggestions/advisor-resolver.js` | `createAdvisorResolver(...).resolve()` → `inactive`, `failed` or `ready` with one frozen invocation; reads the stores on every call |
| `server/prompt-suggestions/advisory.js` | `ADVISORY_INSTRUCTION`, `buildAdvisoryInput(context)`: the exact text for stdin |
| `server/prompt-suggestions/isolation.js` | `isolateInvocation`: checks the fixed Claude and Codex flags, or wraps an explicit command in macOS `sandbox-exec` |
| `server/prompt-suggestions/process-runner.js` | `createAdvisorRunner(...)`: `run(invocation, input, { signal })`, `close()`; `ADVISOR_LIMITS` (15 s, 64 KiB) |
| `server/prompt-suggestions/reply.js` | `readAdvisoryReply(output, bytes)`: one strict reply or `InvalidReplyError` |
| `server/__tests__/suggestion-inference-*.test.js` | One suite per module, `-integration` (process boundary) and `-bounds` (limits, cleanup, breaker) over real child processes |
| `server/__tests__/helpers/advisor-bench.js`, `advisor-loopback.js` | `createAdvisorBench()`: temporary SQLite, real stores, invented CLIs and project; a fake provider on loopback |
| `shared/suggestion-protocol.mjs` | An `...Issues` / `require...` pair for each of `FocusMessage`, `StateMessage`, `ActionMessage` and `InsertMessage`: the exact shapes of `suggestion_focus`, `suggestion_state`, `suggestion_action` and `suggestion_insert` |
| `server/ws-handler.js` | `options.suggestions` is the transport port `{ focus, action, released, input }`. One frozen `connection` per attachment: `{ sessionId, attachmentId, incarnationId, controls(), send(message) }`. `input` is called just before every write to the terminal. The handshake says `suggestions: true` when the port exists |
| `server/prompt-suggestions/service.js` | `createPromptSuggestionService({ ... })` → `transport`, `activity`, `ended`, `close`. In `server/index.js` it is `promptSuggestions`. It gives the context both instruction ports, for the local host only |
| `server/prompt-suggestions/scheduler.js` | `createSuggestionScheduler`: one active pane, one tick per second, every check repeated after each await, claim directly before the call. `action(connection, { id, action })` takes one action per visible `id`: insert repeats every check, then sends `suggestion_insert` and `finished`. The claimed candidate is compared with a new `context.read` twice before `visible` and twice before `suggestion_insert`, on both sides of a pane capture (`evidenceMatches`), never on an idle tick. After the second read the binding is looked up and the pane captured once more. All three exits, the first claim with its advisor call, `visible` and `suggestion_insert`, then pass one `context.confirms`, with nothing awaited after it: it checks the conversation and the project's instructions. When either changed, is missing or cannot be read, advice is dropped and the current turn is evaluated anew (`invalidateEvidence`); before the first claim nothing is claimed, the state is `waiting` and the turn is evaluated again. A new exit belongs behind that same check |
| `server/prompt-suggestions/eligibility.js` | `decideEligibility(facts)`, pure: `inactive`, `waiting`, `withheld unbound_session` or `eligible {provider}` |
| `server/prompt-suggestions/configuration.js` | `createSuggestionConfiguration(...).current()`, `sameConfiguration`, `requireConfiguration` |
| `server/prompt-suggestions/claim-store.js` | `createClaimStore(db)`: `claim` → `claimed`, `duplicate` or `stale`; `read`; `expire({ hostId, sessionId })` |
| `server/prompt-suggestions/terminal-processes.js` | `createTerminalProcesses()`: `look(paneId)`, `openFiles(pid)`, `sharesAiderHistory`, `findRoot(folder)`, over tmux, ps, lsof and git |
| `server/prompt-suggestions/conversation-binder.js` | `createConversationBinder(...).bind(...)` → `bound {binding, agentStartedAt}` or `unbound`. The same binding object only while conversation and folder stay the same |
| `client/src/hooks/usePromptSuggestions.js` | `usePromptSuggestions({ eligible, onInsert, onRefused })` → `state` (last valid message or null), `inserting`, `insert()`, `dismiss()` and the callbacks `Terminal.jsx` feeds. Makes the last check before `onInsert(text)` |
| `client/src/utils/suggestionBar.js` | `suggestionBarReducer`, `HIDDEN_BAR`, `REASON_TEXT` (words for all 13 reasons), `isInsertShortcut(event)`. Pure |
| `client/src/components/SuggestionBar.jsx` | The bar: `state`, `inserting`, `onInsert`, `onDismiss`; styles in `suggestion-bar.css`. `Terminal.jsx` renders it below the xterm area and pastes through xterm |
| `client/src/utils/terminalControl.js` | `canSend()` added: whether input would go out now, so that an insertion is refused, never queued |
| `client/src/**/__tests__/SuggestionBar*` | `State` (reducer, words, shortcut), plain (component and CSS rules), `Terminal` (real `Terminal.jsx`, mocked xterm and socket) |
| `client/e2e/suggestion-insert.mjs` | The journey in Chrome: `node client/e2e/suggestion-insert.mjs`, about 20 seconds. `SUGGESTION_SCREENSHOT=<prefix>` saves pictures |
| `client/e2e/helpers/suggestion-stage.mjs` | `createSuggestionStage(names, { configured = true })`: the real App over the bench below, with an invented agent that keeps a draft and redraws after a resize. A name is a string (Codex) or `{ name, provider }`; `configured: false` leaves the first-use settings. `turn(name, request, reply, { damaged })`, `agent(name)`, `logged()`; `PASTE(text)` |
| `server/__tests__/helpers/suggestion-bench.js` | `createSuggestionBench({ liveRuntime, tmuxSocketPath, onPaneCapture })`: real sockets, socket handler, service, file SQLite, transcripts and advisor processes, 20 times faster. Terminals are invented unless `liveRuntime` is given. `onPaneCapture(sessionId)` is awaited after an invented pane was captured and before the service gets the capture. `terminal(sessionId, provider, n, turns)` takes all eight providers; its entry has `begin`, `end`, `turn`, `interrupt()`, `damage()` and `missingReason`, plus `moveTo(folder, { recorded = true })` (the agent works in another folder; `recorded: false` leaves its records behind) and `record(request, reply)` (a turn in the records that the screen does not show). `installAdvisor(name)` saves a custom agent with an explicit command. A tab has `insert(id)`, `dismiss(id)`, `paste(grant)` |
| `server/__tests__/helpers/suggestion-providers.js` | `PROVIDER_FIXTURES` (`write`, `missing`, `malformed`) and `PROVIDER_COMMANDS` for all eight providers |
| `server/__tests__/helpers/suggestion-matrix.js` | The recorded table of providers, identities, reasons, states and texts, read by the server and the client matrix test |
| `server/__tests__/suggestion-journey-*.test.js` | `-providers` (one suggestion and one withheld case each), `-matrix`, `-races`, `-guards` (review of 6.4), `-freshness` (changed evidence, moved folder, history and replacements, up to the advisor's input), `-capture` (evidence withdrawn, superseded or unchanged during the pane capture between the two evidence reads and during the last one, and instructions revised, removed, added or unreadable during the last one, for delivery and insertion, with Claude and Codex), `-claim` (instructions unreadable, revised or unchanged during the pane capture before the first claim, with the automatic and an explicit advisor), `-external-draft` (a draft typed in another tmux client during either evidence read), `-replacement` (emphasized and new-verb corrections, with emphasis of three, four and forty markers and an explicit background command, up to the advisor's input) |
| `client/src/**/__tests__/SuggestionJourney*` | Plain (real `Terminal.jsx`), `Matrix`, `Guide` (holds the owner guide to the words and switches of the code) |
| `client/e2e/suggestion-journey.mjs`, `suggestion-races.mjs` | Chrome: first setup to submission for all eight providers (`node <file>`); seven races (`node --test <file>`) |
| `client/e2e/suggestion-toast.mjs` | Chrome: Insert and Dismiss take real clicks while a notification shows; seven cases, about 27 seconds (`node <file>`) |
| `client/src/utils/toastPosition.js` | `placeToasts` (pure), `measureToastPosition(element)`, `samePosition`, `TOAST_CORNER`: where `ToastContext.jsx` puts the notifications, above any displayed `.suggestion-bar` that shares their columns |
| `docs/next-prompt-suggestions.md`, `docs/reports/2026-12-26-next-prompt-suggestions-acceptance.md` | Owner guide; acceptance record per condition and provider |
| `server/__tests__/helpers/byte-recorder.mjs` | A raw-mode program for a real tmux pane: logs every byte it reads, its draft and its submissions |
| `server/__tests__/suggestion-insert-*.test.js` | `-protocol` (message shapes), `-integration` (races over sockets), `-live` (bytes in a real tmux pane on a private socket; skipped without tmux) |
| `server/__tests__/suggestion-scheduler-*.test.js` | One suite per module; `-integration` holds the journeys, `-backend` runs the real `server/index.js` |

### Phase 1 — done 2026-12-26 (nothing committed)

Evidence: the Phase 1 verify command passed on the merged worktree, 18 files and 847 tests. Each piece was built red first. The full server suite was not run.

**Decisions**

- The objective is the first request, also when its turn was interrupted. Earlier requests that may state a limit are required pairs; more than six give `context_too_large`. A limit in an interrupted later turn gives `incomplete_history`.
- The cue rule for limits (`packet.js`) is English only. A limit in another language is kept no longer than any other request.
- Instructions: `AGENTS.md` then `CLAUDE.md` per folder, root to working folder, plus the documented files of Codex, Claude and Antigravity. Rule folders (`.cursor/rules`, `.kiro/steering`, `.claude/rules`) and `@imports` are not read.

**Repairs made in this phase** (no Verify note existed; the crew found these itself)

- Packet: limits were lost when old exchanges were trimmed, and an interrupted first request was not the objective.
- Claude reader: did not read the row shapes current transcripts have (attachment as first row, `origin.kind`, accepted suggestions, messages typed while the agent works).
- Antigravity reader: steps are now ordered by index, the last state of a step counts, and tool errors do not end a turn.

**Next**

- The context reader is not wired into the server. Phase 4 calls `findConversation` and `sessions.bind` at start and resume, `sessions.reset` at clear, `sessions.release` at the end, and supplies `readersFor`, `instructionsFor` and `report`.

**Risks**

- Kiro is not installed here: its format comes from open-source readers of its logs. `/rewind` and cancelled-prompt records are unverified.
- Remote hosts have no readers yet, so a remote terminal is withheld. Instruction lookup over SSH is untested, and there an unreadable `.claude` folder counts as absent.
- Withheld or empty by design: Codex `.jsonl.zst` rollouts and forked threads, and an Aider history file outside the working folder.
- A prompt edited by rewinding Claude stays in the history.

### Phase 2 — done 2026-12-26 (nothing committed)

Evidence, on the merged worktree: both Phase 2 verify commands passed (server 6 files, 369 tests; client 3 files, 275 tests), and the client builds. The full suites were not run.

**Decisions**

- Automatic detection covers only Claude and Codex, the providers CodeDeck already asks through an isolated text-only path. Every other saved agent stays selectable and needs an explicit background command. Phase 3 may widen `AUTO_ADVISOR_PROVIDERS` once it proves isolation.
- Saving settings needs an advisor that is set up only when it activates something: a switch is on, and the advisor changed or a switch went from off to on. Switching off always works, also with a removed agent.
- Any edit of the agent, a rename included, asks for a review of its explicit command. Saving the command again is the review.
- The executable must be an existing regular file with execute permission when it is saved. This is not checked again on read.
- Reserved keys answer 403 on the generic config routes and are left out of the list.

**Repairs made in this phase**: none. There was no Verify note.

**Risks**

- The settings screen was tested in jsdom only, never looked at in a real browser. Layout and narrow widths are unchecked.
- The browser client had no request timeout. Repaired in Phase 6.
- 401 does not occur: private access refuses with 403, in its own problem format and without an `X-Trace-Id` header.

### Phase 3 — done 2026-12-26 (nothing committed)

Evidence, on the merged worktree: the Phase 3 verify command passed, 9 files and 329 tests, in about 95 seconds. The `suggestion-context`, `suggestion-settings` and `SuggestionSettings` suites and the client build passed again, because the shared advice rule changed. The full suites were not run.

**Decisions**

- Explicit commands run under macOS `sandbox-exec`: they can write only in their own work folder, and cannot read CodeDeck's state, reach unix sockets such as tmux, or use the blocked ports. On another system they are refused. They get no API keys and no proxy variables.
- Claude and Codex are not sandboxed by CodeDeck. They start only with exactly the text-only flags in `shared/naming-providers.mjs`. `AUTO_ADVISOR_PROVIDERS` stays at these two.
- The breaker opens after 3 failures within 120 seconds and tries again after 60. It belongs to one agent and command revision. A cancellation, a decline, missing isolation and a bad packet are not failures.
- Bidirectional text marks are refused in a suggestion, because they can make a prompt read differently from what is sent.

**Repairs made in this phase**: none. There was no Verify note.

**Next** (Phase 4)

- Nothing calls the advisor yet. Create one `createAdvisorService` in `server/index.js`, with the backend and frontend ports as `blockedPorts`, and await its `close()` in the shutdown.
- `suggest` returns `suggestion {text, revisions}`, `none {revisions}`, `inactive`, `cancelled` or `failed {reason, message}`. Compare `revisions` with the current settings before showing a result.
- `suggest` does not limit how many requests run at once and does not know turns: the single claim per turn is Phase 4.
- Each run ends with a process sweep of about 0.3 to 0.5 seconds before the reply comes back, more on a busy machine.

**Risks**

- No real Claude or Codex was asked: the tests use invented programs in their place. Whether a model follows the instruction is unproven.
- An explicit command can still read the owner's other files and use the network. The sandbox limits writes and CodeDeck's own state, not reading.
- A descendant that loses its parent between two samples and also changes its group, `TMPDIR` and folder is not found. Outside macOS only parent and group are used, and that is untested.

### Phase 4 — done 2026-12-26 (nothing committed)

Evidence, on the merged worktree: both Phase 4 verify commands passed (server 12 files, 561 tests; client 2 files, 46 tests), and the client builds. The neighbouring driver, socket and settings suites passed too. The full suites were not run. Red and green runs per piece are in the run note.

**Decisions**

- One pane is active at a time: the newest focus wins. The conversation is read only on focus, on a changed screen or input, and every 10 seconds while evidence is missing, because reading blocks the backend's one thread.
- A claim is used up when the call starts. A failed, cancelled, finished or visible turn is never asked or shown again, also after focus returns.
- A resumed conversation, or one that changed inside the same pane, gets a suggestion only after the agent has been seen working. After a backend restart a resumed conversation therefore waits for its next turn.
- A typing burst is one input generation; `pending` or `visible` ends the burst. The backend sends `pending` before every new `visible`, and the client ignores a `visible` that arrives after typing without one.
- Focus from an observer or a phone is answered with `inactive`. A malformed frame gets the existing `protocol_error`.

**Repairs made in this phase**: none to earlier behavior; there was no Verify note. `npm run check:crew` failed on 13 uses of a reserved word, most from Phases 1 to 3. Two tests were reworded, and the other files are listed by exact path with a reason in `scripts/check-crew-boundary.mjs`. The steering documents now describe the feature as built so far.

**Risks**

- An agent that tmux names `node`, as some npm installs do, is `inactive` and gets no suggestion or reason. The terminal driver has the same limit.
- The journeys use Codex and Claude transcripts, invented terminals and an invented advisor. The other six providers are tested for eligibility and reading separately; their whole journey is task 6.2.
- That a real workflow run blocks suggestions is wired in `server/index.js` with `workflowOwns`, but only a real driver was tried in the real backend. The journeys simulate the workflow.
- Reading a Claude transcript blocks typing for about 15 ms at 5 MB and 168 ms at 100 MB, measured on this Mac.
- Remote terminals are withheld with `unbound_session`.

### Phase 5 — done 2026-12-26 (nothing committed)

Evidence, on the merged worktree: both Phase 5 verify commands passed, the client one with `usePromptSuggestions`, `terminalControl` and `ShortcutsOverlay` added (client 9 files, 247 tests; server 3 files, 22 tests, none skipped). The Chrome journey passed, and the client builds. The Phase 4 server command passed again (12 files, 589 tests), and so did the socket and driver suites. The full suites were not run. Red and green runs per piece are in the run note.

**Decisions**

- An action is used up when it arrives, before any check. Insert repeats the full check with a fresh pane reading. Success sends `suggestion_insert`, then `finished`; any doubt sends only a state. Nothing is retried or queued.
- The browser checks once more before the paste: same `id`, same input generation, pane active, page visible, window focused, input can go out. If that fails after a click, one warning says that nothing was typed. Typing, pasting and dismissing cancel silently.
- Only Ctrl+Shift+Space is taken, and only while a suggestion is visible. Tab, →, Enter, Escape and Ctrl+Space go to the agent, so Claude's own hint works as before.
- A key that acted on the bar is kept from the agent until it is released. Otherwise an Enter held on Insert would submit the prompt.
- While the owner selects text, a new state waits, because the bar resizes the terminal and that ends a selection.

**Repairs made in this phase** (there was no Verify note; the Chrome journey found both)

- The reason of a failed request vanished after about a second. `scheduler.js` now keeps `failed` until the next turn, a draft or lost focus.
- The terminal reached up to 4 px under the bar. The padding now sits on the wrapper in `Terminal.jsx`.

**Next** (Phase 6)

- For 6.2 and 6.3, start from `suggestion-stage.mjs` and `suggestion-bench.js`. Both use Codex and Claude transcripts only; the raw fixtures of all eight providers are in `suggestion-context-integration.test.js`.
- First repair the test "when two browsers and the tab keep changing places" in `suggestion-scheduler-integration.test.js`. It failed several times on a busy machine, also with the code from before Phase 5, because the last state was still `pending`. It passed 7 of 7 runs at the end of this phase. It waits a fixed 0.7 seconds and then reads the state; probably the advisor process is sometimes slower. Wait for `visible` or `finished` instead.

**Risks**

- No real agent CLI and no real advisor was used. In Chrome the agent is invented; in the tmux test the pane is real, but the program in it and the browser side are invented.
- Claude's own hint was tested as an empty prompt (`suggestion-scheduler-eligibility.test.js`) and by its keys reaching the agent, not in a live Claude Code.
- The first request of the Chrome journey once ended `failed agent_unavailable` on a busy machine. The cause is unknown and it was not seen again; the journey now prints the backend's log lines when a wait fails.
- `TerminalAreaMaximize` failed in 2 of 4 runs on a busy machine and passed 3 of 3 at the end. It mocks `Terminal`. Whether it also failed before Phase 5 was not checked.

### Phase 6 — done 2026-12-26 (nothing committed)

Evidence, on the merged worktree: server `suggestion-journey` 4 files, 216 tests; client `SuggestionJourney` 3 files, 140 tests; `suggestion-journey.mjs` passed; `suggestion-races.mjs` 7 of 7; the client builds; `git diff --check` is clean. Not run, left to Verify: both full suites, `check:catches` and `check:crew`.

**Repairs made in this phase** (there was no Verify note; the review of 6.4 found the product defects)

- With an advisor saved but every switch off, the focused pane was still read every second. Now nothing is looked at (`scheduler.js`).
- A running advisor outlived a backend that ended without a signal. An exit hook in `server/index.js` now closes the service.
- More credential formats in a conversation withhold it as `unsafe_context`, including a `passwd` value below a path or in escaped JSON (`packet.js`). GitLab, Stripe, npm and Google keys are also refused as background arguments.
- OpenCode and Muse skipped a last request without text, such as an image alone, and advised on the turn before it. Now `incomplete_history`.
- Settings requests in the browser had no time limit. Now 10 seconds, and the form unlocks with the draft kept.
- Ctrl+Shift+Space was swallowed while a text selection still showed a withdrawn suggestion. It now goes to the agent.
- The test "when two browsers and the tab keep changing places" now waits for `visible` or `finished`.

**Risks**

- No real agent CLI or advisor was used in any phase. The [optional external checks](../integration/2026-12-26-115529-next-prompt-suggestions-integration.md) cover that.
- A toast lay over the Insert and Dismiss buttons of the lower right pane. Repaired after the first Verify, below.
- Process and browser suites fail under heavy load. At a load average of 160, `suggestion-scheduler-integration` ("answers with crash") and `suggestion-insert.mjs` each timed out once in `pending`. Both passed when rerun at a load of 15.
- While one provider is off and another is on, the focused pane is still read each second, because only that tells which provider runs there.
- Explicit commands work only on macOS. After a SIGKILL of the backend nothing cleans up a running advisor.

### Repairs after the first Verify — done 2026-12-26 (nothing committed)

Verify found five defects, listed under 16 check IDs. The hashes of its three patches and receipts matched. Each defect had a failing test first.

- **Obsolete advice** (`scheduler.js`): the evidence is read again before advice is shown and before it is inserted; any difference drops it. Wider than the patch: a new turn is asked about at once, the dropped turn is never claimed again, Dismiss works while an insertion is being checked, and a failed read is ignored once the activation has changed. Tests: `suggestion-scheduler-engine`, `suggestion-journey-freshness`.
- **Moved folder** (`conversation-binder.js`): the folder is part of the match, so a move gives a new binding with the new project's instructions. Wider than the patch: the old binding is dropped before the new root is looked up, because the patch kept serving the old instructions when that lookup failed. Tests: `suggestion-scheduler-binder` (all eight providers), `suggestion-journey-freshness` (six).
- **Recent exchanges** (`packet.js`): four or five earlier exchanges all reach the advisor. The patch was used as it was. Tests: `suggestion-context-packet`, `suggestion-journey-freshness`.
- **Replacements** (`packet.js`): "replace", "in place of", "switch … to" and "change … to" are kept beyond the latest six, with their inflections. Instead of the patch's open-ended expression, each clause is scanned once, because Verify warned about its cost on long text. A clause ends at `.`, `!` or `?` only before a space or the end of the text: a first version ended it at any dot and lost "Change PostgreSQL 15.2 to SQLite" and "Switch config.json to SQLite". Tests: the same two.
- **Notifications over the buttons** (`ToastContext.jsx`, `utils/toastPosition.js`; there was no patch): the notifications stand 8 px above the bar and follow it every frame while one shows. They scroll when the space above is too low. Tests: `ToastContext.test.jsx`, `client/e2e/suggestion-toast.mjs`.

Evidence, on the merged worktree: server `suggestion-journey` and `suggestion-scheduler` 16 files, 879 tests; server `suggestion-context` and `suggestion-insert` 19 files, 822 tests; client `ToastContext`, `SuggestionBar`, `SuggestionJourney` and `usePromptSuggestions` 8 files, 340 tests; `suggestion-toast.mjs` 7 of 7; `suggestion-journey.mjs` passed, now without closing notifications first; the client builds. After the dot repair, which came last: `suggestion-context-packet` 132 tests and the 12 history tests of `suggestion-journey-freshness` passed; the others were not repeated.

**Next** (this was for the second Verify, which has run since; see below)

- Not run since these repairs: both full suites, `check:catches`, `check:crew`, `suggestion-races.mjs` and `suggestion-insert.mjs`.
- `.codedeck/runs/ea37e1e6/evidence/matrix.mjs` now exits 13. Its invented advisor ignores the abort signal, so closing the scheduler waits for the request about the new turn, which now starts at once. `matrix-abort.mjs` beside it is the same probe with an advisor that ends on abort: exit 0, all 22 cases.
- `evidence/toast.mjs` failed once at line 37, because the notification had gone after its 3 seconds before the check; it then passed three times.

### Repairs after the second Verify — done 2026-12-26 (nothing committed)

Verify found two defects, listed under four check IDs. The hashes of its two patches and receipts matched. Each defect had failing tests first, one for every case in Verify's `CASES` lines.

- **Advice that outlived its evidence** (`scheduler.js`; `advice.capture`, `review-1-2-1`): the evidence was compared before the last pane capture, so a record that disappeared, or a new turn that completed, during that capture still let the old advice be shown or inserted. It is now compared again after the final capture and the binding check, before either send. A changed turn is dropped and the current one is asked about once. The patch was used as it was. Tests: `suggestion-scheduler-engine` (changes during the final capture and during the second read), `suggestion-journey-capture` (over sockets: Claude, and Codex for a new turn).
- **Lost replacements** (`packet.js`; `packet.replacement`, `review-1-2-2`): "swap X for Y", "move from X to Y" and "drop X and use Y" disappeared after six later requests. They are now kept, or the advice is withheld when they cannot fit. Tests: `suggestion-context-packet`, `suggestion-journey-freshness`.
  - Narrower than the patch, which kept every request with "swap", "drop" or "move from": a cue counts only together with its connecting word, so "Drop the file here", "Fix the swap file" and "Move the helper to utils" stay optional.
  - Wider than the patch: inflections, "swap … with" and "swap … to", "Move the service from X to Y", the reverse order, "in favour of", and "Drop PostgreSQL. Use SQLite." over two sentences.
  - The text is still scanned once; 60,000 repetitions of each new cue are tested.

Evidence, on the merged worktree: `suggestion-scheduler-engine`, `suggestion-context-packet` and `suggestion-journey-capture` 3 files, 315 tests; `suggestion-journey-freshness` 76 tests; `git diff --check` is clean. Copies of Verify's `independent2/capture-client.mjs` and `independent2/intent.mjs` exit 0; both were run in the worktree of their own repair, not on the merged one.

**Limits**

- Other verbs, such as "migrate from X to Y" or "ditch X", are not recognized as replacements. (Repaired since for these and a few more: see "Repairs after the third Verify".)
- Some plain requests are now kept as if they were corrections, such as "Use the script to drop the table" or "Move the helper from a to b". That costs room, or advice when more than six are required.
- During the second evidence read a draft is noticed through CodeDeck's own input. The pane is not captured again after that read, so text typed from another tmux client in that moment is not seen. (Repaired since: see "Repairs after the third Verify".)

**Next** (Verify)

- Not run since these repairs: both full suites, `check:catches`, `check:crew`, the client build, the browser journeys and the other `suggestion-*` server suites. No client file changed.
- The engine test's absolute read counts went up with the second read: 5 instead of 3 for one delivery and one insertion, 3 instead of 2 for one delivery. Idle ticks still read nothing.

### Repairs after the third Verify — done 2026-12-26 (nothing committed)

Verify found three defects, listed under five check IDs. The hashes of its one patch, the receipt and the original source matched. Each defect had failing tests first, one for every case in Verify's `CASES` lines, and the cases that already passed are tested too.

- **Emphasized replacements** (`packet.js`; `packet.emphasis`, `review-1-3-2`): "**Swap** X for Y", "**Move** from X to Y" and "**Drop** X and use Y" disappeared after six later requests, because a cue had to be followed by a space. Emphasis (`*`, `**`, `***`, `_`, `__`) may now start or end at the verb and at "for", "from", "to" and "use". That includes emphasis over several words, such as "Switch **to SQLite**", "**Please swap** X for Y" and "Drop X **and use** Y"; Verify had not listed these. The advisor gets the exchange as it was written. Tests: `suggestion-context-packet`, `suggestion-journey-replacement` (new, over sockets, up to the advisor's input).
- **Unknown replacement verbs** (`packet.js`; `packet.verbs`): "migrate" and "transition from X to Y" and "ditch X and use Y" disappeared in the same way. They are now kept with their inflections, or the advice is withheld when they cannot fit. One cue alone, such as "Migrate the helper to utils" or "Ditch the file here", stays optional. Tests: the same two suites.
  - The saved patch covers both packet defects and was widened before use: three asterisks count too, and "convert", "port", "discard" and "scrap" were added.
- **Advice over a draft from another client** (`scheduler.js`; `pane.external.draft`, `review-1-3-1`): a draft typed in another tmux client during the second evidence read sends no input to CodeDeck, so the advice was still shown, or pasted after the draft. After that read the binding is now looked up again and the pane captured once more, last before either send. A draft, other text, a dialog, running work, another pane, instance or provider, or a pane that cannot be read drops the advice. There was no patch for this one. Tests: `suggestion-scheduler-engine`, `suggestion-journey-external-draft` (new, over sockets).

Evidence, on the merged worktree: `suggestion-scheduler-engine`, `suggestion-context-packet`, `suggestion-journey-capture`, `suggestion-journey-freshness`, `suggestion-journey-external-draft` and `suggestion-journey-replacement` 6 files, 568 tests, before emphasis over several words was added; after it `suggestion-context-packet` and `suggestion-journey-replacement` 2 files, 358 tests. Verify's `independent3/variants.mjs`, `verbs.mjs`, `pane.mjs` and `sentences.mjs`, and `independent2/capture-client.mjs`, each exit 0; `variants`, `verbs` and `sentences` were run again after that change. `git diff --check` is clean.

**Limits**

- A change while the last pane capture itself runs can be missed, in the pane or in the transcript. Two asynchronous reads cannot both be the last one. (Repaired since for the conversation and the instructions: see "Repairs after the fourth Verify" and "Repairs after the fifth Verify".)
- Verbs outside the list are still not recognized as replacements, such as "shift" or "transfer from X to Y", and "remove" or "dump X and use Y". The wordings are English only.
- More plain requests are now kept as if they were corrections, such as "Port the helper from a to b" or "Discard the draft and use the file". That costs room, or advice when more than six are required.

**Next** (Verify)

- Not run since these repairs: both full suites, `check:catches`, `check:crew`, the client build, the browser journeys and the other `suggestion-*` server suites. No client file changed.
- One delivery or one insertion now captures the pane three times instead of twice; the engine tests count this. Idle ticks capture as before.

### Repairs after the fourth Verify — done 2026-12-26 (nothing committed)

Verify found two defects, listed under 13 check IDs. Each had failing tests first, one for every case in Verify's `CASES` lines, and the cases that already passed are tested too.

- **Advice that outlived its evidence during the last capture** (`scheduler.js`, `context.js`; `capture.withdrawn`, also `advice.capture`, `capture.callback.after.change`, `capture.sockets.changed`, `capture.superseded`, `capture.thread.absent`, `capture.thread.newer`, `review-1-2-1`, `review-1-4-1`, `review-1-4-2`): a record that disappeared, or a new turn that completed, during the last pane capture still let the old advice be shown or inserted. The conversation is now read once more after that capture, with nothing awaited before either send (`confirms`). When it changed, is missing or cannot be read, the advice is dropped, and only a current turn is asked about, once. There was no patch for this one. Tests: `suggestion-scheduler-engine`, `suggestion-context-reader`, `suggestion-journey-capture`.
  - Decision: read the conversation again instead of comparing file times. Every reader is synchronous already, and this works the same for the providers that keep a database.
- **Triple underscores** (`packet.js`; `packet.triple.underscore`, also `packet.underscore.width`, `review-1-4-3`): "\_\_\_Swap\_\_\_ X for Y", and the same on "from" and "use", disappeared after six later requests. The hashes of the patch, the receipt and the original source matched. The patch was applied and then widened from `_{1,3}` to `[*_]{0,3}`, because bold italic written with both delimiters (`**_Swap_**`) was still lost. Tests: `suggestion-context-packet`, `suggestion-journey-replacement`.

Evidence, on the merged worktree with Node 22: `suggestion-scheduler` and `suggestion-insert` 14 files, 716 tests; `suggestion-context`, `suggestion-journey-capture`, `-freshness`, `-external-draft` and `-replacement` 20 files, 1,244 tests. Verify's `independent4/final.mjs`, `capture-terminal.mjs`, `markers.mjs` and `width.mjs`, `independent3/pane.mjs`, `variants.mjs`, `verbs.mjs` and `sentences.mjs`, and `independent2/capture-client.mjs` and `intent.mjs`, each exit 0. `git diff --check` is clean.

**Limits**

- The pane can still change after it was captured, and an instruction file, such as `AGENTS.md`, can change during the last capture. Only the conversation is read again at the send. (Repaired since for the instructions: see "Repairs after the fifth Verify".)
- Verbs outside the list are still not recognized as replacements, and the wordings are English only, as before.

**Next** (Verify)

- Not run since these repairs: both full suites, `check:catches`, `check:crew`, the client build, the browser journeys and the other `suggestion-*` server suites. No client file changed.

### Repairs after the fifth Verify — done 2026-12-26 (nothing committed)

Verify found two defects, listed under three check IDs. Each had failing tests first, one for every case in Verify's `CASES` lines, and the cases that already passed are tested too.

- **Advice that outlived the project's instructions during the last capture** (`context.js`, `instructions.js`, `service.js`; `capture.instructions`, `review-1-5-1`): when `AGENTS.md` was revised or removed during the last pane capture, the old advice was still shown or inserted, because `confirms` used the instructions it had read before. It now resolves them again together with the conversation, with nothing awaited before either send. When they changed, are gone, appeared, stand in another order or cannot be read, the advice is dropped. The same turn is not asked about again. In `scheduler.js` only a comment changed. There was no patch for this one. Tests: `suggestion-context-instructions` (both variants), `suggestion-context-reader`, `suggestion-scheduler-engine`, `suggestion-journey-capture` (also a new `CLAUDE.md` or `AGENTS.override.md`, and a folder or a broken link in place of `AGENTS.md`).
  - Decision: one resolver with an asynchronous and a synchronous driver, not a second synchronous copy. Discovery, precedence and path checks cannot drift apart that way. The asynchronous reads before the capture stay as they were.
- **Four or more emphasis markers** (`packet.js`; `packet.emphasis.four`): "\_\_\_\_Swap\_\_\_\_ X for Y", the same on "from" and "use", and "\*\*\_\_Swap\_\_\*\* X for Y" disappeared after six later requests, because `EMPHASIS` stopped at three markers. It now takes a whole run. The hashes of the patch, the receipt and the original source matched, and the patch was applied as written. Tests: `suggestion-context-packet` (also "to" and "for", asterisks, mixed runs, 40 and 1,000 markers, and runs of 60,000 in linear time), `suggestion-journey-replacement` (also seven corrections that do not fit, withheld before an advisor starts).
- **Two empty rejection handlers** (`context.js`, `instructions.js`), which the repair of the instructions had brought in: `npm run check:catches` refused them (red: exactly these 2 problems, exit 1). Each now says inside it why the rejection is safe to ignore: the `TypeError` on the next line already reports the broken contract. Nothing else changed. Green: `npm run check:catches` exits 0; `suggestion-context-reader` and `suggestion-context-instructions` 2 files, 166 tests.

Red, before each repair: `suggestion-context-reader` and `suggestion-scheduler-engine` 21 failed and 222 passed; `suggestion-journey-capture` 20 failed and 24 passed; `suggestion-context-packet` 126 failed and 469 passed; `suggestion-journey-replacement` 11 failed and 20 passed.

Green, on the merged worktree with Node 22: `npx --no-install vitest run --maxWorkers=1 suggestion-context suggestion-scheduler suggestion-journey-capture suggestion-journey-freshness suggestion-journey-external-draft suggestion-journey-replacement suggestion-journey-matrix` 32 files, 2,356 tests. Copies of Verify's `independent5/instructions.mjs` (6 cases), `limits.mjs` (45) and `related.mjs` (3) each exit 0.

**Limits**

- The pane can still change after it was captured, before the send.
- The instructions are read synchronously, so a very slow disk holds the backend up for that moment. It happens once per delivery or insertion, never on an idle tick. (Since the sixth Verify also before a claim: see below.)
- Verbs outside the list are still not recognized as replacements, and the wordings are English only, as before.

**Next** (Verify)

- Not run since these repairs: both full suites, the client build, the browser journeys and the other `suggestion-*` server suites. No client file changed. `check:catches` and `check:crew` were run and exit 0.
- Verify's `independent5/guard.mjs` and `independent4/capture-terminal.mjs` build the context themselves and stop with "instructionsNow is required" until that port is added. Copies with the port are in `.codedeck/runs/ea37e1e6/evidence/develop8/` and exit 0.

### Repairs after the sixth Verify — done 2026-12-26 (nothing committed)

Verify found one defect, listed under two check IDs. It had failing tests first, one for every case in Verify's `CASES` line, and the cases that already passed are tested too. No task was open: nothing is left to build.

- **An advisor call with instructions that were no longer current** (`scheduler.js`; `claim.instructions`, `review-1-6-1`): when `AGENTS.md` was revised or became unreadable during the pane capture before the first claim, the old rules were sent to the advisor and the turn's one call was used up. The later check then dropped the answer, so the owner got nothing, also after access was restored. The turn is now confirmed before it is claimed. On a mismatch nothing is claimed or sent, the state is `waiting`, and the turn is evaluated again: once the rules can be read there is one call, and it holds only the current ones.
  - The rule: whatever leaves the scheduler rests on evidence confirmed after the last await. Three things leave it: the first claim with its advisor call, `visible` and `suggestion_insert`.
  - Why the earlier repairs missed it: each guarded the exit and the moment that had been reported, always for advice that already existed. The first claim went out on evidence read before two awaits, the pane capture and the binding lookup.
  - Decision: one `context.confirms` that all three exits pass, instead of the second check before the claim that the patch added. The hashes of the patch, the receipt and the original source matched and `git apply --check` passed, but its lines were not applied as written; what it does before a claim is the same.
  - Tests: `suggestion-scheduler-engine` ("evidence before the first claim": nine changes and an unchanged control, each during the last pane capture and during the last binding lookup, and a confirmation that throws), `suggestion-journey-claim` (new, over sockets, up to the advisor's input).

Red, before the repair: `suggestion-scheduler-engine` 19 failed, and the two unchanged controls passed; `suggestion-journey-claim` 4 failed and 2 passed.

Green, on the merged worktree with Node 22: `npx --no-install vitest run --maxWorkers=1 suggestion-scheduler-engine suggestion-journey-claim suggestion-journey-capture suggestion-journey-external-draft suggestion-context-reader` 5 files, 320 tests, and `suggestion-journey-freshness` 76 tests. A copy of Verify's `independent6/claim.mjs` exits 0. `npm run check:catches` exits 0.

**Limits**

- The synchronous read of the conversation and the instructions now also happens each time a finished turn is evaluated, before its claim, not only per delivery or insertion.
- An advisor that has already started keeps the rules it was given. When they change after that, its answer is dropped.
- The pane can still change after it was captured, before the send.

**Next** (Verify)

- `suggestion-journey-freshness` "drops it on a malformed record" failed once on a busy machine (load average about 10): no outcome had arrived when its fixed wait of 0.7 seconds ended. It then passed 6 times alone and once with the whole file. The likely cause is the load; that is not proven, and the test was not changed.
- Not run since this repair: both full suites, `check:crew`, the client build, the browser journeys and the other `suggestion-*` server suites. No client file changed.

### Feature test — Phase 6, 2026-12-27

**FULLY TESTED locally** on `codex/next-prompt-suggestions`. Three scheduler and eight client regressions first failed. Repairs cover drafts entered during a session lookup, a new turn between polls, command edits during a settings refresh and expired suggestions while copying. All 3,781 suggestion tests and the four Chrome journeys passed, including positive and withheld cases for all eight providers.

The client suite passed 3,930 of 3,930. The server suite had one unrelated Analyse timeout and eight skips. The test agent now waits for a complete iteration identifier. Its file passed 18 of 18 on rerun, giving 12,341 passes and eight skips across the two runs. Build and repository checks passed. See the [acceptance record](../reports/2026-12-26-next-prompt-suggestions-acceptance.md) for evidence and limits. Check integration with current `main` before release. Live providers remain outside local acceptance.
