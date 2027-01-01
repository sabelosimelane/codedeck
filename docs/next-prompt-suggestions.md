# Next prompt suggestions

CodeDeck can offer a follow-up after an agent finishes a turn in the local terminal you control and are working in. It asks once per eligible turn. When you return to a background terminal, only its latest completed turn is eligible. Switching tabs or reconnecting does not earn another request for the same turn. When something else, such as a finished background task, sets Claude Code to work again, its new final reply counts as another turn. The prompt needs to be empty, and the terminal needs to be free of workflow or terminal-driver control.

## Choose an advisor

Open **Settings → Agents → Next prompt suggestions**. The initial selection is **No advisor (suggestions off)**. The switches below apply to the agents running in your terminals. One saved advisor serves every enabled terminal.

| Terminal provider | First-use switch |
| --- | --- |
| `claude` | Off |
| `codex` | On |
| `cursor` | On |
| `agy` | On |
| `opencode` | On |
| `muse` | On |
| `kiro` | On |
| `aider` | On |

1. Select a saved agent under **Suggestion advisor**. Review the destination and model displayed below the selection.
2. For a recognized Claude Code or Codex launch command, leave **Background command mode** on automatic. CodeDeck uses the selected agent's model or that CLI's default. For other saved commands, configure an explicit background command.
3. Set the terminal switches and click **Save suggestion settings**. To stop all suggestions and keep your switch choices, select **No advisor (suggestions off)** and save.

### Use an explicit background command

Under **Background command**, choose the explicit mode. Enter an absolute path to a local executable and add arguments individually. Each argument is passed literally, including spaces. Use up to 32 arguments of up to 512 characters each. Shell expansion and redirection are unavailable. Keep API keys, passwords and tokens out of the command and arguments.

Click **Save background command**, then save the suggestion settings. Saving the command does not run it. Review and save it again if the saved agent's launch configuration changes.

Explicit commands run under macOS sandboxing in a temporary working directory. They can write there, and network access is possible. Choose an executable and destination you trust. On a host where CodeDeck cannot enforce the sandbox, explicit inference fails.

Read one JSON object from stdin. It contains an `instruction` string and a `context` object. Write exactly one JSON object to stdout, with either of these shapes.

```json
{"kind":"suggestion","text":"Repeat the isolated test locally."}
```

```json
{"kind":"none"}
```

Suggestion text is one trimmed line of plain text, up to 500 Unicode scalar values, with no control characters. Keep code fences and diagnostic output out of stdout.

## What the advisor receives

The advisor receives conversation text only. CodeDeck includes the original request, up to 6 earlier exchanges, the latest submitted request and its final reply. It prioritizes user corrections and limits. CodeDeck does not read or attach project instruction files for suggestions. Instructions you type in the conversation remain part of that conversation. The packet is limited to 32768 bytes of context in UTF-8. CodeDeck withholds advice if required information cannot fit.

The packet excludes terminal captures, unsubmitted drafts, raw transcript files, other conversations, tool output and reasoning, and internal identifiers such as session IDs and absolute worktree paths. CodeDeck withholds context that triggers its secret checks. Conversation text and advisor output are excluded from suggestion diagnostics.

Custom advisors receive four fields under `context` — `objective`, `exchanges`, `currentRequest` and `latestReply`. If your command expects `context.instructions`, update it to use the conversation alone. The fixed top-level `instruction` still describes how to suggest a follow-up.

## Use the suggestion

Click **Insert**, or press **Ctrl+Shift+Space** while a suggestion is visible and the terminal has focus. Insert pastes once and never sends. Edit the text in the terminal if you like, then press **Enter** yourself to submit.

Switching windows, tabs or split panes keeps a suggestion, a “No suggestion” line or an unavailable message with its original terminal. You can click back into the terminal without clearing the bar. Choose **Dismiss** or start typing or pasting in that terminal to clear it. Each split pane can keep its own message.

CodeDeck pauses checks when you switch away and cancels requests still in progress. It rechecks the original turn before inserting. A new turn, a disconnect or another client taking control can invalidate the old message.

## When there is no suggestion

**No suggestion · Nothing to add. If the agent asked you something, that answer is yours.** means the advisor was asked about this turn and declined. It is told to decline when the goal is met, when you asked to stop, or when no useful step remains within what you asked for. It also declines when all that is left is your approval, for example to delete something or to deploy, because that answer is yours to give. When the agent found a cause and offers to fix it, the advisor is told to suggest that fix, also when you only asked why. It is asked once per turn, so the line stays until you dismiss it, type, the agent finishes another turn, or the backend restarts.

A bar that stays hidden after a finished turn means the request was stopped before it could be shown, for example because you typed or looked away while it said “Preparing a suggestion…”, or the backend restarted. The backend log (`./server.sh logs`) has one `suggestion.outcome` line per request with the terminal and what became of it: `shown`, `declined`, `failed`, `inactive`, `cancelled` or `discarded`, the last two with the cause (`left`, `input`, `changed`, `shutdown` or `advisor`). It never contains the suggestion or the conversation.

## When a suggestion is unavailable

| Message in the bar | Meaning and what you can do |
| --- | --- |
| Conversation of this terminal not identified | CodeDeck cannot tie the pane to one local conversation. Use a supported local CLI with an identifiable session. |
| Original request missing | The start of the conversation could not be established. Start a fresh conversation if you need suggestions. |
| Conversation history incomplete | A required part of the history is missing or ambiguous. Try a fresh conversation if the transcript stays incomplete. |
| Latest reply missing | The turn ended without a usable final reply. Continue manually and check again after the next completed turn. |
| Conversation may contain a secret | The context triggered a secret check. Use a fresh conversation with sensitive material removed. |
| Conversation too long to send | The required context exceeds the size or exchange budget. Start a focused conversation. |
| The advisor needs setup in Settings → Agents | Review the saved advisor and its background command before enabling it. |
| The advisor is not available | The saved advisor or its executable is missing or unavailable. Check the configuration or select another advisor. |
| Stored data could not be used | A saved record or transcript was invalid. Check the settings and try a fresh conversation if the issue persists. |
| The advisor took too long | The request exceeded its time limit. Check whether the advisor is responsive before the next turn. |
| The advisor failed | The process failed or could not run with its required isolation. Check the executable, arguments and host support. |
| The advisor gave an unusable answer | The response did not meet the output contract. Check stdout and the JSON format for a custom command. |

## Current limits

- Remote terminals have no conversation readers. An agent that tmux reports as `node` may be inactive without a message.
- With the shared Codex app server (tested on 0.180), CodeDeck matches the terminal's own rendering log against a single local thread, its final reply and the text above the prompt. It withholds suggestions when the log or thread index is unavailable, the visible reply cannot be matched, or the match is ambiguous. If two threads in the same folder update within a second of the reply, both must have readable completed answers and exactly one must match. Three or more candidates are withheld. Codex starts a new rendering log when one is full, also in the middle of a reply; CodeDeck then reads the beginning of that reply from the terminal's log before it, and withholds when that log is gone. Output of your own commands, such as `/compact` or `/subagents`, below a reply that was already asked about is not a new answer: the bar then stays as it was and shows no message. After a backend restart CodeDeck no longer knows which reply it asked about, and shows “Conversation of this terminal not identified” until the agent answers again.
- Cursor, OpenCode and Kiro require command-line evidence that identifies the conversation.
- Antigravity (`agy`, tested on 1.6.7) needs no id on its command line: CodeDeck reads the conversation from the files its process holds open. After `/clear` or a switch the process holds several, and its own log says which one is on screen. When the log does not say, or the same conversation is open in two terminals, the suggestion is withheld.
- Kiro's format is based on available log readers and has fixture coverage. Live Kiro behavior, including `/rewind` and cancellation records, still needs verification.
- Extra retention for earlier scope limits uses English cue words. An instruction in another language can age out like any older exchange. Restate important limits in your current request.
