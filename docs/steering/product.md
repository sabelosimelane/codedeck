# Product Overview

## What This Is
CodeDeck is a lightweight multi-project terminal workspace for developers who work across 3-5 projects simultaneously. It replaces the need for multiple IDE windows by providing terminal multiplexing, project switching, and file browsing in a single browser-based UI. Built as a personal tool — single user, local machine, no auth.

## Target Users
Developers who juggle multiple codebases daily. The core pain points are:
- Machine performance degradation from 5-6 open IDEs
- Losing track of what's running and where across projects
- Context-switching friction between project terminals

## Key Features

**Implemented:**
- Project management — add, rename, delete projects (directories on disk)
- Terminal multiplexing — multiple terminal tabs per project, N side-by-side panes with draggable dividers
- Maximized terminal — one pane fills the whole window (header button or Cmd/Ctrl+Shift+Enter) and is restored the same way
- Tasks — a titled piece of work with its own Git worktree and branch, created from a title alone; listed by title under its project beside Main, in the sidebar and the tab switcher. Terminals, splits and workflow runs open in the task being looked at
- Several repositories in one project — a project lists the repositories that belong with its own; Main reaches all of them, a task has one worktree per repository it includes, kept in one folder, and each repository is landed on its own
- A repository from outside the project, for one task — an open task can be given a repository its project does not list, by folder: a new copy of it, or a worktree that already exists taken as it is. It joins that task only and is landed like the task's others
- Landing — each task shows live from Git its uncommitted files and commits not yet in its base branch, and offers Commit changes, Merge (aborted and reported on conflict), Open a pull request (`gh`/`glab`), Close task and Rename; nothing is forced
- Changes — per project, the tasks that were merged, newest first, each with the summary the last step of its run wrote and the commit each repository stood at after the merge
- Worktrees — per project, every linked Git worktree of its repositories, whoever made it, with its branch, its open task, when it was last updated, whether it is merged into the branch Main is on, and the disk space it takes, largest first. The project's own checkouts are left out, and a worktree inside another counts once. **Remove** is offered for a merged one without uncommitted changes. It keeps the branch, closes the worktree's task, and refuses while a program is open in it (naming up to five blocking programs and their PIDs in a banner above the list); ignored files that exist nowhere else are named and need a second yes
- File tree browsing — view project files, click to open in system editor (VS Code, etc.)
- Per-project file browsing — scoped file tree panel decoupled from active project
- Directory browser — filesystem navigator for adding projects
- Settings panel — General, Session naming, Hosts and Workflows tabs; agents, Setup selection and ordered workflow editors
- PTY session persistence — terminals survive WebSocket reconnects, layout restored from localStorage
- Session search — search each agent CLI's local conversation history and resume a conversation in a terminal tab in its project
- Live sidebar cockpit — per-project status (active/idle/dead), terminal count, elapsed time
- Waiting tabs — manually park a tab whose work has been delegated to an agent; it renders compact and dimmed at the left of the tab bar, its status indicators stop pulsing everywhere, it is counted per project in the sidebar, and the mark auto-clears when the work finishes — whichever project is on screen
- Toast notification system — success/error feedback on all actions
- Connection awareness — detect backend unreachable, show reconnection banner with exponential backoff
- Keyboard shortcut passthrough — Ctrl+R/W/T/N forwarded to PTY instead of browser
- Terminal resilience — pane-local debug inspector, visibility-aware refocus recovery, heartbeat/sequence-tracked transport replay, explicit recovery actions (reconnect/resync/redraw)
- Truthful durable terminals — tmux is required, reconnects reseed from fresh snapshots, and degraded preserved history is warned explicitly instead of silently bluffing
- Optional sleep prevention — `CODEDECK_CAFFEINATE=1` wraps startup under macOS `caffeinate`

- Workflow pipelines — runs work inside a task (a new one, an open one, or Main), with a Setup cleanliness guard for a new task, Setup cleanliness guard, ordered agent steps, bounded repeat passes, one terminal per agent (steps with the same agent share it, a new run reuses the ones an earlier run left in the worktree, and the agent is cleared before each prompt), loops over a group of steps, an optional per-workflow "let agents decide" with a record of every decision, Stop/Resume/Continue and safe cleanup. A step that reviews or tests never waits for the owner: it verifies by itself, and what no agent could check is named before Start where the documents say so, and listed for the owner when the run is over, never as passed. Opening Run workflow from a terminal in a linked worktree preselects that worktree and the newest saved path workflow's todo in it. The per-terminal Workflow bar was removed; only pipeline runs use the loop engine.
- Task view — a run is shown as its task: status in words, the steps as a rail, and the selected step's questions, approval, notes, decisions and reviews above its terminal
- Workflow builder — a full screen with workflows, a draggable step rail, a large prompt editor and a backend-composed preview of what the agent is sent; workflow kinds, step roles, built-in templates (Bug fix, Feature build, Feature from requirements, Troubleshoot, Review only, Brainstorm to spec), owner-saved templates and reusable saved steps
- Next prompt suggestions — when an agent in the local terminal the owner is working in finishes its turn, CodeDeck asks the advisor once for the next prompt and shows the answer in a bar below that terminal. **Insert** (or Ctrl+Shift+Space while the bar shows a suggestion) pastes it once into the empty prompt, to be edited and sent by the owner: CodeDeck never presses Enter for it. **Dismiss**, typing or pasting takes it away. When there is no suggestion because something is missing or failed, the bar says why, and when the advisor was asked and has none, it says so. In Settings → Agents the owner picks one saved agent as the advisor for every terminal and switches suggestions on or off for each of eight terminal CLIs; at first Claude Code is off, the other seven are on and there is no advisor. The section names where conversation text would go before anything is saved. An agent CodeDeck cannot ask by itself needs an explicit background command, which saving never runs. See the [owner guide](../next-prompt-suggestions.md) for first-use settings, the context disclosed to the advisor, and how to interpret the bar.
- Role evals — validate private cases from local Git projects, then measure a saved preset agent on three or more ready cases for a role at a chosen effort. Checks, progress ticks and completion signals determine the score. Qualification and timing appear in Evals, Agents and where roles are assigned. Qualification is advisory. Packages, exports and Project Assistant tools exclude cases, files and eval runs.
- Run progress and sidebar counts — persisted run progress with automatic terminal-tab adoption; backend restarts require explicit Resume
- Project Assistant — a right-hand panel for the project on screen. Its header lists flags, read live, naming the facts most likely to mislead the owner (a run marked complete whose step stopped at its round limit while the todo is open, uncommitted work on a task branch, a dirty Main refusing a merge, a todo waiting on another). The owner asks a saved agent of their choice over the Agent Client Protocol; the transcript is stored and comes back after a reload. The agent reads the project through the composed situation brief and token-scoped read tools, and acts only through proposals (commit in a task or in Main, merge, pull request, close, new task, start a run) that run through the same service as the matching button once the owner approves. Local projects only; Claude Code, Codex, Antigravity, Muse and OpenCode agents. The sidebar shows, on every project row, whether its assistant is answering or only has delegated work running (Claude Code subagents and background tasks), and what that work is.
- Terminal driver (on trial) — a saved Claude Code or Codex agent asks the next question in one plain local terminal at each stop, until the owner's end state. When it needs the owner (a question, the prompt limit, a prompt nobody took up, a terminal it cannot read) it stays on, blocked, and its marks turn amber until the owner has answered in the terminal and the agent works again. A button beside Maximize starts it, shows the count and opens the record of every prompt and question with its reason; Switch off works at any moment. The sidebar marks a driven terminal on its row with the same count, and its project with the number of driven terminals, also where the terminals are not listed (compact, waiting and shelved rows). Defaults are in Settings → General. The trial is judged by the owner, who compares each prompt and the stopping point with their own; CodeDeck grades nothing. Not included: remote and workflow terminals, taking over by typing, changing a running driver, answering permission dialogs, approving what the objective does not name, a browser for the records of closed terminals, pruning, and phone controls
- Driver chat — the **Chat** view of the driver window asks the driver's own agent about the session, such as whether it is going in the right direction. The answer comes from the driver's record and the terminal text, is stored with the driver, and changes neither the terminal nor what the driver does
- The owner chooses the Project Assistant's agent (a saved agent) and effort in Settings → General, as for session naming; each new ACP connection holds the agent in its ask-before-acting mode (OpenCode, which has none, in its read-only `plan` mode), applies the agent's model and the effort, or fails visibly when one is unavailable. An opt-in **full permissions** setting holds the agent in its most permissive ACP mode instead (Claude Code `bypassPermissions`, Codex `agent-full-access`, Muse `allowAll`, OpenCode `build`, Antigravity `auto`); landing actions still go through proposals.
- Crew — a custom-command agent (`crew/`) that has several agents build one phase together, each in its own worktree with its own services, merging through a checked queue into the step's worktree, uncommitted. CodeDeck sees one agent. Settings → Agents → Crew controls local Develop and Developer-role steps across projects at launch and Resume. Clear **Use Crew** in Run workflow or Change team to opt out for one run, or choose another profile under **Who builds it?** in Run workflow for that run only. The agents of a profile take turns to start a run, in random order. Settings shows how often the independent check sent back the runs each one started, and marks one that does clearly worse than the others, for more effort or a replacement. Crew discovers test and build commands in the repository and keeps its global profiles in SQLite. For staffing limits, see `crew/README.md`

## Objective accounting

A run can be started as a measured **objective**. CodeDeck then keeps the time, tokens and cost of every attempt and repair made for it, shows what could not be measured as missing, and lists the period's objectives with the agent time per successful one. The task view lets the owner accept a verified result or withdraw that acceptance with a reason. Acceptance is optional; neither decision changes the run or its verification.

## Adaptive workflow

One member starts each round and an independent agent verifies the work. In new runs, the planner assesses each piece that can be built in parallel. Crew starts or wakes a peer when the estimate shows an earlier finish within the profile limits. The coordinator shows its decisions and projected savings. A missing basis for the estimate keeps the current assignment until the builder supplies evidence. See [Crew staffing](../../crew/README.md#one-member-first---policy-and---intent).

CodeDeck offers it only while every safeguard has a local proof; local regression results and subsequent corrections are recorded in [the release report](../reports/2026-12-28-adaptive-workflow-release.md). To use it:

1. In **Settings → Agents → Crew**, switch on automatic development with a saved profile that staffs itself. The team needs a Tester that is another agent than its Developer.
2. In the workflow list, choose **Add** under **New built-in workflow: Adaptive Workflow**. It is never added, preselected or made a default by itself. **Dismiss** hides the offer; **Add workflow** still lists it.
3. In **Run workflow**, choose who builds it (a Crew profile) and who checks it (one agent), then describe the work or name a todo. To build part of a todo, say which: "Phase 2 of docs/todos/x.md" stops after that phase, while the todo alone means all of its open phases. The preview shows the intent, the items that will be verified, the profile and the verifier. A request it cannot do is refused there, before anything is made.

A diagnosis needs a different verifier from the developer and runs in a separate terminal. A request for a diagnosis alone authorizes investigation only, however it is worded. During delivery, Verify corrects and runs tests in a disposable copy of the candidate and its installed dependencies. A correction must keep every assertion that ran, and changed dependencies are refused. An accepted correction is applied to the candidate and checked in a fresh attempt. A refused correction leaves the candidate as it was.

The items reviewed at the start stay pinned: a run is complete only when each one has current proof from the independent agent. A check that no agent could do is listed for you as deferred, never as passed. To stop using the workflow, delete it from the list; its history and a run at work are not affected. **Duplicate** makes an ordinary workflow with the same prompts and without these safeguards.

What it costs, how proposed changes to it are reviewed and tried, and how to undo one are in [workflow performance](../workflow-performance.md#adaptive-workflow).

## Blocked repairs

This belongs to the [Adaptive workflow](#adaptive-workflow). When the same product rule still fails after a repair, a changed design and one fresh specialist, the members stop repairing it and ask the owner. The task view then shows **Blocked work**: the rule and its risk, each attempt, the cases that still fail, what is blocked, what waits on it and what goes on, and the question with suggested answers.

- **Blocked work** is one line while nothing waits for you. It opens by itself for a question that does, with the attempts and failing cases folded; settled questions stay below it as history.
- Only the blocked rule and what depends on it wait. The rest is built and merged, and the run is not complete until the rule is settled.
- An answer allows one more attempt. If that fails, CodeDeck asks again with a new question. No attempt starts without an answer.
- CodeDeck never answers this question itself, also not with "let agents decide". An answer in the terminal counts too, but a bare "yes" does not.
- Stop is stronger than an answer: an answer sent to a stopped run waits until **Resume**.

## Needs your input

This belongs to the [Adaptive workflow](#adaptive-workflow). What the product should do, what counts as done, a missing target, conflicting instructions, more scope and every permission are the owner's to decide. A new run asks about each of them separately. The task view shows **Needs your input** with the number of open questions and the first item affected.

- Each question shows what it decides, what follows from it and what was checked. Answer it in words, or press **Accept recommendation** where that is offered. It is never offered for a permission or more scope.
- One answer settles one question. The others stay open, and a general "go ahead" in the terminal settles none.
- An answer grants no access by itself. No answer is not taken as consent.
- With "let agents decide" on, agents still settle technical choices that are easily undone or follow a documented rule. With it off, those wait for you as well.
- When a question changed while you were writing, the answer is refused and your draft is kept.
- As with a blocked repair, an answer sent to a stopped run waits until **Resume**.

## Remote hosts

A **host** identifies where a checkout lives and where its terminal commands run. The built-in `local` host is permanent. Settings stores each remote host by `name` with an `sshTarget` and optional `defaultRoot`. The display name can differ from the SSH alias.

A project's locations pair each host with a checkout. The sidebar distinguishes remote projects with a host badge. The directory picker, file tree, preview and terminal uploads use paths on that host. Opening a remote file launches VS Code locally with the remote SSH target.

## Domain Model
- A **project** groups checkout locations in SQLite config. Each location has a host, a checkout path and a list of related repositories. Each related repository has a name and the checkout path that tasks start from and merge into. The project can specify a `defaultHost`. The grouping exists only in CodeDeck.
- **Task**: a titled piece of work in a project, stored in SQLite with its title and state (`active`, `pr_open`, `merged`, `closed`) and one worktree per repository it includes, each with its path, branch, base branch and commit, its own state and pull request URL. A task is open while any of its worktrees is. Its Git facts are read live, never stored. A workflow run may belong to one task.
- **Terminal session**: a tmux-backed PTY attachment keyed by `${projectName}-N`. Live browser attachments are tracked in server memory, while the underlying tmux session survives WebSocket reconnects, browser closes, and server restarts.
- **Config** stores key-value pairs in SQLite, including the `hosts` and `projects` lists and the local `defaultPath` setting.
- **Situation**: a bounded, read-only snapshot of one local project composed on request from Git, the open tasks and their worktrees, their runs, and the todos and specifications in Main and the tasks. Never stored. Its `markdown` rendering is what the agent is briefed with.
- **Flag**: one finding in the situation that is likely to mislead the owner, with a code, a message and the evidence behind it, in a fixed order. Shown in the panel header without a prompt.
- **Conversation**: an owner's chat with the assistant for one project, stored in `assistant_conversations`. A project has at most one current conversation; **New conversation** ends it and starts another.
- **Message**: one stored turn or notice of a conversation (`assistant_messages`), with role `owner`, `agent`, `tool` or `notice`.
- **Proposal**: a change the assistant suggests — `commit`, `commit_main` (named paths in Main, on the branch it is on), `push_main` (the branch Main is on, to a remote, never forced), `merge`, `pull_request`, `close`, `new_task` or `start_run` — with a validated payload, a summary and a reason (`assistant_proposals`). It does nothing until the owner approves, and is `pending`, `approved`, `done`, `failed`, `declined` or `expired`.
- **Driver**: one stand-in for the owner in one terminal, stored in `terminal_drivers` with its objective, agent, prompt limit and why it stopped. A terminal has at most one that is on, and a driver that stopped never drives again: Drive again starts another. One that is **blocked** is on and waits for its owner.
- **Driver turn**: one decision of a driver (`terminal_driver_turns`): a prompt with its reason and whether it was confirmed, a question to the owner, or the closing one.
- **Driver chat**: the owner's questions to one driver about its session, with the answers (`terminal_driver_chats`). One question at a time.

## Domain Terminology
- **PTY**: pseudo-terminal — the OS-level terminal emulator that runs the user's shell
- **Session**: a single PTY process identified by sessionId, tied to a project
- **Pane**: a visible terminal within a tab (multiple panes = side-by-side split)
- **Tab**: a group of panes within a project's terminal area
- **Cockpit**: the sidebar view showing ambient status across all projects
- **Main**: the project's own checkout, as opposed to a task's copy of it
- **Landing**: getting a task's work back into the project: commit, merge, pull request or close
- **Waiting (tab)**: a user-set mark on a tab, keyed to its first pane's session, meaning "an agent is working here — stay quiet until it lands". Distinct from project waiting (which parks a whole project) and from status muting (which is permanent until undone).
- **Situation brief**: the assistant's first prompt context, built from the situation's `markdown` when its session starts.
- **Approve / Decline**: the owner's decision on a proposal. Approve runs the matching CodeDeck service once; Decline calls no service. Nothing the assistant proposes happens without Approve.

## Business Rules
- Projects are directories — they must exist on disk when added
- Project paths are unique (no duplicates)
- Deleting a project closes all of its terminal sessions before removing it from the saved list
- Terminal durability depends on tmux — when tmux is unavailable, the UI must block terminal creation and ask the user to install it
- A tab's waiting mark is cleared by the backend when its session is deleted — session ids are reused, and a stale mark would silence a new terminal
- A task with uncommitted work is never removed, and merging requires Main to be clean and on the task's base branch
- In a task with several repositories each is landed on its own, against the checkout it is listed with; a working run blocks all of them, and Close task closes every repository or none
- A run has one working directory, a worktree of one repository; it may change the other worktrees of its task and only read the project's remaining repositories. A task takes one unfinished run at a time
- A run never stops for the owner to verify something. A failure proven to be older than the change is listed, a check no agent could do is left for after the run and never counted as passed, and a run in which nothing passed does not finish
- A run whose terminal is closed stops for the owner. When the whole tmux server died instead, the run starts its step again in a new terminal by itself, once: if the server dies again before the agent finishes a pass, the run stays stopped, because something it starts may be the cause. Eval runs always stay stopped
- Merging or closing a task closes its terminals — the ones opened in it and the ones its runs used — because their folder is removed
- Close run closes the terminals that run's steps used and no other: a terminal the owner opened in the same task or in Main stays, and so does one another open run uses. Only the owner's Close run does this; a run closed because another run started in its place keeps its terminals for that run to reuse
- The backend is the source of truth for all state — frontend never holds authoritative state
- Every user action that modifies state must round-trip through the backend
- The assistant acts only through proposals (with full permissions on, it may also run commands and edit files without asking, but landing actions still go through proposals), and a proposal runs only after the owner approves it, through the same service as the matching button: every landing and run blocker still applies, and Close never deletes files Git ignores
- A driver belongs to the terminal it was started in, not to its name: a terminal that is opened again under the same name shows none of the old records
- Between two prompts a driven terminal counts as running, for the desktop and the phone. It is a blocked driver, or the end of one, that calls the owner
- A driver that needs its owner never switches itself off for that, and what happens to one driver changes nothing for the others
- An objective approves what it names, with the ordinary steps that lead there: one that names a deployment covers the commit, the push, the merge and that deployment, once the work is verified. The driver asks about everything else, such as a deletion, a payment, a live system the objective does not name, or more access for a person or an agent. It is told so; nothing enforces it
- A driver's chat is only talk: it types nothing, approves nothing, and no decision of the driver is told about it
- The assistant is for local projects; a remote project's situation is refused with 409. It runs a saved agent whose provider has an ACP server (Claude Code, Codex through `@agentclientprotocol/codex-acp`, Antigravity, Muse, OpenCode); Cursor and custom-command agents are refused with the reason, and the panel says when the agent is not signed in
- A project has one current assistant conversation; starting another expires its pending proposals and revokes its session tokens. Session read tokens are in memory and scoped to one project and conversation, and are ended when the agent exits or the socket closes

Pipeline definitions and run snapshots are persisted in SQLite. A task owns its worktree: a
run never removes it. The folder goes when the task is merged or closed, never by force;
a merged branch is deleted, an unmerged one is kept. Finishing a task closes its runs.
