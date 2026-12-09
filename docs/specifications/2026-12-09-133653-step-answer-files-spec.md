# Step Answer Files — Feature Specification

**Version:** 1.0
**Date:** 2026-12-09
**Status:** Draft

## 1. Overview

A workflow step ends a pass by giving one of three answers: CONTINUE, COMPLETE or NEEDS_INPUT
(with questions). Today the agent prints that answer in its terminal as
`[[CDW:<identifier>:<STATUS>]]`, and CodeDeck finds it by reading the terminal output and screen.

That channel is also where the agent thinks. An agent that shows its reasoning writes the exact
answer text while planning ("then I will signal `[[CDW:…:NEEDS_INPUT]]`"), long before it means
it. Every guard added against this — the identifier's shape, a fresh note before COMPLETE or
CONTINUE, holding NEEDS_INPUT until the agent reads as idle — narrows the problem without
removing it, and the last one depends on reading "working" and "idle" from the screen, which is
itself unreliable. The questions shown to the owner are scraped from the same screen, so a
mention can become a nonsense question in the run's brief.

This feature moves the answer off the screen. At the end of each pass the agent **writes an
answer file** in the run's notes folder, named after the pass's identifier. Writing a file is a
deliberate act an agent does not perform while merely thinking. CodeDeck accepts the pass's
answer from that file alone. The terminal is still watched, but only for liveness: whether the
agent is working, idle, showing a dialog, has exited, or never took its prompt.

Mis-reading the screen then costs time (CodeDeck waits, or asks the agent for its answer file),
never a wrong state change.

### 1.1 In scope
- The answer file: name, format, validation (§4, §8.1).
- Accepting a pass's answer from the file, including the checks that already gate COMPLETE and
  CONTINUE (§8.2, §8.3).
- NEEDS_INPUT questions read from the file, for the owner and for "let agents decide" (§8.4).
- What the agent is told (§8.6), and removing the screen signal protocol (§8.7).
- Backend restart, runs in flight at the cutover, and runs without a notes folder (§8.8).
- Runs on remote hosts (§8.9).

### 1.2 Out of scope
- REPAIR, VERDICT and SUITE lines stay in the step's note, where they are read today.
- How "working", "idle", dialogs, lost prompts, exits and usage limits are read from the screen.
- The built-in step prompts in `shared/workflow-templates.mjs`: they name the statuses
  (CONTINUE, COMPLETE, NEEDS_INPUT), which do not change, and say nothing about how an answer is
  given. They are not edited by this feature.

## 2. Domain hierarchy

```mermaid
graph TD
  Run[Pipeline run] --> Notes[Run notes folder .codedeck/runs/&lt;run-id-prefix&gt;]
  Run --> Step[Step]
  Step --> Pass[Pass]
  Pass --> Id[Identifier, one or more per pass]
  Notes --> Answers[answers/]
  Answers --> File["&lt;identifier&gt;.md — the answer for that identifier"]
  Notes --> Note["NN-step.md — the step's note (unchanged)"]
```

A pass gets an identifier when its prompt is sent and a new one each time the owner (or the
agents-decide rule) answers its NEEDS_INPUT (`answerText` in `server/terminal-workflow.js`).
Each identifier has at most one answer file.

## 3. Feature toggle

None. This is a cutover: the screen signal protocol is removed in the same release (§8.7), with
no switch and no fallback.

## 4. Entity: Answer file

Path: `<notesDir>/answers/<identifier>.md`, inside the worktree the run's current step works in.
Git ignores it with the rest of the run notes folder.

| Line | Content | Constraints |
|---|---|---|
| 1 | `CODEDECK ANSWER <identifier>` | Exactly this prefix; `<identifier>` equals the file name without `.md` |
| 2 | `STATUS <status>` | `<status>` is one of §5.1 |
| 3… | `QUESTIONS` followed by the questions | Only when the status is `NEEDS_INPUT`, and then required; format of §8.4 |
| last | `END` | Required; nothing after it but an optional final newline |

Whole-file constraints:
- UTF-8, at most 8 KiB, line endings `\n` or `\r\n`.
- No control characters other than tab, `\n` and `\r`.
- Blank lines are allowed only inside the questions.
- Leading and trailing spaces on a line are ignored. Nothing else is ignored: an unknown line is
  invalid.

Example of a COMPLETE:
```
CODEDECK ANSWER 1a2b3c4d-2
STATUS COMPLETE
END
```

Example of a NEEDS_INPUT:
```
CODEDECK ANSWER 1a2b3c4d-3
STATUS NEEDS_INPUT
QUESTIONS
1. Should the export include archived items?
a) Yes, all of them
b) No, active items only
Recommended: (b) The spec lists active items only.
2. Which port may the test server use?
Recommended: 4100, nothing on this machine uses it.
END
```

### 4.1 Parsed answer (in memory, never stored)

| Field | Type | Constraints |
|---|---|---|
| `identifier` | string | Matches the identifier shape `^[0-9a-f]{8}-[0-9a-z]+$`, and the file name |
| `status` | enum §5.1 | Required |
| `questions` | string \| null | Required non-empty for `NEEDS_INPUT`, at most 4000 characters (`MAX_QUESTIONS_LENGTH`); null otherwise |

Every field has its own guard. A violation names the file path and the field, never the file's
content beyond the offending line number.

## 5. Enums

### 5.1 Answer status

| Value | Meaning |
|---|---|
| `CONTINUE` | This pass is finished and the requested work has more to do |
| `COMPLETE` | The requested work is finished |
| `NEEDS_INPUT` | The agent cannot go on without an answer; its questions are in the file |

### 5.2 Answer read result

What one read of `answers/<identifier>.md` gives the engine.

| Value | Meaning | Engine does |
|---|---|---|
| `absent` | No file | Keep waiting |
| `incomplete` | File without its `END` line | Keep waiting (it may be mid-write) |
| `valid` | Parsed answer (§4.1) | Accept it (§8.2) |
| `invalid` | Ends with `END` but breaks a rule of §4 | Correction (§8.5) |
| `unreadable` | The read itself failed (permissions, a remote host that did not answer) | §8.9 |

```mermaid
stateDiagram-v2
  [*] --> absent
  absent --> incomplete: agent starts writing
  absent --> valid: agent writes it whole
  incomplete --> valid: END written
  incomplete --> invalid: END written, rule broken
  invalid --> valid: agent rewrites after one correction
```

## 6. API endpoints

No new endpoint. `POST /api/pipelines/prompt-previews` returns the new standing instruction
(§8.6) with the placeholder identifier it already uses. Its request and response shapes do not
change.

## 7. Audit records

`pipeline_run_audit` kinds (allow-list in `server/pipelines/run-audit.js`):

| Kind | Detail | Change |
|---|---|---|
| `signal_accepted` | The status | Kept, written when a valid answer is accepted. `server/evals/eval-pipeline.js` reads it |
| `answer_invalid` | `answers/<id>.md line <n>: <rule>` | New |
| `answer_misnamed` | `answers/<file name>` | New: an answer file under an identifier never issued (§8.5) |
| `answer_unreadable` | Reason | New: §8.9 |
| `disposition_requested` | Text changes to name the answer file | Kept |
| `signal_held` | — | Removed from the allow-list; old rows stay readable |

## 8. Behavioral rules

### 8.1 Reading the file

- Pure parser `parseAnswerFile(text, fileName)` in a new module `server/pipelines/answer-file.js`
  returns `{ result: 'incomplete' | 'valid' | 'invalid', answer?, problem? }`. No file system
  access, so it can be tested exhaustively.
- `END` is checked first: a file without it is `incomplete`, whatever else it holds.
- A read is a whole-file read of at most 8 KiB + 1 byte. A larger file is `invalid`
  ("larger than 8 KiB").

### 8.2 Accepting an answer

```mermaid
sequenceDiagram
  participant E as Run engine (poll, every 2 s)
  participant F as answers/<id>.md
  participant W as Terminal workflow
  E->>F: read for the current identifier
  F-->>E: valid STATUS
  alt COMPLETE or CONTINUE
    E->>E: existing checks (fresh note, closing evidence)
    E->>W: accept(status) when they pass
  else NEEDS_INPUT
    E->>W: accept(NEEDS_INPUT, questions)
  end
```

- The engine reads `answers/<current identifier>.md` on the poll it already runs while a pass
  is waiting (`DEFAULT_DIALOG_POLL_MS`, 2 s), and once more when the screen first reads idle.
- A `valid` answer is accepted on the file alone. **No check of the screen's working or idle
  state gates it.**
- COMPLETE and CONTINUE then go through the checks that gate them today, unchanged:
  `confirmStepSignal` (the step's note written for this pass) and, for a closing Test,
  `inspectClosingEvidence`. While a check declines, the pass goes on and the file is read again;
  the decline is audited once per pass as `signal_premature`, as today.
- Only the file for the current identifier counts. Files for earlier identifiers of the same
  pass (answered NEEDS_INPUT) or of earlier passes are never read again. Stale answers therefore
  need no cleanup.
- ASSUMPTION: an agent writes its answer file as its last action of the pass, because the
  instruction says so (§8.6). An agent that writes it and then keeps working is accepted when
  the file appears. This residual risk is accepted rather than re-adding a screen gate, which
  is exactly the dependence this feature removes.

### 8.3 What the terminal is still read for

Unchanged and still read from the screen: working and idle (for the `work_observed` audit and
for idle handling), CLI dialogs (pause as `needs_input` with no request), lost-prompt detection
and resend, the launch-command check, agent exit, and usage limits.

Changed: when the agent reads idle with no `valid` answer for the current identifier, CodeDeck
asks it once for the answer file (§8.5 text), then fails the pass after the handoff idle time
(`handoffIdleMs`), as it does today for a missing signal.

### 8.4 NEEDS_INPUT questions

- The questions are the lines between `QUESTIONS` and `END`, in the format the instruction
  already asks for: a numbered list, each item followed by `Recommended:`, with optional
  lettered choices `a)` to `f)`.
- They are joined and limited exactly as `extractQuestions` does today (continuation lines, the
  4000-character limit with `truncated`). That function takes text from the file instead of
  screen lines. Its screen-marker search is removed.
- "Let agents decide" (`decideForOwner`) and the owner's answer form receive the questions from
  the file. The brief (`brief.md`) records them from the file, so it can no longer record text the
  agent was only thinking.
- The owner's answer is typed into the terminal with a new identifier, as today. The agent
  answers it with `answers/<new identifier>.md`.

### 8.5 Wrong answers: one correction, then fail

| Case | Correction sent to the agent (once per identifier) | If it happens again |
|---|---|---|
| `invalid` file for the current identifier | "Your answer file `<path>` is not valid: line `<n>`, `<rule>`. Do not redo any work; write the file again." | The run fails naming the file, line and rule |
| A file in `answers/` whose name has the identifier shape but was never issued in this run (a mistyped identifier) | "Your answer file must be named `<current identifier>.md`; do not redo any work; write it again under that name." | The run fails naming the file |
| Idle with no answer file | "Write your answer file `<path>` now, as the instruction says; do not redo any work." | The pass fails after `handoffIdleMs` |

- A file in `answers/` whose name does not have the identifier shape is ignored.
- Corrections are typed like the current `buildBadIdentifierPrompt` and are audited
  (`answer_invalid`, `answer_misnamed`, `disposition_requested`).

### 8.6 What the agent is told

`buildPrompt` keeps its opening sentence, `WORKFLOW_INSTRUCTION` ("CodeDeck workflow instruction:
perform one pass of the command above."), which marks a conversation as a workflow step. The
rest of the standing instruction is replaced:

- As the last action of the pass, after all work and tools have finished and after the step's
  note is written, write the answer file `<notesDir>/answers/<identifier>.md` in the format of
  §4. The instruction includes one template with the real identifier filled in.
- When each status applies (the current wording of CONTINUE, COMPLETE and NEEDS_INPUT).
- Questions go in the file and only there; nothing needs to be printed in the terminal.
- The instruction contains no `[[CDW:` text and no assembled signal.

The prompt preview (`POST /api/pipelines/prompt-previews`, builder's "What the agent is sent")
shows this with the placeholder identifier.

ASSUMPTION: the agent writes the answer file with its own file-writing tool. Every agent CLI
CodeDeck runs (Claude Code, Codex, Cursor, Antigravity, Muse, OpenCode, Kiro) can write files in
its working directory. A read-only step is already allowed to write inside the run notes folder
(`step-guidance.js`), and `answers/` is inside it.

### 8.7 Removed

Deleted, with their tests:
- `findPassSignal`, the signal search in `output()`, `replayScreen`, `holdsNeedsInput` and the
  `signal_held` audit, `IDENTIFIER_SHAPE` filtering of quoted text, and `leftoverIdentifiers`
  (`server/terminal-workflow.js`).
- The screen signal parsing in `observeTurn`'s idle branch (the near-identifier match and the
  Muse footer rule), replaced by §8.3.
- The screen-marker search in `extractQuestions` (`server/pipelines/input-request.js`).
- The engine's `replayScreen` call and the screen-signal branch of the dialog poll
  (`server/pipelines/run-engine.js`).

The terminal workflow keeps its pass state machine (`running`, `resetting`, `needs_input`,
`complete`, `stopped`, `error`), its resets, repeat passes and timers. It gains one entry point,
`accept(identifier, status)`, which the engine calls with a valid answer. `accept` validates its
arguments (the identifier is the current one; the status is in §5.1) and throws otherwise.

### 8.8 Restart, cutover and old runs

- `exportState` gains `answerProtocol: 'file'`. On reattach after a backend restart, the engine
  reads the current identifier's answer file at once, so an answer written while the backend
  was down is accepted.
- A saved state without `answerProtocol: 'file'` belongs to a pass whose prompt used the screen
  protocol. Its run is marked `interrupted` with the message "This step was started before step
  answers moved to files; Resume sends the step again." Resume re-sends the step's prompt under a
  new identifier, as Resume does today.
- A run whose definition has no notes folder (`notesDir: null`, runs created before notes
  existed) cannot be resumed. Resume returns 409 with the problem detail "This run has no notes
  folder, so its steps cannot write answer files; start a new run." No new run is created without
  a notes folder (`server/routes/pipelines.js` always sets one).
- The Setup step has no note but has an answer file: `answers/` does not depend on the step kind.

### 8.9 Remote hosts and unreadable files

- On a remote host the answer file is read with the same host-aware reader as the step note
  (`readNote`'s remote path), at the same 2 s poll.
- An `unreadable` read is audited once as `answer_unreadable` with its reason, and the poll keeps
  trying. After `handoffIdleMs` of consecutive unreadable reads, the pass fails with "CodeDeck
  could not read `<path>`: `<reason>`". A read that succeeds resets the count.

## 9. Acceptance criteria

1. A pass whose terminal output contains `[[CDW:<current identifier>:NEEDS_INPUT]]`, or any
   other signal text, while no answer file exists, stays `running`. Scripted terminal test.
2. A valid `answers/<id>.md` with `STATUS NEEDS_INPUT` pauses the run with exactly the questions
   from the file, whether the screen reads working or idle at that moment.
3. A valid COMPLETE or CONTINUE file still waits for the step's note and, for a closing Test,
   the closing evidence. The existing decline messages and the `signal_premature` audit are
   unchanged.
4. A file without `END` is never accepted, and becomes acceptable once `END` is written.
5. Every rule of §4 has a parser test that rejects a file breaking it, naming the line and
   rule, and a test that the file is accepted once corrected.
6. An invalid file gets one correction; a second invalid file fails the run naming the file,
   line and rule. A misnamed file gets one correction; a second fails the run.
7. Idle with no answer file sends one request naming the path, then fails after
   `handoffIdleMs`.
8. After an owner answer, the old identifier's file is ignored and only `answers/<new id>.md`
   ends the pass.
9. A backend restart while an answer file exists accepts it on reattach. A saved state from the
   screen protocol marks the run `interrupted` with the message of §8.8, and Resume re-sends the
   step.
10. Resume of a run without a notes folder returns 409 with the problem detail of §8.8 and
    changes nothing.
11. The standing instruction and the prompt preview contain no `[[CDW:` text, and name
    `<notesDir>/answers/<identifier>.md`.
12. Eval runs still score from the `signal_accepted` audit, and the role-eval tests pass
    unchanged.
13. A run through the live test harness (`pipeline-run-live.test.js`, with a scripted agent that
    writes answer files) completes a Develop → Test loop, a NEEDS_INPUT round trip and a closing
    Test.

## 10. Assumptions

- ASSUMPTION: a dedicated file rather than a line in the step's note. The note is drafted and
  edited during the pass, so a status line in it can appear before the work is done. It persists
  across passes, so it needs freshness checks. Setup has none. And the owner reads it under
  Changes, where protocol lines do not belong.
- ASSUMPTION: no idle gate on acceptance (§8.2), for the reason given there.
- ASSUMPTION: no screen fallback for agents that fail to write the file. The owner's standing
  rule forbids fallbacks not asked for, and a fallback would bring back the bug class.
- ASSUMPTION: the statuses keep their names, so built-in step prompts and saved workflows need
  no change.
- ASSUMPTION: the 2 s poll is fast enough. An answer is accepted up to 2 s after it is written,
  well inside the time a step takes.
