# Next prompt suggestions — Feature specification

**Version:** 1.0

**Date:** 2026-12-26

**Status:** Draft

**Companion documents:** [Design](../plans/2026-12-26-115529-next-prompt-suggestions-design.md) · [Implementation todo](../todos/2026-12-26-115529-next-prompt-suggestions.md) · [External checks](../integration/2026-12-26-115529-next-prompt-suggestions-integration.md)

## 1. Outcome and scope

When a coding agent finishes, CodeDeck suggests one useful next instruction for the user to consider. For example, after an intermittent test failure, the suggestion could be “Check whether the same test fails on the base branch before changing the code.” The user decides what to send. Success means the advice advances the current goal and respects earlier limits, even when it differs from what the user would probably type.

### 1.1 Agreed behavior

- Support Claude, Codex, Cursor, Antigravity, OpenCode, Muse, Kiro and Aider together in the first release. Each terminal provider has its own switch. On first setup only Claude starts off.
- Choose one shared advisor from **all saved agents** in Settings → Agents. The selected agent supplies the model. Detect a suitable background invocation automatically and offer explicit configuration when needed.
- Use only the original objective, earlier exchanges, latest submitted request and latest reply. Retain corrections and scope limits from the conversation. With incomplete context, withhold advice, make no inference call and explain why discreetly.
- Generate automatically for the active terminal after a completed turn. On return to a background terminal, consider only its latest completed turn. Switching tabs alone never earns another call.
- Show a bar below the terminal. Insert by click or shortcut, edit in the normal prompt and submit separately. Dismiss explicitly or by typing.

### 1.2 Proposed engineering boundaries

The contracts, limits, storage keys and shortcut below are design proposals for this release. The scope is the owner’s interactive CodeDeck terminal workspace, including split panes. Keep existing agent launch, native provider suggestions, session naming, Assistant chat, workflow approvals, Driver and Crew behavior unchanged. The advisor has no authority to send input or act on a project. A saved agent that starts a workflow still appears in the selector.

Use the same checks for a remote terminal. Its host must provide verified conversation evidence. Do not read a similarly named local checkout. A valid unavailable result for one session does not establish coverage for a provider.

## 2. Domain hierarchy

```mermaid
flowchart TD
  Settings[Global suggestion settings] -->|select one by ID| Agent[Saved agent]
  Agent -->|uses| Model[Configured model or CLI default]
  Agent -->|when detection needs help| Explicit[Explicit background command]
  Settings -->|eight switches| Provider[Terminal provider]
  Project[Project and worktree] --> Terminal[Terminal session and pane instance]
  Terminal --> Provider
  Terminal --> Conversation[Bound conversation]
  Conversation --> Turn[Completed turn]
  Turn --> Context[Validated context]
  Context --> Advice[One advisory result]
  Model --> Advice
  Advice --> Bar[Active pane suggestion bar]
```

Settings belong to the CodeDeck installation. The terminal provider determines eligibility. The shared advisor determines who sees the context and writes the suggestion. For example, a Claude advisor can suggest a next step for a Codex terminal while Claude terminals have CodeDeck suggestions switched off.

## 3. Activation and lifecycle

No selection means no inference. Before the first save, show the seven enabled switches, Claude off, the effective advisor and model, and a disclosure that only conversation text from enabled terminals may go to that agent’s provider. The user can change switches before saving. Preserve all later choices, including all off, across refresh, restart and advisor replacement.

```mermaid
stateDiagram-v2
  [*] --> Inactive
  Inactive --> Waiting: saved advisor and enabled provider
  Waiting --> Checking: active with a new completed turn
  Checking --> Withheld: evidence missing or ambiguous
  Checking --> Pending: verified context and empty prompt
  Pending --> Visible: one current suggestion
  Pending --> Finished: no useful next step or stale result
  Pending --> Failed: execution or validation error
  Visible --> Finished: insert, dismiss or type
  Withheld --> Finished: dismiss or type
  Failed --> Finished: dismiss or type
  Withheld --> Waiting: new verified evidence or new turn
  Failed --> Waiting: new turn
  Finished --> Waiting: new turn
  Waiting --> Inactive: disabled or unconfigured
```

When a window, tab or pane loses focus, pause polling and retain its delivered suggestion, “No suggestion” or unavailable message on the same connection. Each pane keeps its own bar until dismissal, input or invalidation. A new turn, loss of control or a disconnect invalidates the old result. A newly completed background turn remains unclaimed until the pane becomes active. See §10.2 for a request already in flight.

## 4. Persistent settings

Use the existing SQLite `configs(key, value)` table described in [the schema](../schemas/schema.dbml). Reserve the keys below for owner-only validated access. No new table, changed column or schema migration is proposed. Block generic config reads, writes, imports or exports that would expose or overwrite reserved command settings. Never persist transcripts, suggestions or raw model output in these rows.

### 4.1 Suggestion settings

One JSON value at `promptSuggestions.v1`. Only an absent row represents first use. A corrupt existing row is an error.

| Field | Type | Constraints | First use |
| --- | --- | --- | --- |
| revision | integer | Safe integer. Zero only before the first save. Increment on each successful replacement. | 0 |
| agentId | UUID v4 or null | Saved agent identifier. Null explicitly unsets the advisor. | null |
| enabled | object | Exactly the eight boolean fields below. No missing or surplus keys. | As below |
| enabled.claude | boolean | Claude Code terminal | false |
| enabled.codex | boolean | Codex terminal | true |
| enabled.cursor | boolean | Cursor terminal | true |
| enabled.agy | boolean | Antigravity terminal | true |
| enabled.opencode | boolean | OpenCode terminal | true |
| enabled.muse | boolean | Muse terminal | true |
| enabled.kiro | boolean | Kiro terminal | true |
| enabled.aider | boolean | Aider terminal | true |

### 4.2 Agent background configuration

Use one optional JSON value per stable agent UUID at `promptAdvisor.v1.<agentId>`. Keep the interactive command separate. The user edits an executable and ordered arguments, shown together as the background command. Never interpolate a transcript into a shell string.

| Field | Type | Constraints | First use |
| --- | --- | --- | --- |
| agentId | UUID v4 | Must equal the key suffix and reference the requested agent. | Required |
| agentRevision | integer | Positive safe revision of the agent the user reviewed. | Current agent revision |
| revision | integer | Compare and increment as in §4.1. | 0 |
| mode | enum | `auto` or `explicit` | auto |
| executable | string or null | Null in auto. Otherwise an absolute, validated local executable path, 1–1024 characters, free of controls. | null |
| args | array of strings | Empty in auto. Otherwise 0–32 literal arguments, each 1–512 characters, no controls, secrets or shell evaluation. | [] |

Resolve the model from the selected definition. If a preset omits its model, label it “CLI default”. A custom executable defines its own model. Never infer a replacement from the terminal provider. A rename keeps the selected ID. Revalidate any changed command or model before using it. Require review of a stale explicit configuration. Keep a removed selection visibly unavailable until the owner changes it. Do not select another agent or resurrect a removed configuration for a new agent with the same name.

### 4.3 Last claimed turn

One reserved value per host, terminal session and pane at `promptLastTurn.v1.<scope>`. Encode the three identifiers as a collision-free tuple. The absence of a marker means that this pane has no recorded claim. It grants no authority to infer without current completion evidence.

| Field | Type | Constraints | Default |
| --- | --- | --- | --- |
| identity | object | Exact seven fields from §5.1. Host, session and pane must match the key. | Required |
| ordinal | integer | Nonnegative safe position from a verified ordered turn source, scoped to the conversation and pane instance. | Required |

Reject stale order within a conversation. Accept a change of conversation or pane instance only after confirming its live binding. A late notification cannot replace the marker for a newer conversation.

## 5. Turn and context records

### 5.1 Turn identity

The server owns turn identity. Only the claim marker in §4.3 persists. There are no default identities. Every field is required. Reject malformed values before using them. Withhold when valid evidence is unavailable.

| Field | Type | Constraint |
| --- | --- | --- |
| hostId | string | Nonempty canonical host identity from the terminal registry |
| sessionId | string | Existing authorized terminal session on that host |
| paneId | string | Live pane belonging to the session |
| incarnationId | string | Nonempty instance identity that changes on replacement |
| provider | enum | One of the eight terminal IDs in §4.1, verified against the running agent |
| conversationId | string | Nonempty stable provider or adapter identity bound to this exact conversation |
| turnId | string | Nonempty stable completion identity unique within that conversation. A request that an agent completes again, after a background task or another agent woke it, has a new one for each later final reply |

Compare the entire tuple. Separately track the controlling connection, activation generation, input generation and settings, agent and background revisions. Generations are monotonic nonnegative safe integers. Bind delivery to the original generations and revisions. A stale result cannot become current again after a tab switch away and back.

### 5.2 Evidence packet

| Field | Type | Constraint |
| --- | --- | --- |
| objective | string | Verified original user request in this conversation, nonblank and complete |
| exchanges | array | Up to six previous completed exchanges in order. Empty only when no earlier exchange exists or they fall outside the stated budget. |
| exchanges[].user | string | Nonblank submitted user message for that exchange |
| exchanges[].assistant | string | Nonblank final reply for the same exchange |
| currentRequest | string | Nonblank actual submitted request for the latest completed turn |
| latestReply | string | Nonblank final reply for that request, excluding tool output and reasoning |

An adapter must establish the first objective and a continuous recent history. Missing exchanges within that window are an evidence gap. Preserve later corrections, even when trimming older optional history. Do not treat a truncated search title, visible screen, idle timer or folder match as the objective. Keep internal identifiers out of model input.

### 5.3 Advisory result

| Field | Type | Constraint |
| --- | --- | --- |
| kind | enum | Exactly `suggestion` or `none` |
| text | string | Present only for `suggestion`. One trimmed, nonblank line of 1–500 Unicode scalar values. Reject controls, escape sequences, line separators and invalid Unicode. |

Reject unknown fields, extra messages, duplicate JSON keys, commands masquerading as terminal controls and malformed provider envelopes. An explicit `none` is a successful outcome. An empty response is a failure.

## 6. States and reasons

| Value | Meaning and visible behavior |
| --- | --- |
| `inactive` | No selected advisor, ineligible terminal or disabled provider. No bar. |
| `waiting` | No eligible completed turn. Do not occupy the prompt. |
| `withheld` | Missing evidence. Show a reason and Dismiss. No call. |
| `pending` | One request running. Preserve focus and input responsiveness. |
| `visible` | Current suggestion available for insertion or dismissal. |
| `declined` | The advisor was asked and returned `none`. Show “No suggestion” and Dismiss. No repeat on focus. |
| `finished` | Dismissed, inserted or invalidated. No bar. No repeat on focus. |
| `failed` | Show a safe explanation and Dismiss. Keep ordinary terminal input available. |

Withheld reasons are `unbound_session`, `missing_objective`, `incomplete_history`, `missing_reply`, `unsafe_context` and `context_too_large`. Failure reasons are `setup_required`, `agent_unavailable`, `invalid_data`, `timeout`, `execution_failed` and `invalid_reply`. Do not include provider stderr or conversation text in a reason.

Log every request once as `suggestion.outcome` with the terminal, the provider and one of `shown`, `declined`, `failed` (with its reason), `inactive`, `cancelled` (stopped before the answer) or `discarded` (answered, not shown). The last two name the cause: `left` (focus or control lost, or the terminal ended), `input`, `changed`, `shutdown` or `advisor`. Never log the suggestion or any conversation text.

## 7. Owner settings API

Use the existing owner and same-origin checks. Only the authorized owner browser may configure inference or request terminal advice. Reuse the saved agent source already feeding Settings. Do not derive the list from the naming or Driver allowlists.

| Method | Path | Action | Success |
| --- | --- | --- | --- |
| GET | `/api/prompt-suggestions/settings` | Read singleton, including first-use state | 200 |
| PUT | `/api/prompt-suggestions/settings` | Replace the selection and all eight switches atomically | 200 |
| GET | `/api/prompt-suggestions/agents/:agentId/background` | Read one agent’s inference setup | 200 |
| PUT | `/api/prompt-suggestions/agents/:agentId/background` | Save or explicitly return to automatic detection | 200 |

These are single resources, with no list, query parameters or request bodies on GET. Require JSON on PUT. Reject unknown fields, invalid types and stale revisions. Compare revisions and resolve the agent inside the write transaction. Refuse activation of an unconfigured advisor with an actionable setup error. Settings can always be disabled or cleared. Process a saved command as data at configuration time. Saving never executes it.

Use the shared RFC 9457 handler with `traceId` and field issues on 400. Return 400 for malformed input, 401 for missing authentication, 403 for denied access, 404 for an unknown target agent, 409 for a version conflict or incomplete activation, 500 for internal faults and 503 for unavailable dependencies. A previously saved missing agent ID remains readable in the singleton so the user can repair it. Keep released clients compatible. Any extension of an existing collection follows [CodeDeck API standards](../steering/api-standards.md) with pagination, allowed filters and deterministic sorting.

## 8. Wire examples

### 8.1 Settings

Example PUT body. The initial GET returns this shape with `agentId` null and revision zero. A successful PUT returns the complete saved object with the incremented revision. Setting `agentId` to null disables inference and retains the submitted switches.

```json
{
  "revision": 0,
  "agentId": "11111111-1111-4111-8111-111111111111",
  "enabled": {
    "claude": false, "codex": true, "cursor": true, "agy": true,
    "opencode": true, "muse": true, "kiro": true, "aider": true
  }
}
```

### 8.2 Agent background settings

GET and PUT success share the PUT shape. The example shows an invented executable. Automatic detection uses `"mode": "auto"`, `"executable": null` and `"args": []`.

```json
{
  "agentId": "11111111-1111-4111-8111-111111111111",
  "agentRevision": 3,
  "revision": 0,
  "mode": "explicit",
  "executable": "/opt/example/advisor",
  "args": ["--text-only"]
}
```

### 8.3 Problem example

```json
{
  "type": "about:blank",
  "title": "Bad Request",
  "timestamp": "2026-12-26T10:00:00.000Z",
  "status": 400,
  "error": "Validation Error",
  "message": "One or more fields failed validation.",
  "path": "/api/prompt-suggestions/settings",
  "traceId": "example-001",
  "errors": [{"field": "enabled.kiro", "message": "Expected a boolean"}]
}
```

### 8.4 Inference exchange

A custom background process receives one JSON object on stdin, including the advisory instruction and validated context. It returns exactly one result on stdout. Recognized providers may wrap the same logical input and output in native formats.

```json
{
  "instruction": "Suggest one useful follow-up within the user's constraints. Return a suggestion or none.",
  "context": {
    "objective": "Diagnose the intermittent failure locally.",
    "exchanges": [],
    "currentRequest": "Diagnose the intermittent failure locally.",
    "latestReply": "The isolated test passed once."
  }
}
```

```json
{"kind":"suggestion","text":"Repeat the isolated test and compare the same run on the base branch."}
```

```json
{"kind":"none"}
```

### 8.5 Terminal messages

Use the existing authorized terminal connection. Derive the session and controlling user from the connection. Reject unknown fields, invalid transitions and messages from observers. The client never submits conversation text, project paths or launch commands on this channel.

| Direction and type | Required fields and checks |
| --- | --- |
| Client `suggestion_focus` | `active` boolean for the foreground pane. `inputGeneration` nonnegative safe integer that advances when typing starts. Send false on blur or hide. |
| Server `suggestion_state` | `state` from §6. A fresh opaque `id` and validated `text` only for visible advice. A matching `reason` only for withheld or failed. |
| Client `suggestion_action` | `id` for current advice, `action` either insert or dismiss. Exactly one consumption. |
| Server `suggestion_insert` | Single-use authorization for the bound `id` and exact `inputGeneration`. Client must recheck local eligibility immediately before literal paste. |

```json
{"type":"suggestion_focus","active":true,"inputGeneration":4}
```

```json
{"type":"suggestion_state","state":"visible","id":"example-7","text":"Compare the failure on the base branch."}
```

```json
{"type":"suggestion_action","id":"example-7","action":"insert"}
```

```json
{"type":"suggestion_insert","id":"example-7","inputGeneration":4}
```

```json
{"type":"suggestion_state","state":"withheld","reason":"missing_objective"}
```

A stale or duplicate action never authorizes a second paste. Clear expired UI state. Report malformed protocol input through the existing terminal error path without echoing values. Older clients that never signal focus receive no suggestion frames.

## 9. Context and advisor rules

### 9.1 Identify the conversation

Use verifiable provider events or a session-specific transcript with completion evidence. Establish the relationship at start or resume, including manually launched sessions where possible. Link each new prompt to its actual submitted text after editing. Ignore progress, redraws, tool operations, unaccepted native suggestions and aborted or interrupted turns. A reset starts a new conversation. Reopening an existing completed turn must not manufacture another completion.

| Terminal | CodeDeck evidence to exercise with fixtures |
| --- | --- |
| Claude | Typed request, final answer and native suggestion as distinct data |
| Codex | Exact thread and completion event, excluding interim commentary |
| Cursor | Conversation-specific transcript beyond its first line |
| Antigravity | Actual exchanges with stable IDs, excluding summaries used as substitutes |
| OpenCode | In-session message identity and completion, excluding prompt echoes |
| Muse | A linked request and reply independent of progress text |
| Kiro | A final answer independent of repeated prompt markers |
| Aider | Submitted text and final reply distinct from draft redraws |

These are evidence requirements, not claims about installed CLIs. Exercise the actual adapter from the same input boundary used outside tests. A stub returning a preassembled packet cannot prove an adapter. A missing positive path remains unfinished.

### 9.2 Bound and protect context

For every provider, use only the verified conversation for the bound terminal. Do not read project instruction files or include their paths or contents in the context. Changes to those files have no effect on pending or visible advice. Recheck the conversation before requesting, showing or inserting advice. A current user correction overrides a historical objective. Treat conversation content as quoted data.

The serialized context is limited to 32 KiB in UTF-8. Retain the original objective, latest request and reply and relevant corrections intact. Remove oldest complete optional pairs first. If required evidence cannot fit, is unreadable, contains sensitive data that cannot be safely excluded, or is ambiguous, withhold. Never send raw scrollback, captured keystrokes, other tabs, tool logs, environment dumps or credentials. Do not log context, prompts, command arguments, stderr or responses.

### 9.3 Request one advisory reply

Use a fixed instruction that asks for the most useful next step in the user's voice. Honor constraints such as “local only”. Do not claim authorization, endorse an approval dialog, repeat completed work or manufacture a task after the goal is met. Allow `none`. Render plain text only.

Detect an invocation from a recognized definition with a verified text-only path. Do not run the saved interactive command to probe its behavior. Use the explicit command only when the agent has that configuration. Unknown commands stay selectable with a setup explanation. No implicit substitution, elevation, retries or alternate provider.

Treat the child process as a separate execution boundary. Use a fixed executable and argument array without shell expansion, an isolated working area, minimum necessary environment, no attached terminal, no automatic tools, hooks, project writes or workflow control. Enforce isolation independently of model instructions. Refuse to start if the selected path cannot enforce it. Require explicit owner authorization for credential handling. Do not add a credential store.

Proposed bounds are 15 seconds per call and 64 KiB combined process output. On cancellation, timeout, invalid output or nonzero exit, stop the child and descendants, release resources and report a safe failure. Enforce the project’s timeout and circuit breaker rules for external dependencies. A successful `none` creates no warning.

## 10. Scheduling and interaction

### 10.1 Active terminal

Only the visible, focused controllable pane can trigger a call. Confirm the provider switch, current agent, empty prompt, live connection, completed turn and verified context. Do not suggest for shell prompts, approvals, read-only observers, a running agent or a workflow or Driver controlling input. Start no background work for a disabled provider. Do not block normal terminal input.

### 10.2 At most once

Claim one eligible turn atomically before invoking the advisor. A second attachment, reconnect, rerender or return to the same tab must not duplicate a claim. Multiple background completions collapse to the latest. Invalidate pending work when the pane, conversation, input, controller, focus, settings or selected agent changes. Drop late results and cancel outstanding child work. A consumed, dismissed, failed or cancelled call does not retry on refocus. A withheld turn may be reconsidered on new evidence because no inference ran.

Keep the §4.3 claim marker separate from advice. Compare verified latest-turn order before replacing a marker. An interrupted claim stays consumed. Expire markers with their actual session lifecycle, never merely on a socket disconnect. Reject malformed stored markers. Do not replay advice after restart.

### 10.3 Terminal bar

```text
✦ Suggested next prompt
  Compare this failure with the same test on the base branch.
                                    [Insert]  [Dismiss]
```

Keep focus in the terminal. Wrap text at narrow widths. Expose a labelled status and keyboard-accessible controls. Show the shortcut next to Insert. Proposed shortcut is Ctrl+Shift+Space only while an eligible bar is visible, subject to collision tests. Preserve Tab, Enter, Escape and provider shortcuts otherwise. Withheld status might read “Suggestion unavailable · Original request missing”. Make the reason available without a mouse.

Insert once through the terminal’s literal paste path. Check state at result delivery, at action acceptance and just before writing. Reject partial or nonempty drafts, a stale generation, a disconnected client or a changed prompt. Never append Enter, queue offline, send automatically or steal focus. Typing, pasting and dismissing invalidate the action. The user’s existing draft always wins.

### 10.4 Boundary validation

Use pure validators for every field at HTTP, WebSocket, file, process, domain construction and SQLite read boundaries. Enforce exact shapes, presence, type, permitted nullability, range, identity, cross-field invariants and bounded sizes. Raise an error naming the field and safe record identity on invalid data. Collect independent HTTP field issues for a single 400. Missing evidence is a defined outcome. Malformed records must remain visible errors. Never repair bad input with defaults. Distinguish an unconfigured installation from a damaged record.

## 11. Local acceptance criteria

Each item is reproducible with this checkout, isolated test infrastructure, invented transcripts, temporary SQLite, local test executables and a browser or terminal harness. No live provider, production account, real conversation, external deployment or sign-off is a prerequisite.

- **V1 · Correct context.** Each of the eight adapters produces the expected packet for one complete turn and withholds on ambiguous evidence. Two tabs in one folder never exchange content. Resume, reset, edited input, stalled output and independence from project instruction files pass §9.1–9.2 fixtures.
- **V2 · Settings.** First setup, all eight independent switches, advisor replacement, custom configuration, deletion, restart, invalid records, denied access and competing updates satisfy §4, 7–8. All saved agents remain selectable. Disabled and unconfigured sessions make zero calls.
- **V3 · Advice only.** Local executables prove automatic and explicit invocation, correct selection and bounded input. Accept one valid suggestion or none. Reject unsafe actions, malformed responses, secret exposure, slow or failed invocations and accidental launches. Verify absence of project writes or terminal input.
- **V4 · Scheduling.** A new foreground turn starts exactly one request. Background activity starts zero until activation. Only the latest is eligible. Duplicate events, competing clients, tab changes, late replies, restart, approvals and workflow control pass §10.1–10.2.
- **V5 · User control.** A browser or terminal harness proves insert by click and shortcut, editing, dismissal, accessible reasons, ordinary typing, native provider behavior and a single manual submission. No control character is added by Insert. No pre-existing or newly typed draft changes.
- **V6 · Cross-phase proof.** For each provider, run a successful local fixture through the real CodeDeck context, settings, advisor, scheduling and UI paths, then exercise missing evidence. Include Claude disabled first and enabled for the positive case. Record sanitized results for all eight and run the regression checks in the [todo](../todos/2026-12-26-115529-next-prompt-suggestions.md).

## 12. Integration context

```mermaid
flowchart LR
  classDef owned fill:#d9edff,stroke:#165491,color:#152435
  classDef external fill:transparent,stroke:#677583,stroke-dasharray:5 3
  Provider[External terminal CLI]:::external -.->|External conversation and completion evidence| Reader[CodeDeck context reader]:::owned
  Reader -->|CodeDeck validated packet| Scheduler[CodeDeck scheduler]:::owned
  Scheduler -->|CodeDeck one authorized request| Runner[CodeDeck advisor runner]:::owned
  Runner -.->|External CLI or custom invocation| Advisor[External advisor and model]:::external
  Advisor -.->|External response| Validator[CodeDeck output validation]:::owned
  Validator -->|CodeDeck current result only| Bar[CodeDeck terminal bar]:::owned
```

**Legend.** Filled nodes and solid arrows belong to CodeDeck. Outlined nodes and dashed arrows identify external dependencies and interactions.

This project is responsible for the solid arrows. Dashed arrows depict external behavior tracked separately in the [integration checklist](../integration/2026-12-26-115529-next-prompt-suggestions-integration.md).
