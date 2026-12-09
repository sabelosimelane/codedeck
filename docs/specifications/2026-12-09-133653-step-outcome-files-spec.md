# Step Outcome Files — Feature Specification

**Version:** 1.1
**Date:** 2026-12-09
**Status:** Draft

## 1. Overview

A workflow step ends each pass with one of three outcomes: CONTINUE, COMPLETE or NEEDS_INPUT
(with questions). Today the agent prints the outcome in its terminal as
`[[CDW:<identifier>:<STATUS>]]`, and CodeDeck finds it by reading the terminal output and screen.

The terminal is also where the agent thinks. An agent that shows its reasoning writes the exact
outcome text while planning ("then I will signal `[[CDW:…:NEEDS_INPUT]]`"), long before it means
it. Several guards have been added against this:
- the identifier's shape;
- a fresh note before COMPLETE or CONTINUE;
- for a time, holding NEEDS_INPUT until the agent read as idle.

Each one narrowed the problem without removing it. The hold was withdrawn because "working" and
"idle" are read from the same screen. An idle agent with a live background shell reads as
working, so it held real requests forever. The questions shown to the owner are scraped from the
same screen, so a mention could become a nonsense question in the run's brief.

This feature takes the outcome off the screen. As the last act of each pass, the agent **writes
an outcome file** in the run's notes folder, named after the pass's identifier. Writing a file is
a deliberate act an agent does not perform while merely thinking. CodeDeck takes the pass's
outcome from that file alone.

The terminal is still watched for liveness:
- whether the agent is working or idle;
- a dialog on screen;
- an exit;
- a prompt the agent never took.

A misreading of the screen can no longer *accept* an outcome. It can still send an agent a
reminder to write its file (§8.5), worded so that an agent that is still working carries on.
It can also start the handoff deadline early, and that deadline restarts whenever the agent shows
output or reads as working.

"Answer" is not used for this file: in CodeDeck it means the owner's answer to an agent's
questions (`answer-store.js`, "Your answers").

### 1.1 In scope
- The outcome file: name, format, validation (§4, §8.1).
- Accepting a pass's outcome from the file, keeping the checks that already gate COMPLETE and
  CONTINUE (§8.2).
- NEEDS_INPUT questions from the file, for the owner and for "let agents decide" (§8.4).
- What the agent is told (§8.6), and removing the screen signal protocol (§8.7).
- Backend restart, passes in flight at the cutover, runs without a notes folder (§8.8).
- Runs on remote hosts (§8.9).

### 1.2 Out of scope
- REPAIR, VERDICT and SUITE lines stay in the step's note, where they are read today.
- How working, idle, dialogs, lost prompts, exits and usage limits are read from the screen.
- The built-in step prompts in `shared/workflow-templates.mjs`. They name the statuses ("use
  NEEDS_INPUT", "report CONTINUE") and never say how an outcome is given; no line of that file
  contains "signal". They are not edited, so the built-in version migration is not triggered.

## 2. Domain hierarchy

```mermaid
graph TD
  Run[Pipeline run] --> Notes["Run notes folder .codedeck/runs/&lt;run-id-prefix&gt;"]
  Run --> Step[Step]
  Step --> Pass[Pass]
  Pass --> Id["Identifier: one when the prompt is sent, one more per answered NEEDS_INPUT"]
  Notes --> Outcomes["outcomes/"]
  Outcomes --> File["&lt;identifier&gt;.txt — the outcome given under that identifier"]
  Notes --> Note["NN-step.md — the step's note (unchanged)"]
```

## 3. Feature toggle

None. This is a cutover: the screen signal protocol is removed in the same release (§8.7), with
no switch and no fallback.

## 4. Entity: Outcome file

Path: `<notesDir>/outcomes/<identifier>.txt`, in the worktree the run's current step works in.
Git ignores it with the rest of the run notes folder.

The extension is `.txt` so that agents do not dress it as Markdown.

| Line | Content | Constraints |
|---|---|---|
| 1 | `CODEDECK OUTCOME <identifier>` | Exactly this prefix; `<identifier>` equals the file name without `.txt` |
| 2 | `STATUS <status>` | `<status>` is one of §5.1 |
| 3… | `QUESTIONS`, then the questions | Present for `NEEDS_INPUT` and only then; format of §8.4 |
| last | `END` | Required; nothing after it but an optional final newline |

Whole-file rules:
- UTF-8, at most 8 KiB, line endings `\n` or `\r\n`.
- No control characters other than tab, `\n` and `\r`.
- Leading and trailing spaces on a line are ignored.
- Blank lines are allowed only inside the questions.
- Any other line, including a code fence or a heading, makes the file invalid.

```
CODEDECK OUTCOME 1a2b3c4d-3
STATUS NEEDS_INPUT
QUESTIONS
1. Should the export include archived items?
a) Yes, all of them
b) No, active items only
Recommended: (b) The spec lists active items only.
END
```

### 4.1 Parsed outcome (in memory, never stored)

| Field | Type | Constraints |
|---|---|---|
| `identifier` | string | Shape `^[0-9a-f]{8}-[0-9a-z]+$`; equals the file name |
| `status` | enum §5.1 | Required |
| `questions` | string \| null | Non-empty and at most 4000 characters (`MAX_QUESTIONS_LENGTH`, with `truncated`) for `NEEDS_INPUT`; null otherwise |
| `digest` | string | SHA-256 of the file's bytes, used by §8.2 |

Every field has its own guard. A violation names the file path, the line number and the rule,
never other content of the file.

## 5. Enums

### 5.1 Outcome status

| Value | Meaning |
|---|---|
| `CONTINUE` | This pass is finished and the requested work has more to do |
| `COMPLETE` | The requested work is finished |
| `NEEDS_INPUT` | The agent cannot go on without an answer; its questions are in the file |

### 5.2 Read result

What one read of `outcomes/<identifier>.txt` gives the engine:

| Value | Meaning | Engine does |
|---|---|---|
| `absent` | No file | Keep waiting |
| `incomplete` | File without its `END` line | Keep waiting (it may be mid-write) |
| `valid` | Parsed outcome (§4.1) | §8.2 |
| `invalid` | Ends with `END` but breaks a rule of §4 | §8.5 |
| `unreadable` | The read itself failed | §8.9 |

## 6. API endpoints

There are no new endpoints.
- `POST /api/pipelines/prompt-previews` returns the new standing instruction (§8.6) with the
  placeholder identifier it already uses. Its shapes are unchanged.
- `POST /api/pipelines/runs/:id/resume` keeps its contract. A run without a notes folder is
  refused through the existing route for an unavailable owner action (§8.8): `409` with the
  RFC 9457 envelope (`timestamp`, `status`, `error`, `message`, `path`, `traceId`).

## 7. Audit records

`pipeline_run_audit` kinds. The allow-list in `server/pipelines/run-audit.js` is also checked on
every row read (`checked()`).

| Kind | Detail | Change |
|---|---|---|
| `signal_accepted` | The status | Kept; written when an outcome is accepted. `server/evals/eval-pipeline.js` reads it |
| `outcome_invalid` | `outcomes/<id>.txt line <n>: <rule>` | New |
| `outcome_misnamed` | `outcomes/<file name>` | New (§8.5) |
| `outcome_unreadable` | Reason | New (§8.9) |
| `disposition_requested` | Text names the outcome file | Kept |
| `signal_held` | — | Not written. It stays in the allow-list so existing rows stay readable |

## 8. Behavioral rules

### 8.1 Parsing

- `parseOutcomeFile(text, fileName)` in a new `server/pipelines/outcome-file.js` is pure and
  returns `{ result: 'incomplete' | 'valid' | 'invalid', outcome?, problem? }`.
- `END` is checked first. A file without it is `incomplete`, whatever else it holds.
- A read takes at most 8 KiB + 1 byte. A larger file is `invalid` ("larger than 8 KiB").

### 8.2 Accepting an outcome

```mermaid
sequenceDiagram
  participant E as Run engine (poll, 2 s)
  participant F as outcomes/<id>.txt
  participant W as Terminal workflow
  E->>F: read for the current identifier
  F-->>E: valid, digest d
  alt (identifier, d) already accepted
    E->>E: ignore
  else COMPLETE or CONTINUE
    E->>E: existing checks (fresh note, closing evidence)
    E->>W: accept(identifier, status) once they pass
  else NEEDS_INPUT
    E->>W: accept(identifier, NEEDS_INPUT)
  end
```

- The engine reads `outcomes/<current identifier>.txt` on the poll it already runs while a pass
  is waiting (`DEFAULT_DIALOG_POLL_MS`, 2 s).
- A `valid` outcome is accepted on the file alone. **No screen reading gates acceptance.**
- COMPLETE and CONTINUE then go through the checks that gate them today, unchanged:
  `confirmStepSignal` (the note written for this pass) and, for a closing Test,
  `inspectClosingEvidence`. While a check declines, the pass goes on, the file is read again on
  the next poll, and `signal_premature` is audited once per pass, as today. A closing note wrong
  in form gets its one correction (`evidence_correction`), as it does under the screen protocol.
  After the correction the agent rewrites `<identifier>.txt` under the same identifier; its new
  digest is judged again. The correction's closing sentence asks for that file instead of the
  screen signal.
- **Each (identifier, digest) is accepted at most once.** This covers an owner who answers by
  typing straight into the terminal: `input()` keeps the identifier, because no new one was
  handed out by `answerText`. The NEEDS_INPUT file then still exists unchanged, and is not
  accepted again. The agent goes on and rewrites the same file with a new status. The new
  content has a new digest and is accepted. The accepted digests live in the workflow's state
  and are exported with it (§8.8).
- Only the file for the current identifier is read. Files of earlier identifiers are never read
  again, so they need no cleanup.
- `accept(identifier, status)` on the terminal workflow:
  - returns `false` and changes nothing for an identifier issued in this run that is no longer
    current (a poll racing an owner's answer);
  - throws for an identifier never issued, or a status outside §5.1.
- ASSUMPTION: the agent writes the file as its last act, as the instruction says (§8.6). A file
  written while the agent goes on working is accepted when it appears. This residual risk is
  accepted rather than re-adding a screen gate, because a screen gate is the dependence this
  feature removes.

### 8.3 What the terminal is still read for

Unchanged, still read from the screen:
- working and idle, for the `work_observed` audit and for §8.5;
- CLI dialogs (a pause as `needs_input` with no request);
- lost prompts and their resend;
- the launch-command check;
- agent exit;
- usage limits.

### 8.4 NEEDS_INPUT questions

- The questions are the lines between `QUESTIONS` and `END`, in the format the instruction
  already uses:
  - a numbered list;
  - each item followed by `Recommended:`;
  - optional lettered choices `a)` to `f)`.
- They are joined and limited as `extractQuestions` does today (continuation lines,
  4000 characters, `truncated`). That function now takes the text from the file; its
  screen-marker search is removed.
- `readInputRequest`, `decideForOwner`, the owner's answer form and `brief.md` take the questions
  from the accepted outcome. The brief can no longer record text the agent was only thinking.
- The owner's answer is typed into the terminal with a new identifier, as today. The agent
  continues with `outcomes/<new identifier>.txt`.

### 8.5 Wrong or missing outcomes

Every correction names the path and repeats the three-line template with the real identifier.

| Case | Correction (once per identifier) | If it happens again |
|---|---|---|
| `invalid` file for the current identifier | "Your outcome file `<path>` is not valid: line `<n>`, `<rule>`. Do not redo any work; write the file again exactly as shown:" + template | The run fails naming the file, line and rule |
| A new file in `outcomes/` whose name has the identifier shape but was never issued (a mistyped identifier) | "Name your outcome file `<path>`; do not redo any work; write it again as shown:" + template | The run fails naming the file |
| The agent reads idle with no valid outcome for the current identifier | "If you are still working, carry on. When this pass is finished, write `<path>` as your last action, as shown:" + template | The pass fails after `handoffIdleMs` |

- **Which files are new.** Before each prompt or answer that hands out an identifier is
  submitted, the engine lists `outcomes/`. Only names not in that listing are judged as
  misnamed. Files left by earlier passes, earlier runs of the same notes folder, or a restart
  are never judged.
- A name without the identifier shape is ignored.
- The idle reminder keeps today's handoff rules: the deadline restarts on any non-blank output
  and on every working reading (`output()` and `observeTurn` in `server/terminal-workflow.js`).
- Corrections are typed like the current `buildBadIdentifierPrompt`. They are audited as
  `outcome_invalid`, `outcome_misnamed` and `disposition_requested`.

### 8.6 What the agent is told

`buildPrompt` keeps its opening sentence, `WORKFLOW_INSTRUCTION`, which marks a conversation as a
workflow step. The rest of the standing instruction is replaced:

- As the last action of the pass, after all work and tools have finished and after the step's
  note is written, write the plain-text file `<notesDir>/outcomes/<identifier>.txt`, exactly in
  this form. The instruction includes the template with the real identifier filled in.
- When each status applies: the current wording for CONTINUE, COMPLETE and NEEDS_INPUT.
- Questions go in the file and only there. Nothing has to be printed in the terminal.
- No `[[CDW:` text and no assembled signal appear anywhere in what CodeDeck types.

Two generated texts say "signal" today and change with it:
- the run-notes line in `server/pipelines/step-guidance.js` ("before your final signal write
  your note") becomes "before you write your outcome file, write your note";
- the "How notes work" section of the notes README (`server/pipelines/run-notes.js`) becomes
  "Before you write your outcome file, write or replace your own note."

The prompt preview shows the new instruction with the placeholder identifier.

ASSUMPTION: every agent CLI CodeDeck runs (Claude Code, Codex, Cursor, Antigravity, Muse,
OpenCode, Kiro) can write a file in its working directory with its own tools. A read-only step is
already allowed to write inside the run notes folder (`step-guidance.js`), and `outcomes/` is
inside it.

### 8.7 Removed

The following are deleted, with their tests:
- In `server/terminal-workflow.js`:
  - `findPassSignal`;
  - the signal search in `output()`;
  - `replayScreen`;
  - the `IDENTIFIER_SHAPE` filtering of quoted text;
  - `leftoverIdentifiers`;
  - the screen-signal parsing in `observeTurn`'s idle branch (the near-identifier match and the
    Muse footer rule).
- In `server/pipelines/input-request.js`: the screen-marker search in `extractQuestions`.
- In `server/pipelines/run-engine.js`:
  - the `replayScreen` call in the poll;
  - the `findPassSignal` use when reattaching (`hasSignalOnScreen`).

The terminal workflow keeps its pass state machine (`running`, `resetting`, `needs_input`,
`complete`, `stopped`, `error`), its resets, repeat passes, timers and identifier issuing. It
gains `accept` (§8.2).

### 8.8 Restart, cutover and old runs

- `exportState` gains `outcomeProtocol: 'file'` and the accepted digests. On reattach after a
  backend restart, the engine reads the current identifier's outcome file at once. An outcome
  written while the backend was down is accepted.
- A saved state without `outcomeProtocol: 'file'` belongs to a pass whose prompt used the screen
  protocol. Its run is marked `interrupted` with the message "This step was started before step
  outcomes moved to files; Resume sends the step again." Resume re-sends the step's prompt under
  a new identifier, as Resume does today.
- A run whose definition has no notes folder (`notesDir: null`; only runs created before notes
  existed) cannot be resumed. `computeActions` reports `resume` unavailable with the reason "This
  run has no notes folder, so its steps cannot write outcome files; start a new run." The route
  refuses it with `409` through the existing path. New runs always get a notes folder
  (`server/routes/pipelines.js` sets one; eval runs set their own in `server/evals/eval-run.js`).
- Setup has no note but has an outcome file: `outcomes/` does not depend on the step kind.

### 8.9 Remote hosts and unreadable files

- On a remote host the file is read with the host's file tools (`resolveHostTools(host).fs`), as
  step notes already are. Each poll is one listing of `outcomes/` plus, when the current file
  exists, one read, over the host's shared SSH connection.
- An `unreadable` read is audited once as `outcome_unreadable` with its reason, and the poll keeps
  trying.
  - After `handoffIdleMs` of consecutive unreadable reads, the pass fails with "CodeDeck could not
    read `<path>`: `<reason>`".
  - A successful read resets the count.

### 8.10 Evals

- Eval runs score from the `signal_accepted` audit (`eval-pipeline.js`), which is kept.
- An outcome file cannot affect an eval check, because the eval repository excludes `/.codedeck/`
  (`.git/info/exclude`, `server/evals/eval-run.js`).
- The scripted agents in `eval-run.test.js` and the `readScreen` fake in `eval-pipeline.test.js`
  print `[[CDW:…]]` today. They change to write outcome files.

## 9. Acceptance criteria

1. With signal text of every status for the current identifier on screen and no outcome file,
   the pass stays `running`.
2. A valid NEEDS_INPUT file pauses the run with exactly the file's questions:
   - while the screen reads working;
   - while it reads idle;
   - while it shows a background shell (the case that made the hold unsafe).
3. A valid COMPLETE or CONTINUE file still waits for the fresh note, and for a closing Test, for
   the closing evidence. Decline messages, `signal_premature` and the one closing-form
   correction are unchanged.
4. A file without `END` is never accepted. It is accepted once `END` is written.
5. Each rule of §4 has a parser test:
   - a file breaking it is rejected, naming the line and the rule;
   - the corrected file is accepted.
   This includes a code fence and a heading.
6. Answers typed in the terminal and through the form:
   - after an answer typed straight into the terminal, the unchanged NEEDS_INPUT file does not
     pause the run again, and a rewritten file is accepted;
   - after an answer through the form, only `outcomes/<new id>.txt` ends the pass.
7. Corrections:
   - invalid file: one correction, then the run fails naming the file, line and rule;
   - new misnamed file: one correction, then the run fails;
   - files present before the prompt are never judged.
8. Idle with no file: one reminder naming the path, and the pass fails after `handoffIdleMs` of
   quiet. Output or a working reading restarts the deadline.
9. `accept` returns `false` for a stale issued identifier, and throws for a never-issued one and
   for an unknown status.
10. A backend restart accepts an outcome written meanwhile. A saved state from the screen
    protocol marks the run `interrupted` with the §8.8 message, and Resume re-sends the step.
11. Resume of a run without a notes folder returns `409` with the §8.8 reason in the RFC 9457
    envelope, and changes nothing.
12. Nothing CodeDeck types into an agent contains `[[CDW:`:
    - not the standing instruction, the step guidance, the notes README or the prompt preview;
    - each names `outcomes/<identifier>.txt`.
13. Eval runs score COMPLETE and CONTINUE from outcome files, through `signal_accepted`.
14. The live harness (`pipeline-run-live.test.js`, scripted agents writing outcome files) runs:
    - a Develop → Test loop;
    - a NEEDS_INPUT round trip, both through the form and typed into the terminal;
    - a closing Test.

## 10. Assumptions

- ASSUMPTION: a dedicated file, not a line in the step's note.
  - The note is drafted during the pass, so a status line in it can appear before the work is
    done.
  - It persists across passes and would need freshness checks.
  - Setup has none.
  - The owner reads it under Changes.
- ASSUMPTION: no screen gate on acceptance (§8.2). The withdrawn hold showed both failure
  directions.
- ASSUMPTION: no screen fallback for an agent that fails to write the file. The owner's standing
  rule forbids fallbacks not asked for, and a fallback would bring back the bug class. One
  correction per identifier is the recovery.
- The strict format (§4) was tried before building. Each agent got the §8.6 instruction headless,
  in a scratch repository, on four tasks: one meant to end COMPLETE, one CONTINUE, one where asking
  was expected, and one where asking was required.
  - Claude Code (Sonnet), OpenCode (GLM 5.3) and Antigravity (Gemini 4 Hydrogen) wrote a valid
    file, with the right identifier and a note, on all 12 runs. That includes well-formed
    questions with lettered choices and `Recommended: (x)`.
  - None used a code fence, a heading or a wrong name.
  - GLM and Gemini also printed the outcome text in the terminal on some runs. Under this design
    that is harmless.
  - On the task where asking was only expected, GLM chose COMPLETE and made the choice a required
    argument. That is a judgement about the work, not a format error.
  - Codex could not be tried: on this machine it refused every model before doing any work. The
    format is therefore unconfirmed for Codex, and §8.5's one correction is its recovery.
  - No format change was needed.
- ASSUMPTION: one listing and at most one read every 2 s over a shared SSH connection is
  affordable on a remote host. This was not measured; step notes are read the same way today.
- ASSUMPTION: an outcome is accepted up to 2 s after it is written, which is well inside the
  time a step takes.
