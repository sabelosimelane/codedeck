# Continue a started worktree with a workflow

**Date:** 2026-12-19
**Status:** Draft

## Problem

A worktree can already hold work — a todo with ticked phases, an uncommitted feature, or a
terminal session an agent is using — without being a CodeDeck task. **Run workflow** opens on a
new task in that case, which starts from the last commit and cannot see the worktree's files.
The **An existing worktree** choice exists, but the owner has to find it, find the worktree in a
long list, choose the right workflow and retype a todo path that is already in front of them.

The owner is often looking at a terminal whose current directory is that worktree. Opening **Run
workflow** from there should use what CodeDeck already knows: the worktree and the todo it holds.

## What the owner gets

- **Run workflow** opened while the active terminal is inside a linked worktree preselects **An
  existing worktree** with that worktree chosen. The dialog subtitle names the worktree and its
  branch.
- Choosing **An existing worktree** by hand gets the same todo lookup for the selected candidate,
  so the path is not retyped when there is no terminal context either.
- CodeDeck looks for a Markdown file in the worktree that fits the Progress file of a saved
  workflow. When it finds the newest one, it preselects a workflow that reads it, fills in the
  input that resolves to it, and says what the todo records: tasks done and the next open phase.
  Example: **Feature Build from Spec** with input `todos/fix-login.md` for
  `docs/todos/fix-login.md`.
- **Start** makes the worktree a task as **An existing worktree** already does, keeping every
  uncommitted file, and starts in it with no Setup step.
- Everything stays editable. The owner can change the workflow, input, title, team or work
  destination. A suggestion never replaces a field the owner has already edited in this dialog.
- A worktree that is already an open task is chosen under **An open task** instead. A linked
  worktree that is listed but cannot take a run is still shown, with its reason and Start
  disabled.
- A missing suggestion, a failed lookup or a todo with no phase sections does not block the
  dialog. The worktree stays selected, no input is invented, and the owner can choose a
  workflow and type the input as before.

## Finding the todo

The lookup is read-only and local to the selected worktree:

1. For every saved workflow whose Progress file contains `{input}`, its template is one or more
   literal Markdown path parts with an `{input}` placeholder, for example `docs/{input}`.
2. CodeDeck walks only the template's leading folder (the whole worktree for `{input}`), skips
   dot folders, `node_modules` and symlinks, and matches regular files no larger than 1 MiB.
   Traversal is bounded; exceeding the bound simply ends that lookup.
3. An input is accepted only when `composePrompt(template, input)` is that relative file, it
   passes the existing path-input validation, and its real path stays inside the worktree. The
   existing phase parser produces the progress summary. No file is written.
4. Results with phase sections come first, ordered by file modification time (newest first), then
   by workflow name. A file without phases follows them. The dialog uses the first suggestion. A
   workflow whose Progress file is not a path template is never suggested.

### A linked todo must survive preflight

A suggested todo's specification commonly links back to the todo with an ordinary navigation
label such as "Implementation and acceptance". Requirement extraction treats that link as a
reference cycle and the suggested run fails preflight with "One or more fields failed validation." The
walk already skipped a cycle labelled "todo" and the integration-to-spec back-link. It now also
skips a link to an active todo path, because the folder and the active document identify the back
reference. Two specifications can also cite each other through an explicit “Amends” or
“Amended by” link. When that link points back to a specification already being read, both
readers keep each document's checks and requirements once. Self-links and ordinary cycles
are still refused.
The preflight then returns its real dependency state (including any owner decisions needed)
instead of a validation error. When a dependency scan is refused for any other reason, the dialog
shows the server's field detail (for example "Requirement document cycle"), not only the generic
"One or more fields failed validation.".

## API

### `GET /api/pipelines/worktree-suggestions`

Query fields, all required unless stated: `project` (existing project name), `worktreePath`
(absolute path of a Git worktree), and optional `host`.

| Result | Response |
|---|---|
| The path is a selectable unowned candidate, or a worktree of an open task of this project | `200 { worktreePath, suggestions: [suggestion…] }` |
| The path is not a project worktree | `404` problem document |
| A listed candidate is not selectable | `409` problem document carrying its reason |
| Invalid or unknown query fields | `400` problem document with field errors |

A suggestion is:

```json
{
  "workflowId": "uuid",
  "workflowName": "Build from spec",
  "input": "todos/fix-login.md",
  "progressFile": "docs/todos/fix-login.md",
  "modifiedAt": "2026-12-19T10:00:00.000Z",
  "progress": {
    "phaseCount": 4,
    "tasksDone": 7,
    "tasksTotal": 20,
    "phase": { "number": 2, "position": 2, "title": "Make it visible" }
  }
}
```

`progress` is null when the file has no `## Phase N` sections and has no `phase` when every phase
is ticked. The worktree comes from the existing candidate list or the existing open-task
worktree lookup; an arbitrary path is never passed to the filesystem. A non-local host returns an
empty suggestion list, because this lookup reads the local filesystem only.

## Dialog and client rules

- The terminal tab bar passes the active pane's current directory (the backend's `cwd`, then the
  known worktree path) with the `Run workflow` action. The dialog accepts it as `initialCwd` and
  matches the longest worktree path containing it, on a path boundary.
- Initial placement happens once, after the candidate, task and workflow lists load. It never
  fires when the owner changes those choices later. A worktree that is a selectable candidate is
  chosen as **An existing worktree**; otherwise a worktree of an open task is chosen as **An
  open task**.
- After choosing a candidate (from the terminal context or by hand), the dialog requests the
  suggestions endpoint for that candidate and applies the first result once. It sets the workflow
  only if the workflow picker has not been edited by the owner, and the input only if the input
  has not been edited and was empty at open.
- The dialog shows a note naming the found todo and its phase position; it is shown only while
  the suggestion still matches the chosen workflow and input. Loading and failure are quiet
  status text. The dialog remains usable in both cases.
- All existing validation, preview, task adoption, error recovery and request-ID behavior stays
  unchanged.

## Out of scope

- Starting a workflow automatically, or resuming an existing workflow run. Cancel, approval and
  Resume are unchanged.
- Scanning remote worktree files, reading agent transcripts, changing task titles from the
  terminal, or adding workflows from the todo.
- Finding a todo that exists only in Main or only in another repository of the project.
- More than one suggested file in the dialog; the input remains the way to choose another file.

## Acceptance

- Open **Run workflow** with an active terminal in a linked worktree, including from a
  subfolder. The dialog chooses that candidate, names it, suggests the matching path workflow and
  fills the input; pressing Start starts in the adopted worktree and works from the uncommitted
  todo.
- Change the workflow or the input before the lookup returns and confirm the owner's edit
  survives. Change the work destination and confirm the worktree and context note stop applying.
- With no todo, an unreadable directory, a failed request or a todo without phases, the dialog
  still opens on the worktree with Start available once the other fields are valid.
- A candidate that is busy, detached, missing or unreadable is shown with its reason and cannot
  start. An open task is chosen through **An open task**.
- Route tests cover validation, unknown projects, non-worktrees, busy candidates, open-task
  worktrees and response shape; service tests cover template matching, order, path safety,
  symlinks, size limits and progress.
