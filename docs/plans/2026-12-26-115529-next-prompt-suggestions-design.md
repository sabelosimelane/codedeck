# Next prompt suggestions — Design

**Date:** 2026-12-26

**Scope:** One shared saved advisor for eight independently enabled terminal providers.

[Specification](../specifications/2026-12-26-115529-next-prompt-suggestions-spec.md) · [Phased todo](../todos/2026-12-26-115529-next-prompt-suggestions.md) · [External checks](../integration/2026-12-26-115529-next-prompt-suggestions-integration.md)

## 1. Architecture and sequence

The difficult part is proving which conversation finished. The current terminal input readers recognize eight layouts. History search recognizes four providers and limits its first prompt to 200 characters. A quiet terminal and a search hit cannot establish the original objective or final reply.

Applying the Theory of Constraints puts conversation identity first. Prove both a successful read and a refusal for each provider. If one reliable source covers several providers, share that implementation while retaining each provider’s tests. The alternative of extracting visible screen text alone fails after long output or a terminal reset.

```mermaid
flowchart LR
  A[1 Verified completed turn] --> B[2 Configure the advisor]
  A --> C[3 Ask for advice]
  B --> D[4 Schedule once]
  C --> D
  D --> E[5 Insert on request]
  E --> F[6 Verify all eight]
```

Phases 2 and 3 share a definition of a saved advisor, its revision and background invocation. Agree on the shape from spec §4–5 in Phase 1. Phase 2 persists it. Phase 3 consumes it from fixtures. Neither phase needs the other’s output before Phase 4. Each slice ends in a working, independently testable behavior.

## 2. Example journey

A user has two terminals in the same checkout. One is investigating a retry failure, the other is reviewing a patch. Both finish while the user is in the review pane.

1. The browser reports the focused review pane. CodeDeck checks that this client owns input, the provider switch is on and the agent has finished a new turn at an empty prompt.
2. The context reader binds the review conversation to its host, session, pane instance and turn. It includes the user’s earlier “review only” limit. The retry investigation contributes no text.
3. CodeDeck atomically claims the turn and asks the saved advisor for one reply. “List any untested branches in the patch” is suitable. “Apply the fixes” exceeds the review request.
4. If the user starts typing, the pending reply loses permission to appear. If the user inserts it, the terminal receives literal editable text. Only the user presses Enter.
5. On moving to the retry pane, CodeDeck checks its latest turn. If the original objective is missing, it explains the gap without invoking the advisor.

## 3. Entities, boundaries and invariants

| Owner | Record or message | Fields and lifetime |
| --- | --- | --- |
| SQLite settings | Shared advisor and switches | Nullable agent ID, revision and exact provider map. One global value. |
| SQLite settings | Agent invocation | Stable agent ID, reviewed agent revision, settings revision, mode, executable and arguments. One value per configured agent. |
| Session registry | Completion identity | Host, terminal, pane, incarnation, provider, conversation and turn. Invalidate on reset or replacement. |
| SQLite deduplication | Last claim | Last verified identity and ordinal per host, session and pane, without conversation text. Survives reconnection and process restart. |
| Context reader | Evidence | Original objective, prior ordered pairs, current request and reply, instruction paths and text. Request lifetime only. |
| Scheduler | Active request | Turn identity, controller, input and focus generations, revisions and cancellation signal. Never trust identifiers from terminal text. |
| UI | Suggestion | Opaque one-use ID, status, accessible reason or plain text. Drop on loss of eligibility. |

Use the existing `configs` key-value table and [existing schema](../schemas/schema.dbml). Reserve distinct namespaces for settings, agent-specific invocation and last claims. No new column or table. These keys must not be reachable through generic settings writes. Check that restriction on read, save, import and export. Keep duplicate prevention independent of sensitive transcript storage.

See spec §3 and §6 for states and transitions. The public provider IDs are `claude`, `codex`, `cursor`, `agy`, `opencode`, `muse`, `kiro` and `aider`. Command mode is `auto` or `explicit`. Advisor output is `suggestion` or `none`. No missing value stands for success.

## 4. Service responsibilities

### 4.1 Read a verified turn

Bind new and resumed sessions when the conversation becomes identifiable. A provider adapter accepts only evidence belonging to that session, then emits a verified turn or a reason. Retain only scoped identifiers needed for continuity. Obtain the original objective and recent pairs from verified conversation evidence, never from raw keyboard capture. Consult the actual host and working tree. Treat missing, malformed and unavailable evidence separately.

Use one fixture contract for each provider. Include the normal record format, redrawn progress, edited input, an accepted or ignored native hint, interruption, long output, two tabs and a reset. Observe the exact packet at an injected local runner boundary. A successful fixture must exercise production parsing and binding. Track any unverified assumptions about real formats in the integration checklist.

### 4.2 Save settings and resolve the advisor

Read agents through the existing Settings list. Do not reuse eligibility filters from session naming, Assistant or Driver. Resolve ID and revision on the server. Recognized text-only invocations can be derived without executing them. When setup is required, show the explicit executable and arguments editor for that agent. Display the destination before activation. Validate and commit each replacement atomically. Preserve dirty edits and show a clear error on a conflicting save.

### 4.3 Run a single background request

Reuse the restricted invocation patterns where they fit. A provider’s ability to launch interactively does not prove text-only support. Avoid Crew’s normal automatic execution mode. Keep background requests independent of the terminal process. Never grant a custom process access to the workspace, terminal controls, workflow sockets or the surrounding shell environment merely because it is saved.

Send validated data on stdin. Require isolation and bounded execution before admitting an invocation. Use a local test process to verify exact arguments, input, output limits, cancellation, cleanup and denied side effects. Separate a valid decline from an error. No provider substitution or inferred owner permission.

### 4.4 Claim and deliver

The server owns settings and claim state. A pure eligibility decision considers the latest completed turn, provider switches, current controller, visibility, empty prompt and automation state. Validate evidence before committing a claim. Inside the transaction, compare the live identity, revisions and latest claim. Dispatch only after commit. A crash after that point may forgo one suggestion. This trades a missed hint for avoiding a duplicate paid request.

Use explicit cancellation on stale work. Reject late results again after the process returns. Do not block terminal rendering while an advisor is slow. Treat stale insertion requests as consumed. The browser checks current focus and input synchronously before paste. Its disconnect path discards advice instead of buffering it.

## 5. Owner API and terminal contract

| Method | Resource | Request → success |
| --- | --- | --- |
| GET | `/api/prompt-suggestions/settings` | No body → complete settings and revision |
| PUT | `/api/prompt-suggestions/settings` | Complete settings with expected revision → committed settings |
| GET | `/api/prompt-suggestions/agents/:agentId/background` | No body → explicit or automatic configuration |
| PUT | `/api/prompt-suggestions/agents/:agentId/background` | Reviewed agent and configuration revisions → committed configuration |

The four operations return 200 on success. See spec §7–8 for field definitions, examples, authorization, errors and tracing. Keep the existing released client contracts unchanged. Verify invalid input, boundary cases, empty values, malformed content, denial, concurrent saves and safe errors using the local router.

Use the existing terminal connection for `suggestion_focus`, `suggestion_state`, `suggestion_action` and `suggestion_insert`. The browser cannot set the model, identity or transcript through this channel. An Insert action gets one matching authorization. Recheck input after the response. Literal paste must preserve the original text without a trailing newline.

## 6. Implementation map

These are future development areas. Names are proposed where a component does not yet exist. The 12 entries below group the work by responsibility.

| # | Area | Work |
| --- | --- | --- |
| 1 | Shared values | Define suggestion settings, evidence, messages, output validators and enums under `shared/`. Reuse agent definitions. |
| 2 | Terminal evidence | Extend the binding seam around `server/agent-history/` and terminal observations without changing history search results. |
| 3 | Context assembly | Isolate provider adapters, instruction resolution and pure packet selection in a suggestions module. |
| 4 | SQLite repository | Own reserved config keys, field validation, optimistic updates and transactional claims. |
| 5 | Settings controller | Mount owner-only resources through existing router, error and tracing conventions. |
| 6 | Advisor process | Resolve saved agents, enforce a text-only invocation and validate provider output. Keep naming and Driver behavior intact. |
| 7 | Scheduling | Connect focus, terminal readiness, identity, cancellation and stale-result rejection to the terminal session lifecycle. |
| 8 | Settings UI | Extend Settings → Agents with advisor, switches, disclosure, custom setup and save feedback. |
| 9 | Terminal UI | Connect active-pane focus and the suggestion bar to the existing terminal controller and a literal insertion operation. |
| 10 | Server tests | Provider fixtures, temporary SQLite, authenticated local requests, process fixtures, fake clocks and real isolated terminal transport. |
| 11 | Client tests | Settings state, input races, accessible status, shortcut conflicts, split panes, narrow windows and native hints. |
| 12 | Journey tests and guidance | Local cross-phase browser exercise, sanitized evidence matrix and operator instructions. |

## 7. Verification strategy

Use the [todo](../todos/2026-12-26-115529-next-prompt-suggestions.md) as the execution record. Pair each pure test with an integration test at its real CodeDeck boundary. Use synthetic provider data and isolated processes. A passing fixture is evidence for the tested format only. Keep [live confirmations](../integration/2026-12-26-115529-next-prompt-suggestions-integration.md) separate.

For every provider record a positive completed turn, no call on incomplete evidence, exact conversation isolation, one call across duplicate events, one editable insertion and no automatic submission. Record the input type and whether the test used a fake or a real local boundary. A skip cannot serve as a positive result.
