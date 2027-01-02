<p align="center">
  <img src="client/public/favicon.svg" alt="CodeDeck" width="200" />
</p>

# CodeDeck

A browser-based terminal workspace for developers who juggle multiple projects. Split panes, project switching, file browsing — no IDE overhead. Especially useful for CLI-based agentic coding workflows where each project needs 3-4 terminals running simultaneously.

![CodeDeck — multi-project terminal workspace](docs/images/hero.png)

## Features

- **Multi-project workspace** — organize terminals by project, switch between them instantly
- **Unlimited split panes** — side-by-side terminals with draggable dividers per tab
- **Live sidebar cockpit** — per-project status (active/idle/dead), terminal count, elapsed time
- **Waiting tabs** — park a tab you have handed to an agent: it shrinks, dims and groups left, then clears itself the moment the work lands
- **Per-project file browsing** — browse any project's files and open them in your editor
- **Truthful terminal scrollback** — VS Code-style scrolling, snapshot-first reconnects, and visible warnings when preserved history cannot be guaranteed
- **Terminal resilience** — debug inspector, transport replay catch-up, visibility-aware recovery, heartbeat monitoring
- **Durable sessions** — tmux-backed sessions survive browser detaches and server restarts
- **Changes** — every merged task of a project, newest first, with the summary its workflow run wrote and the commit it landed as
- **Tasks** — give a piece of work a title and it gets its own copy of the project, so several things can be built at once; commit, merge, open a pull request or close it from the same place
- **Several repositories in one project** — list the repositories that belong together; a task then works across the ones you tick, each landed on its own, and Main reaches all of them without a project per repository
- **Workflow pipelines** — build multi-step workflows from templates or your own saved steps, run them inside a task, and follow each step, its notes and its terminal in one view
- **Terminal driver** — on trial: hand one terminal to a saved agent that asks the next question at each stop, until your end state, turns amber when it needs you, and keeps a record you can judge
- **Task driver** — on trial: from a task, start Defect fix with four saved agents; the driver investigates, fixes, reviews and ships on that task only, and records every action
- **Project Assistant** — a right-hand panel that says, unprompted, what misled you about a project (stale run progress, uncommitted work, a dirty Main, a blocked todo), lets you ask Claude Code about it, and acts only through proposal cards you approve
- **Descriptive session titles** — optional background naming through configurable local CLIs, with manual rename and retry
- **Session search** — find past agent-CLI conversations and resume one in its project
- **Toast notifications** — success/error feedback on every action, no silent failures

## Setup

Prerequisites: Node.js 22+, npm 10+, and `tmux` (required for terminal sessions).

```bash
# Install dependencies
npm install

# Start both servers (backend :43001, frontend :43000)
./server.sh start

# Manage the service
./server.sh stop     # Stop gracefully
./server.sh restart  # Restart
./server.sh status   # Check status
./server.sh logs     # Show recent logs
```

Open `http://localhost:43000` in your browser.

## Remote hosts

1. Set up SSH key authentication for the account running the CodeDeck server. For example, if your SSH alias is `devbox`, verify that `ssh -o BatchMode=yes devbox true` exits successfully without a password or passphrase prompt. Install `tmux` on the remote machine for durable terminals.
2. Open **Settings → Hosts**. Enter a display name, an SSH target (a `~/.ssh/config` alias or `user@host`) and optionally an absolute workspace folder such as `/home/dev/git`. Choose **Add host**.
3. Select **Test connection** beside the host. Check both SSH connectivity and remote tmux availability.
4. Choose the host in the directory browser when adding a project. For an existing project, open **Hosts & sync…** in its sidebar menu to manage locations.

The sidebar shows a badge for remote projects. File browsing and preview use the selected host. Pasting or dropping a file into a remote terminal copies it to `/tmp/codedeck-drops` on that host and inserts the remote path.

To open remote files in VS Code, install the **Remote - SSH** extension and make the `code` CLI available to the CodeDeck server. Remote opens use `code --remote ssh-remote+<target> <path>` (Remote-SSH) even if you configured a different local editor.

## Usage

1. Click **+** in the sidebar to add a project (give it a name and the absolute path).
2. Click a project to open a terminal scoped to that directory.
3. Use **Split right** (columns icon) to add side-by-side terminal panes — drag dividers to resize, double-click to reset.
4. Use **+** in the tab bar to open new terminal tabs. Each tab has its own set of panes.
5. Use the branch-plus icon beside **+**, or **New task** on the **No terminals open** card, to start a task: type what you are working on and CodeDeck opens a terminal in the task's own copy of the project. See **Tasks** below.
   The sidebar lists **Main** and each open task under its project; the switcher above the terminal tabs does the same. A task with a workflow run takes one entry there: its title, how the run stands and the phase it is on. The run's own terminals are not listed under it; one of them appears only while it needs your attention, and a terminal you opened in the task yourself stays listed. A new terminal, a split and **Cmd/Ctrl+Shift+T** open in whichever of them you are looking at, and stay there.
6. The sidebar shows live status per project: terminal count, activity indicator (green = active, gray = idle, red = dead), and elapsed time.

Agent status comes from the live prompt, status, and footer region of each CLI pane, with 20 seconds of silence vetoing a stale working marker. Input dialogs appear as **Needs input**; working sub-agent panes and background shells keep the session **Running**. An idle agent with a live background shell therefore shows as Running. Codex is also read from the run state in its footer (`Working`), because it hides its working line while it writes text; keep `run-state` in Codex's status line (the `status_line` setting in `~/.codex/config.toml`) so that CodeDeck does not take a turn that is still running for a finished one.

An agent CLI that reports its own state with the Program Status Protocol (OSC 7501) is also read from that report. tmux drops the sequence before it reaches CodeDeck, so the backend pipes each terminal's raw output (`tmux pipe-pane`, through `nc -U`) to `~/.codedeck/program-status.sock`; this replaces any pipe you set on a CodeDeck pane yourself. A report of **working** or **blocked** (permission, question or sign-in) from the agent in front decides the status, and a working report is not vetoed by silence, because the protocol has no heartbeat. Idle, done and error leave the status to the screen, which also sees dialogs, sub-agent panes and background shells. A report ends when a shell is back in front. Today no agent as CodeDeck launches it sends these reports: `opencode mini` only asks whether the terminal supports them (the full `opencode` interface does report), Claude Code reports only when its support query is answered before tmux answers the device-attributes query sent with it, which an answer typed in through tmux never is, and Codex neither asks nor reports.
7. Use the pane **eye icon** — or **Cmd/Ctrl+Shift+M** on the active pane — to mute/show status colors without changing the terminal's real running/idle/finished state. Workflow runs also manage their terminals' status automatically; see **One terminal per agent** below.
8. Click the **hourglass** on a tab — beside its close button — or press **Cmd/Ctrl+Shift+U** on the active tab, to mark it waiting when you have handed its work to an agent. Waiting tabs shrink, dim and group to the left of the tab bar, their status indicators stop pulsing everywhere (tab, pane header, and sidebar), and the sidebar shows a count per project. The mark clears itself as soon as the work finishes or the session dies, so the finished styling and completion notification still reach you. Phone pushes are held while the desktop UI has been used in the last two minutes.
9. Click the **maximize icon** in a pane's header — or press **Cmd/Ctrl+Shift+Enter** on the active pane — to have that terminal fill the whole window, with the sidebar, tabs, task bar and assistant out of the way. The same icon (now a restore icon) or shortcut brings the workspace back. A maximized pane has no close button, so it cannot be closed by a stray click; **Cmd/Ctrl+Shift+X** still closes it, and that also brings the workspace back. The other panes of the tab keep their size while one is maximized. Dialogs, the shortcuts overlay and toasts still open on top.
10. When suggestions are set up under **Settings → Agents**, a bar below the terminal you work in offers a next prompt after the agent finishes its turn. **Insert**, or **Ctrl+Shift+Space** while the bar shows one, puts it into the empty prompt, where you can edit it; nothing is sent until you press Enter yourself. **Dismiss** or just typing takes it away. When there is none because something is missing, the bar says what.
11. Click the **folder icon** on any project row to browse its files — clicking a file opens it in your configured editor.
12. Toast notifications confirm every action and surface errors.

## Session search

Click the search icon in the terminal tab bar or press **Cmd/Ctrl+Shift+S**.
The modal lists past Claude Code, Codex, Cursor, and Antigravity conversations
for the current project, with an option to search all local projects. It reads
each CLI's own history. Untitled conversations show their first prompt. Choose
a conversation to resume it in a new terminal tab in its project.

Claude Code and Codex history is limited to interactive sessions. Cursor and
Antigravity cannot be filtered for headless runs, so delegated runs may appear.
Session search covers local projects only.

## Copying terminal text

On macOS, hold **Option/Alt** and drag over the text, then press **Cmd+C**.
The display pauses while you select; the agent keeps running and output is held
until you press **Esc**, type, or click once to resume. That first click only
resumes the display; subsequent clicks reach the terminal application normally.
The highlight stays after copying. Selection alone does not copy, and terminal
OSC 52 sequences cannot read or overwrite the clipboard. Clipboard failures
appear as a toast. Resizing or reconnecting ends selection with a notice.

## Links in the terminal

Click a link to open it: a web address in a new browser tab, a file in your
configured editor. **Right-click** it for more: **Open link** and **Copy link**, or
**Open in editor**, **Open preview** and **Copy path**. This also works for links that
show a title instead of their target, such as "developer handoff"; point at one to see
where it goes. Other kinds of link can only be copied. File links work on the desktop.

## Tasks

A task is a titled piece of work with its own copy of the project. CodeDeck creates a Git worktree and a branch for it from the project's current commit; you never name either. Tasks keep work apart, so several can be in progress at once, each with its own terminals and workflow runs.

Start one with **New task** and a title. Uncommitted changes in Main and files Git ignores (`.env.local`, installed dependencies) are not carried over. The sidebar and the switcher show the task by its title; its branch and folder are in the tooltip and under **Details**. **Rename** changes the title only.

If you already made a Git worktree outside CodeDeck, choose **Use an existing worktree** in **New task**. Select a listed worktree, optionally give it a title, and choose **Make task**. CodeDeck records it as a task and opens a terminal there. Its uncommitted files stay in place; making the task does not run Git commands that change the worktree. Worktrees already held by open tasks, missing folders, detached branches, unreadable folders, worktrees in use by a run, and worktrees whose repository checkout has no base branch cannot be selected.

The bar above a task's terminals says how it stands in Git, read every few seconds: uncommitted files, commits not yet in the branch it started from, and whether that branch has moved on. From there:

- **Commit changes** commits everything in the task with the message you give.
- **Merge into `<branch>`** merges the task into the branch it started from, in Main. It is offered only when the task is committed, Main is clean and on that branch, and no workflow run is still working in the task; otherwise the bar says what is in the way. A merge that conflicts is aborted, the conflicting files are listed, and both sides are left as they were. After a merge the task's folder is removed, its merged branch deleted and its terminals closed.
- **Open a pull request** pushes the task's branch to the remote you choose and opens a pull request with the GitHub CLI (`gh`) or a merge request with the GitLab CLI (`glab`), which must be installed and signed in. It asks first, because pushing publishes the branch. The task stays open for review fixes and links to the request.
- **Close task** removes a clean task's folder and closes its terminals. Its branch is kept, and you are told how many commits on it are not merged.

A task you merged yourself with Git, outside CodeDeck, reads **Commits already in `main`** (the branch it started from) where an untouched task reads "No changes yet". It has commits made since it started and none that the branch it started from lacks, so there is nothing left to merge: Merge and Open a pull request are disabled and say so, and **Close task** finishes it. CodeDeck does not close such a task by itself. In a task with several repositories each repository is judged on its own. A task whose branch only caught up with the branch it started from reads the same, because Git cannot tell the two apart. A task merged by squashing or rebasing still shows its commits as not yet merged, because Git sees them as different commits.

**Changes.** Open a project's menu in the sidebar and choose **Changes…** to see what was merged in it, newest first. Each change is a task: its title, when it was merged, the workflow that ran, the repositories it landed in with the branch each was merged into and the commit that checkout stood at afterwards, and a summary. The summary is the first line of the note the last step of the task's most recent run wrote; **Details** opens the rest of that note. A task merged without a run, or whose last step wrote no note, says so. The commit is kept from the merge, so a change can be found in Git after its branch is deleted; tasks merged before this was added show no commit. A task merged outside CodeDeck, or through a pull request, is not listed.

Nothing is forced: a task with uncommitted work is never removed, and a branch is deleted only once Git agrees it is merged. Files Git ignores are checked too. Ignored files and folders that are copied byte for byte in Main go with the task, and so do `node_modules`, `dist`, `build`, `target`, `.gradle` and `.codedeck`, which are rebuilt or kept elsewhere. Any other ignored file exists only in the task: the bar counts them ("2 ignored files only here"), and **Close task** lists them by name and closes only when you choose **Delete files and close**. Nothing but that choice deletes them: a merge still keeps the folder and says so, and uncommitted work still refuses Close. Worktrees CodeDeck was already using when tasks were introduced (those of open workflow runs, and ones a terminal was opened in) became tasks at the next start.

Limits: a new task has none of the project's ignored local files (a workflow run's Setup step prepares them; a task started by hand gets none), and two tasks cannot both serve an app on the same ports. Conflicts between tasks show up when you merge; CodeDeck reports them and resolves nothing itself. Tasks are for local projects.

### Projects with several repositories

Many projects are one repository among others that belong with it: a backend, a frontend and a mobile app side by side in one folder. A CodeDeck project is still one of them (its path, called its own repository here), and it can **list the others**. Open the project's menu in the sidebar and choose **Repositories…**. The dialog shows the project's repositories with the branch each is on, offers the repositories found beside the project to add with one click, each with the branch its folder is on (they are not part of the project until added), and adds any other folder with **Add another folder…**. The list lives in CodeDeck only: nothing is moved or changed on disk, no repository needs a project of its own, and removing one from the list leaves its folder alone. A repository's folder may be a worktree that holds its main branch (for example `worktrees/frontend-main`); tasks then start from and merge into that checkout.

With repositories listed:

- **Main reaches all of them.** A chooser beside the new-terminal button says which repository new terminals open in. It follows the active tab; a split stays in the repository it splits. A tab in another repository shows that repository's name.
- **A task includes the repositories you tick.** **New task** lists them, each with the branch its copy would start from; only the project's own is ticked to begin with. The task gets one copy and one branch per repository, kept together in one folder, `worktrees/<task>/<repository>`, so a reference from one repository to the one beside it (`../../backend/docs/...`) works inside the task as it does outside. The repositories you leave out stay readable at their own folders.
- **Each repository is landed on its own.** The bar above a task's terminals has one row per repository, with its own Commit changes, Merge, Open a pull request and Close. Merging or closing one keeps the task open for the others and closes only that repository's terminals; the task is finished with its last repository. **Close task** closes all of them, or none when one cannot be closed, and says which.

- **More can be added later.** **Add repository** on the bar gives an open task a copy of another of the project's repositories, also while a run is paused, so a step that stopped because it needs one can be answered by adding it. No Setup runs for a repository added this way.
- **A repository from outside the project, for one task.** Some work reaches a repository that does not belong with the project: a service this one calls, for example. **Add repository** is on every task's bar, also in a project that lists no other repository, and takes any folder: type it or choose it with **Browse…**. **New copy** is for the folder that repository is checked out in: the task gets its own copy and branch of it, like any other. **Use as it is** is for a worktree already made for the work, by you or by an agent: it joins the task with its branch and files untouched, and its work is merged into the checkout its repository is kept in. Either way the repository joins this task only (the project's list stays as it is), gets its own row on the bar, is one of the places the task's run may change from its next step on, and is landed and closed like the task's others. A repository whose folder has the same name as one the project lists cannot be added this way.

On the phone, a task in several repositories lists them and says which one its run works in.

A project that lists no other repository works exactly as before.

## Project Assistant

The **Project Assistant** is a panel on the right of the workspace for the project on screen. Open it with the assistant button in the top bar or <kbd>⌘/Ctrl</kbd>+<kbd>⇧</kbd>+<kbd>L</kbd>. It opens for the project on screen only: switching to a project you have not opened it for shows no panel, and switching back shows it again. Which projects it is open for is remembered in the browser.

**Agent.** Settings → General → Project Assistant chooses one of your saved agents (Settings → Agents) and an effort, as Session naming does; the agent's own model is used. It applies when the panel next connects. Claude Code, Codex, Antigravity, Muse and OpenCode agents can be chosen; Cursor has no Agent Client Protocol server and an agent with a custom command cannot be run this way, so both are listed with the reason. Each agent is held in a mode where it asks before acting (Claude Code and Antigravity `default`, Codex `read-only`, Muse `promptUnmatched`); OpenCode has no such mode and is held in its read-only `plan` mode. Muse takes no effort over ACP. A model, effort or mode the agent does not offer stops the session with an error that lists what it offers.

**Full permissions.** Settings → General → Project Assistant → **full permissions** (off by default, and only once an agent is chosen) starts the agent in the most permissive mode its ACP server offers instead: Claude Code `bypassPermissions`, Codex `agent-full-access`, Muse `allowAll`, OpenCode `build` (which still follows OpenCode's own `permission` configuration). Antigravity offers no bypass mode over ACP, so it gets `auto`, which still asks before irreversible actions. The agent then runs commands and edits files without asking, and the chat heading says **Full permissions** with the mode. Commit, merge, pull request and close still come to you as proposal cards: the agent is told to propose them and never to run `git commit`, merge or push itself. That is an instruction to the agent, not a lock: with full permissions nothing technically stops it from running Git. Claude Code offers `bypassPermissions` only when its own settings allow it and CodeDeck does not run as root; when the mode is not offered the session stops with an error. Turning it on applies when the panel next connects. Turning it off stops every agent that runs with full permissions straight away; its panel says so, and reloading the page starts the agent again in ask-first mode.

**Where things stand.** Before you ask anything, the header lists the facts that are most likely to mislead you, as **flags**, read live from Git, the open tasks and their worktrees, the runs, and the todos and specifications under `docs/todos` and `docs/specifications` in Main and in the tasks. Examples: a finished run whose Test step stopped at its round limit while the todo is still open, a task with uncommitted work and no commits, a merge refused because Main is dirty, a todo that cannot start until another todo's phase is done. Each repository's line also says which branch Main's branch tracks and how far apart they are, read from local Git without fetching; a branch that tracks one of another name, or one Git marks gone on the remote, is flagged, because a pull (and so a new task) reads that branch. Nothing is stored, the flags cost no agent tokens, and **Refresh** reads them again; the panel also refreshes itself while it is open. A repository that is not a Git working tree, a missing docs folder, and files over 512 KiB are named rather than treated as empty.

**Busy, and what is running behind it.** Each project row in the sidebar shows the assistant's state, whichever project is on screen. A pulsing robot means it is answering: your question, or, by itself, a background task it started that has just finished (the "I'll be notified when it finishes" follow-up). A still, muted robot with a number means it has finished answering but work it delegated is still running. **+N** beside a pulsing robot counts that work while it answers. Hover the badge to see each item: a subagent, a background shell, a monitor or a workflow, with what it is doing. The panel's status line says the same ("Ready · 1 background shell running: …"). An answer the agent writes by itself when such work finishes is shown as it is written, like any other answer, and saved to the transcript. An agent with background work running is not stopped for having no panel; its 30 minutes of idle time start when that work ends. Only work the agent's CLI tracks is shown, which today means Claude Code's subagents and its background tasks (a Bash command run in the background, a monitor, a workflow). A process an agent detaches itself (`nohup … &`) is invisible, and other agents show only whether they are answering.

**Chat.** The panel talks to the chosen agent over the Agent Client Protocol, with the same private-access rule as terminal sessions: loopback from an allowed local origin, or you over Tailscale. It says so when the agent is not signed in, and the heading names the agent, model and effort in use. An answer is Markdown, and tool calls and permission requests appear in the transcript, which is stored in SQLite and comes back after a reload. The agent keeps running while you look at another project, or the panel reloads or loses its connection. While it is answering it is never stopped for having no panel, so a long job it started goes on, and its answer is in the transcript when you come back. Once idle it waits 30 minutes for the panel to come back; at most five agents wait like this, and past that the one idle longest is stopped. A panel that comes back in time carries on the same agent, including a turn still in progress, with what it has written so far and any permission request still open. Opening the panel for the same project in another window moves the agent there, and the first window says so. When the agent had to start again (it was stopped while idle, the backend restarted, or the assistant's agent or effort changed in Settings), it picks up its earlier conversation where the agent supports it (Claude Code does, through ACP `session/load`) and is briefed again on the current situation. Otherwise, or when the earlier session cannot be loaded, it starts fresh (the transcript is kept, its own context is not), and the panel says which happened and why. **New conversation** always starts fresh. **New conversation** starts a new transcript and expires the old conversation's pending proposals; it asks first when proposals are pending.

For every project the assistant is started with an **assistant brief**: the composed situation as Markdown, plus a set of read-only tools scoped to that project by a per-session token — the situation, a task's landing state, a todo or specification file, a run's step notes, and the runs. It answers "where am I and what should I do next?" from those instead of guessing.

When you ask the assistant to do something it can propose (commit, push, merge, …), it proposes it at once rather than asking whether you will run it yourself. When a proposal is refused it reads the reason and does not propose the same thing again. When nothing it can propose does what is needed, it gives you the exact command to run; with full permissions it runs that itself, unless it is a `git commit`, merge or push.

**Acting only after asking.** The assistant can propose work, never do it: a **commit** (in a task, or in Main), a **push** of Main's branch, a **merge**, a **pull request**, closing a task, a **new task**, or starting a **workflow run**. Each arrives as a card with its reason and the exact change. Nothing happens until you choose **Approve**; **Decline** changes nothing. An approved proposal runs through the same CodeDeck service as the matching button, so every blocker still applies — a dirty Main still refuses a merge, an uncommitted task still refuses Close, and Close never deletes files Git ignores. A refusal shows on the card with its reasons and conflicts; a failure to reach the backend keeps the buttons and shows the message. Once you have decided every pending proposal, the agent is told the outcomes as `[CodeDeck] Proposal … done — …` lines and carries on by itself, without waiting for you to write; a decision made while it is answering reaches it when that answer ends. The lines also show in the transcript.

**Committing in Main.** A new task pulls Main first and a merge needs Main clean, so uncommitted changes in Main block both, and no task can commit them. The assistant can then propose a **commit in Main**: the card names the repository, the branch Main is on, the exact paths and the message. Approve commits those paths alone on that branch; anything else uncommitted stays as it is. It is refused, and nothing is committed, when Main has moved to another branch or a named path has nothing to commit. It does not push.

**Pushing from Main.** Commits on Main's branch that are not on the remote yet, or a branch whose upstream was deleted, come to you as a **push** card: the repository, the branch Main is on, the remote, and whether the remote branch becomes its upstream (`git push -u`). Approve pushes that branch alone. It is never forced: a remote that has moved on refuses the push and the card says why. It is also refused, with nothing pushed, when Main has moved to another branch or the remote does not exist. Git is not allowed to ask for a password, so a remote that needs one fails with Git's message. A task's branch is pushed by **Open a pull request**.

Remote projects have no assistant (the situation is refused), and a project folder that is not a Git repository is named as such.

## Next prompt suggestions

Choose a shared advisor for your local terminal agents and insert follow-ups when you want to use them. See the [setup and usage guide](docs/next-prompt-suggestions.md).

## Task driver

**Drive this task** on a task starts a driver workflow. For now the only one is **Defect fix**. You write the bug and choose four saved agents with effort: the driver (Claude Code or Codex), the investigator, the fixer and the reviewer. Investigator and fixer may be the same saved agent at different efforts. The driver opens only terminals in that task, follows the Defect fix outline, and keeps a record of every action. A task that already has an unfinished workflow run cannot take this driver. Run workflow is unchanged.

Once a run has started, **Drive this task** opens the same driver dialog as a one-terminal driver. **Record** and **Chat** cover the whole run, including the workers it opened. If the driver asks you, or a gate stops the run, the question and **Your reply** are in that dialog. The task button says **Driver needs you** until you answer. **Switch off** stops the run.

The task driver uses the same checks as the single-terminal driver. It reads the typed prompt back, checks Codex and Muse a second time after 100 ms, and presses Enter once. For long Grok and Claude prompts it verifies each piece while the text is still visible. A visible tail alone cannot prove that the full prompt arrived. The prompt counts only when the worker starts working or asks for input. If delivery is uncertain, including after a restart during submission, the driver asks you to inspect the terminal. It never presses Enter again on its own.

If a worker is idle for 30 seconds with a draft or an input box the driver cannot read, **Driver needs you** names the worker and terminal. Check any draft, leave the full prompt visible and empty, then reply in the dialog to resume the same run. The driver checks the terminal again before typing.

If the driver's answer breaks a rule, such as a prompt over 2,000 characters, nothing is done with it. The driver is told the rule and may correct its answer once. After a second refusal, **Driver needs you** names the rule. The log has each refusal as `task_driver.decision_rejected`, with the rule and never the answer's text.
If a terminal read times out, the driver waits for two fresh, matching observations of all workers before deciding again. Six consecutive missed polls for one worker or three consecutive failed checks just before typing bring up **Driver needs you**. Check the named terminal and reply to resume. The driver never retries a write that may already have reached the worker.

## Terminal driver

A **driver** stands in for you in one terminal. You say what you are after and where it ends; each time the coding agent in that terminal stops, a second agent reads the screen and types the next prompt, asks you, or says that the end state is reached. It is on trial: the record is there so that you can compare its questions and its stopping point with your own judgment.

For a **Grok** terminal, hide the sidebar so the driver can see the complete input box and shortcut bar. On the welcome screen it recognises the **Local** selector and the **Worktree** selector with a visible branch name. A long branch that Grok shortens with `…` is accepted when the header above shows its full name. It waits if a suggestion, draft or dialog is visible. The saved Claude Code or Codex agent still decides what to ask.

While a CLI draws a prompt, the driver can reread the same empty editor or a matching start of the line. This includes a space that moved the cursor but disappeared from the terminal capture. It checks up to ten times, 100 ms apart, without sending the text again. Only the complete draft with the cursor at its end permits Enter. A changed prompt, warning or permission mode stops delivery.

Claude Code can accept a prompt while its background tasks or shells keep running. The driver waits for an empty, stable prompt and ignores the elapsed time beside idle teammates. It still waits when Claude is working, explicitly waiting for background agents, showing a dialog, or holding a draft.

If Claude rewraps or scrolls the conversation while the driver types, the driver checks the full draft and cursor twice, 100 ms apart. When both readings agree and the conversation still matches, it presses Enter once. If you type in CodeDeck during delivery, the driver stops sending keys.

**Start.** Click the robot beside a pane's maximize button. Write the objective with its end state, choose the agent that decides and its effort, and choose **Start driver**. Only saved agents (Settings → Agents) that run Claude Code or Codex from an exact preset without an effort can decide. The terminal must be local, belong to no workflow run, and show a coding agent at an empty prompt; otherwise Start is refused with the reason. Settings → General → **Terminal driver** holds the default agent, effort and prompt limit (1–50, 15 at first) for drivers you start later.

**While it drives.** The button shows how many prompts were sent of how many (`3/15`) and the tab shows a robot. Between two prompts the terminal counts as **Running**, so neither the desktop nor the phone calls you. Click the button for the objective, each prompt with its reason, and what the driver is doing: waiting for the agent, deciding, sending a prompt, or blocked. The server goes on without a browser, and after a restart of the backend.

**Ask it about the session.** Choose **Chat** in the driver window and ask, for example, whether the work is going in the right direction. Enter sends, Shift+Enter adds a line. The input is locked until the answer is there. The driver's own agent answers from the objective, its turns, the last questions of the chat and the end of the terminal; it cannot open files or run anything. A question is allowed at any time, also while the agent works, and after the driver stopped as long as its terminal exists. The chat changes nothing: it types nothing, uses no prompt allowance, approves nothing, and the driver's next decisions do not see it. To change course, answer the driver's open question, or switch it off and drive again with a new objective.

**Needs you** means the driver has a decision for you. The amber alert names the terminal, asks the question, explains the stakes and gives a recommendation. Type your answer in **Your reply** and choose **Send reply** from any project. Enter adds a line. The alert stays open while you write. If you dismiss it, the driver panel also accepts replies to open decisions.

CodeDeck accepts one reply per question. The driver reads the terminal again and keeps your answer with its question for the rest of this run. Your words go to the driver and its AI provider. Sending the reply uses no prompt allowance. If the driver sends a subsequent prompt to the agent, that counts as usual. Keep secrets out of replies.

**Open terminal** takes you to the session, even in another project. **Answer in terminal** in the panel returns focus there. If you answer through the terminal, the driver resumes when the agent starts working on your input. Background work alone cannot answer a decision. CodeDeck cannot observe a reply typed through a separate tmux client.

**Delivery issue** means the driver could not confirm a prompt or saw no response after pressing Enter. **Paused** covers a prompt limit, a repeated prompt, a changing or unreadable terminal, or an unavailable or invalid decision. The panel explains the cause. While blocked the driver sends nothing. Other drivers keep working.

**Reviewing a prompt.** If the driver cannot confirm delivery, the panel shows the prompt it tried to send and the reason it paused. **Review in terminal** puts the cursor back in the terminal without sending anything. Compare the draft with the prompt. If it matches and you want to send it, press Enter once. If the driver already pressed Enter, check the latest output before retrying. If Grok still shows the same draft with a blank line at the end, compare it with the saved prompt. Don’t paste a second copy. Expand **Turn history** to see earlier attempts.

**Switch off** before you take over a terminal for good: typing does not end the driver. It works at any moment and stops everything that has not been sent. Input that was already sent stays sent.

**Why it stopped.** A stop is announced once as **Driver finished** or **Driver stopped**, with the terminal's title. A stop that happens within a few seconds can be missed, but the record has it.

| The panel says | What it means |
| --- | --- |
| End state reached | The agent says your end state is reached, and why. Check it |
| Terminal no longer eligible | The terminal ended, or something else runs in it now |
| Driver failed | The saved agent was changed or deleted, or a record could not be stored; the message says which |
| Switched off | You did |

Older records can also say **Needs you**, **Prompt limit reached**, **Repeated prompt**, **Prompt not accepted** or **Terminal kept changing**. Those drivers ended where one is blocked today.

A prompt marked **Unconfirmed** may still stand in the terminal's input: look before you type. **Drive again** opens a new Start with the same objective.

**What the driver can decide.** The driver can approve routine, reversible steps within your objective. You can delegate decisions and set limits in a reply, for example “Choose the local tests yourself. Keep all changes local.” Those instructions carry through this run, including after a restart. A one-time approval applies only to the step you approved. It is instructed to ask you before external releases, changes to live systems, grants of access, deletion, credential use, payments, contacting people, irreversible actions or serious risks. It should finish safe work that can proceed independently. The model can miss a risk. The terminal agent keeps its existing permissions and can act on the driver's prompts. The driver never answers permission dialogs.

**What leaves your machine.** The provider of the deciding agent receives the objective, the earlier prompts, questions and reasons, direct replies from this run on each subsequent decision, and up to 400 lines of the terminal. Bearer tokens, labelled secrets and private keys are masked first, but patterns cannot recognise everything private. Do not drive a terminal whose contents may not go to that provider.

**What is kept.** Objectives, prompts, questions, direct replies, reasons and closing messages stay in `~/.codedeck.db`, also after the tab is closed; there is no automatic clean-up. Terminal text and the agent's raw answers are not stored. The desktop shows only the records of the terminal that is there now, not those of an earlier one with the same name.

**Trying the agent on a recorded stop (optional).** One test asks a real, signed-in agent about a transcript you saved outside this repository. It types nowhere and stores nothing, but it sends that text to the provider. It is skipped unless you ask for it:

```bash
cd server
CODEDECK_DRIVER_LIVE=1 \
CODEDECK_DRIVER_OBJECTIVE="Find the cause and stop there" \
CODEDECK_DRIVER_TRANSCRIPT=/absolute/path/to/transcript.txt \
CODEDECK_DRIVER_COMMAND="command claude" \
npx vitest run terminal-driver-live --maxWorkers=1
```

Remote terminals and workflow terminals cannot be driven, and a driver cannot be started from the phone.

## Workflow pipelines

### Decide how to verify dependencies in the spec

During **Brainstorm** or **Requirements**, settle what can be tested locally and what needs a separate rollout check. **Specify** or **Plan** records the decisions in the spec, or in `plan.md` for a workflow without a separate spec. Link a separate spec from the todo or plan with a line such as `Spec: docs/specifications/reports.md`.

```markdown
## Dependency decisions

- Local check: Report reader | Replay a truncated record | Reject the file without writing rows
- Contract: contracts/export.json
- Optional dependency: Confirm notification delivery after rollout
- Required dependency: Access to the lab scanner
```

Use only the rows you need. Each name or path must be unique in the section. Each field fits on one line, uses at most 500 characters and contains no extra pipes. Contract paths are relative to the repository and can reference JSON, YAML, Protobuf, GraphQL or XML files.

In this example the scanner blocks launch until resolved. A missing or invalid contract also needs attention. The local check still needs passing evidence during Test. Simulating a consumer cannot establish compatibility with its deployed version. Keep live checks in a linked integration checklist marked **Tracking — not a phase gate** when they are rollout follow-ups. No spec entry grants permission for live operations or waives a separate required check.

### Verify a change and follow up on a missed defect

1. In **Run workflow**, select the checkout, workflow and input. CodeDeck scans the request, linked documents and checkout. **Ready to start** means no unresolved launch blockers were found. **N checks for you after the run** names what the linked documents leave to a person, such as a check on a real phone, so that you know it before you start; the run does not wait for them and lists them again when it is finished. Optional services are named as not needed to finish. A line under the steps says where the run will stop for you: steps that always ask, approvals, and steps that can ask because **Let agents decide** is off.
2. For a blocker, correct the spec or supply the missing contract and use **Rescan dependencies**. To make a decision for this launch only, supply an authorised local contract, specify an equivalent check, narrow scope or explicitly defer the check as unverified. Record the reason and evidence or follow-up, then rescan. If inspection fails, correct the reported problem before starting.
3. Inspect the task's run quality panel. Follow each blocker to its step and evidence. Resolve open findings and rerun affected checks on the final change. The existing Review and Test steps cover the whole change at closure. Passing unrelated checks does not resolve a failed requirement. A deferral remains visible.
   **A run does not wait for you to verify anything.** A step that reviews or tests verifies as much as it can by itself: it may start a throw-away database or container on this machine, use test data and a test sign-in, or drive a browser or a simulator. When such a step asks a question, CodeDeck answers it, up to three times in a pass, and records it under **Decisions**. A check the tester reports as skipped, flaky or excluded goes back to it once, to verify it itself. If no agent could do it (it needs a physical phone, a real account or production), the run finishes and lists it on the task and on the phone as **N checks left for you**, with the reason. Such a check is never counted as passed: the panel reads "Complete with checks left for you", and the performance views keep the run as unverified.
   A test that fails the same way without the change is listed as a known failure and does not hold the run either. A failure the change caused, a requirement nobody tried to prove and an open finding still go back through the loop. When not one check passed on the change, the run does not finish.
   You can still settle a check yourself while a run is open, under **Checks you can defer** in the panel. Tick the ones to defer, give one reason for them and choose **Defer selected**; each is recorded as your decision and stays listed as deferred. A check that failed cannot be deferred: it is repaired and passed. Agents cannot record a deferral. When the run is paused at its limit after its closing Test reported completion, and nothing else is open, **Continue** (or **Run N more rounds** at a phase's limit) finishes that step at once, without another round; the proofs still have to match the files as they are.
   A run an earlier version stopped with **Waiting for you: N checks to decide** needs no decision any more: choose **Resume**. If its files are unchanged and its tester had reported the work complete, it finishes at once; otherwise the tester gets one more pass.
   **Finish with open items.** A run halted at its closing Test step (at a round limit, because no further round made progress, or because you stopped it there) also offers **Finish with open items** in the task view, when that Test step is the workflow's last step. It asks first, then completes the run as it stands, with no further pass: the step reads "Stopped at its limit; you continued", the run reads **Ended at limit** instead of the green completion, and the open checks and findings stay listed in the run quality panel. Nothing is verified or deferred by it. Only you can do this: no agent and no automatic path can, and the Project Assistant cannot propose it. Use it when the work is done and what is left is not worth another round, such as a test that fails only inside the full suite. A workflow with a step after Test (Commit in Feature build) does not offer it, because that step is refused while the closing decision is blocked; commit such a task from its bar. A requirement the tester recorded nothing for, a failed check and an open repair still go back through the loop as before.
4. In **Improvements → Workflows**, inspect assessment status and source runs. For a later report, verify the issue on the earlier candidate before confirming a link. Reuse the same finding key across reports of the same defect. Retract an incorrect attribution and propose the correction. Withdrawing the last confirming source reverses the score effect. Reconsider any already applied proposal separately.
5. In **Improvements → Teams**, inspect coverage and unknowns alongside the score. Missing historical evidence stays unknown. In **Workflows**, evaluating a reviewer candidate can spend four model calls. Inspect the current and candidate results separately. Adoption requires an explicit decision and both reviews must qualify.

**Review and Test in build workflows.** Phase reviews focus on the current changes and their interactions. A round is reviewed and tested as a phase while any task of the plan is unticked, in the last phase too; the whole-change review and the closing Test come once every task is ticked, and for work with no phased plan. A Test that would close the run on a change no whole-change review covered is sent back to Review first. At whole-change review, CodeDeck requires evidence for state changes, recovery, handoffs and limits across modes, including disabled and bypass paths. Record executable controls and counterexamples wherever feasible. Explain blocked checks and exclusions.

Test or Verify independently checks state changes, recovery, handoffs and boundary combinations before consulting earlier conclusions. For delivery, exercise local retry, service retry and resuming persisted state separately, or explain why each path is inapplicable. For decisions, compare an unchanged control with withdrawn, superseded and invalidated support at the final action. Link each transition to a separate executed proof or explain why it cannot occur. CodeDeck saves the results against the candidate and requirements. Evidence files inside the current run folder are pinned by SHA-256 and checked again at reconciliation and closure. The tester then reconciles earlier notes, preserves the original evidence and adds checks for any gaps. A failed check needs a matching repair request. Quick Change shares one initial note for Review and Test. These handoffs happen inside the existing steps.

A check that failed stays open until it passes under the risk it failed under. At reconciliation the tester is given that risk with the check's ID. A pass recorded under another risk is returned to Test, not Develop, naming the check, the field, and the expected and received values. In a run with a Progress file, whole-change Review is told to keep its notes in the run notes and leave the todo as it is, because a note added there changes the candidate it judged. When an attempt ends with the same open items as the one before, the run stops and lists them, whatever else changed in between; a round-limit pause does not count as an attempt. **Resume** starts the current step again, and sends an item that belongs to another step there once more.

**Activation and recovery.** Update clients that read the evidence before enforcing new launch requirements. Existing saved workflows remain in place. Under **Settings → Workflows**, choose **Review update** on a linked built-in. Check the differences, role assignments, approvals and loop limits. Preserve a copy of the original for rollback. For an unchanged built-in, choose **Apply update** to adopt the new definition. Edited copies and missing baselines require manual comparison against the shipped template. Imported workflows follow their separate import process. A source version by itself does not prove the contents match. If an older client reports a dependency conflict, reopen the launch on an updated client. If inspection is unavailable, restore checkout access and rescan. After a lost launch response, retry the identical request with the same request ID.

For rollback, hold incompatible work and select the prior compatible workflow for new runs. Keep a reader capable of displaying the newer snapshots and decisions. Preserve the database, run notes and original versions. Do not downgrade the schema or reconstruct old evidence from current files. Check [local acceptance coverage](docs/guidelines/testing.md#workflow-verification-and-learning) before release.

### Configure a workflow

In **Run workflow**, choose a workflow with a Progress file that contains `{input}`. Paste a todo or specification path into **What is this run about?**. The path can be absolute or relative to the checkout. For example, `docs/specifications/login-spec.md` resolves to `docs/todos/login.md` when both files exist in the same checkout. For a workflow using `docs/{input}`, the run receives `todos/login.md`.

CodeDeck checks the selected project's repositories on the selected host. An absolute path identifies one checkout. For a relative path with multiple matches, choose the location you want. A single matching worktree or open task is selected automatically. A file in Main can start a new task, and you can explicitly choose **Main** to work there directly.

Under **Where to work → Worktree**, search by branch, folder, task name or matched file. The picker includes worktrees already linked to **Open tasks**. Choosing one selects that task and its repository. For unclaimed worktrees, the picker shows the folder ID, branch, change count and a copyable path. Use **Change location** to review other options. For a detached worktree, choose **Create branch**, review or edit the suggested name and choose **Confirm branch creation**. Git creates a local branch at the current commit and keeps staged, unstaged and untracked files in place. The branch remains even if you cancel the dialog.

Choose **Start** to make the selected worktree a task and run there without Setup. You can enter a title or leave it to CodeDeck. If starting fails after the task is made, the dialog switches to the open task for a retry.

When **Run workflow** is opened while a terminal is inside a linked worktree, that worktree is chosen for you instead of a new task. CodeDeck reads the worktree for the newest Markdown file that fits a saved workflow's Progress file, selects a workflow that reads it, fills in the input and shows the todo's next open phase. For example, a todo at `docs/todos/login.md` is offered as `todos/login.md` for **Feature Build from Spec**. **Start** makes the worktree a task at that point, keeps its uncommitted files and runs there without Setup. The workflow, input, title and team remain editable. Choosing a workflow that does not read the todo empties the input, unless you typed in it. When the lookup finds nothing or fails, the worktree stays chosen and the dialog works as before.

A run is shown as its task. The header names the task and the workflow and describes the run in plain words, such as **Running**, **Needs your input**, **Waiting for your approval**, **Interrupted**, **Failed** and **Complete**; when an action is available, the highlighted button is the next thing to do. Down the left are the run's steps, each with its state in words (for example "Running · round 4 of 12"). A finished step also says how long it worked ("Done · 4m 12s"): the total over every round of a loop and every attempt after Resume or Send back. Waiting for your answer counts; waiting for your approval and time spent interrupted do not. A step that finished before this was recorded shows the time of its last start, or nothing when that is not known. The header counts the whole run from when it was started, once a second while it is going ("12m 5s"), and says what it took once it is over ("took 1h 5m"); all the time the run waited for you is part of it. An interrupted run stops counting at its last change. Select a step to see how it stands, its role and agent, and to switch to its terminal, which sits below. While a run is working, the terminal shown follows it: when the run moves to another step, that step's terminal comes to the front. A step or tab you pick yourself stays until the run moves again. The header also names the run's team ("Team: Gemini team"), adds "changed" once the team or a step's agent was changed after the run started with **Change team**, and reads "No team" for a run started without one; each step names its own agent. A team only supplies the agents for the roles it lists, so a step can still run an agent from another provider. A run started before this was added shows "No team" until a team is chosen for it. A question or an approval appears on the step that is waiting for you; that step's **Notes**, the **Decisions** its agent made by itself, and **Your reviews** open in place. A step that has not started has no terminal yet; one whose terminal was closed says so and offers a new one in the task.

An ordered workflow gives each agent a step, a prompt, and a handoff to the next step. Build workflows in the **workflow builder**, opened from **Settings → Workflows** or from **Edit workflows…** in the Run workflow dialog. It lists your workflows on the left. On the right, the workflow being built shows its steps as a rail (drag a step to reorder it), the open step with a large prompt editor, and **What the agent is sent**: the complete prompt for that step, composed by the backend the way a run composes it. The task's folder, the run notes folder and the pass identifier appear as placeholders, because only a run knows them.

A new install comes with the built-in workflows already saved: Bug fix, Quick change, Feature build, Feature Build from Spec, Feature from requirements, Troubleshoot, Review only and Brainstorm to spec, with their prompts. No agent is chosen in them. Each step names a role (Planner, Developer, Reviewer, Tester, …) and is set to **Assign by team role at launch**, so what is left to you is to add your agents under **Settings → Agents** and make a team under **Settings → Workflows** that gives each role an agent; a run then takes its agents from the team you pick. They are ordinary workflows: edit, rename or delete them, and a deleted one does not come back. This happens once, on the first start with an empty workflow list; an install that already has workflows gets nothing added.

To add another, start with a template in the **Add workflow** chooser, choose an agent for every step or leave it to the team role, then save. The built-in templates are **Bug fix**, **Feature build**, **Feature from requirements**, **Troubleshoot** (gather evidence, agree on a cause, prove it with a failing test, fix, verify) **Review only** (read a change and report findings; it changes and commits nothing) and **Brainstorm to spec**. Bug fix and Troubleshoot open with **Clarify**, a read-only step that checks whether your report is enough to work from: it looks for what is missing in the code, the logs and the history first, and asks you only for what it could not find, each question with the assumption it would otherwise make. Clarify is an ordinary step: you can edit, move or delete it, and add it to any other workflow from **Insert a saved step…**, where it is listed as built in. **Feature from requirements** is for a feature that is still an idea: its input is what you want, in your own words. It opens with **Requirements**, the same kind of step as Clarify with the questions a feature needs (who it is for, what it must do in each case, what is out of scope, how it will be shown to work), which is also listed as built in under **Insert a saved step…**. **Feature Build from Spec** builds a feature from a todo file that already exists: Develop builds the first phase with unticked tasks, Review checks it and Test tests it, round after round until every task is ticked. The todo is its Progress file (`docs/{input}`), so start a run with the todo's path inside `docs/`; its agents decide for themselves, and it has no Commit step, so the work is left for you to commit from the task's bar. Like every built-in workflow, its steps carry their whole prompt: none needs a skill installed. **Brainstorm to spec** is for an idea you want to think through before anything is built. Its **Brainstorm** step talks it over with you one question at a time: each question comes with the answer it recommends and why, it builds on and pushes back on what you said, and when it thinks the idea has landed it sums it up and asks whether to specify it; say no to keep going. Then **Specify** writes the specification and a phased todo in the repository (with a `**Repositories**` line in a project with several) and waits for your approval, so **Send back** reshapes it; **Commit** commits those two files and nothing else. Merge the task, then start **Feature Build from Spec** with the todo's path inside `docs/`, which the last note gives you. **Blank** starts from one empty step. **Duplicate** copies an existing workflow and its agent choices into a new unsaved draft.

A workflow has a **kind** (Build, Bug fix, Troubleshoot, Review or Other) and an optional description; both only label it and never change how a run behaves. Each step can name its **role** (Planner, Reviewer, …), which is shown beside the step and never sent to the agent.

**Save as template** saves the open workflow without its agents; it then appears in the chooser beside the built-in templates. The bookmark button on a step saves that step for reuse, and **Insert a saved step…** adds a copy of one to the end of a workflow. A step that loops back cannot be saved on its own. Templates and saved steps are copied when used, so deleting one never affects a workflow or a run.

Each new run has notes in `.codedeck/runs/<run-id-prefix>` inside its worktree. Git ignores the folder. Steps record their work, decisions, remaining tasks and relevant paths before their final signal. Independent reviewers and testers wait until reconciliation to read earlier conclusions. CodeDeck keeps a copy of each step note when the pass ends and shows each step's notes on that step in the task view. The last step of a run, the Commit step in the built-in workflows, is also told that you read its note in the project's list of changes: it starts the note with one line that says what the run changed, then summarizes what changed and why.
Each run also keeps a **brief** in that folder, `brief.md`: what you asked for when you started the run, then every question an agent asked and the answer it got, whether you gave it or the agent decided for itself. CodeDeck rewrites it whenever a question is answered, and shares it when the step is allowed to read earlier notes. On the task view, **Your answers** on a step lists what that step asked you and what you said.
When steps divide work into phases, they can keep `plan.md` in that run's notes folder with `## Phase N: <title>` sections and `- [ ]` or `- [x]` tasks. Without a configured Progress file, the task view reads this plan. If it is absent or has no phases, no progress line appears; an unreadable plan is reported.

### Checking a handoff

For a step with a handoff check, follow the command in the step prompt from the worktree root. With Node available, run `node .codedeck/runs/<run-id-prefix>/validate-handoff.mjs CONTINUE` or use `COMPLETE` for a proposed finish. The command asks the active controller to check the current draft. It waits up to 90 seconds. It never submits a signal, records a judgement, or grants approval.

* **READY** means this stage can be submitted. CodeDeck reads the evidence again on submission. Independent Review and Test must each record their first judgement before seeing earlier conclusions. Reconciliation, final suites, owner decisions, and the final verification of the actual files still apply.
* **REJECTED** lists what to fix. If a real submission needs correction, the terminal points to the full report in the run folder, named `handoff-<step>-<attempt>.txt`. Each prompt carries a new identifier. Use the latest one. Two unchanged correction prompts or twelve total follow-up prompts per pass are the limits, including after reattachment.
* For a failed behaviour, keep the failed proof and use `CONTINUE` with matching repair instructions. For an essential check blocked by missing tools, permissions or owner evidence, use `NEEDS_INPUT`. A skipped check cannot satisfy a required retry or support case.

CodeDeck captures a generated plan when its author finishes. Returning to Develop from Test does not repeat that capture. Changed plans awaiting approval require another review. A writable, unlocked progress file with only trailing session commentary changed before the first Test evidence can trigger one fresh Test attempt within the existing loop budget. That attempt rechecks the candidate and requirements. Repeated drift, modified evidence, or unauthorized edits stop automatic recovery.

Open **Settings → Agents** to add agents, then **Settings → Workflows** to choose a
Setup agent; build workflows there or in the workflow builder. Each node has a prompt, an agent and a
repeat rule: a single pass, repetition until completion with a maximum pass count,
or a loop back to an earlier node (see below).
Mark a node **Read-only step** to tell its agent to write only inside its run notes folder: its note, and a plan when its instructions ask for one. A run without a notes folder is told to change nothing in the worktree.
Mark **Always ask me** so a step's questions come to you even when the workflow lets agents decide; Clarify and Requirements have it on. It has no effect on a step that reviews or tests, which never waits for you.
Mark **Wait for my approval** to pause when the step finishes. The task view shows
the step note on that step; **Approve** advances, while **Send back** takes a comment and reruns
the same step with that feedback. A step that closes a loop cannot wait for approval,
though steps inside a loop can. **Let agents decide** never skips an approval gate.
`{input}` in prompts is replaced once with the input supplied when starting a run.
The optional **Progress file** setting names a Markdown todo inside the run's worktree;
it may use `{input}`. The task view shows the first `## Phase N` section with unticked
boxes and its task count. If the file is absent or cannot be read, the bar says
"Progress file not found" or "Progress file could not be read" with its path.
A run with a Progress file is refused when that file is not in the repository at its current commit, or in the chosen worktree. When the file is not at that commit but is on the branch's upstream (as last fetched, for example a todo pushed from another machine), the refusal names the upstream and says how far apart the two are, and to pull, or merge or rebase, it in first. A workflow that ends with a Test step looping back, with no step but Setup before that loop (Feature Build from Spec), finishes only when every phase of its Progress file is ticked, so it is also refused when that file has no `## Phase N` sections: typing a specification's path instead of its todo's is the usual cause. The refusal names the todo whose `**Spec**:` line points at that file and what to type for it. When the Progress file uses `{input}`, type either the part that replaces it or the file's whole path inside the project: with `docs/{input}`, both `todos/feature.md` and `docs/todos/feature.md` name `docs/todos/feature.md`. CodeDeck looks for the file as typed first; when it is not there and the whole-path reading is, the run starts with the part, in its prompts as well. A full path from your disk is not accepted. Each step's agent is told to create, change and delete files only inside the run's worktree. It may read outside files named by its instructions, skills or project documents. If the task's own files are missing from the worktree, it asks for input instead of searching other repositories.
A run started without a progress file follows the workflow's current setting. If its
input does not form a valid path, the task view shows no phase line. A workflow with no Progress file uses the optional run notes plan above.
When the plan has phases, select the phase line in the task view to see every phase, its task count, and whether it is done, in progress, or not started. The list shows rounds for loops configured with rounds per phase. Round counts are recorded from this version onward; earlier rounds are not backfilled.
The Feature build template plans phases in that file, then repeats Develop, Review and Test until all tasks pass before committing. In Feature build, Feature from requirements and Feature Build from Spec, Test sends a task back for another round only when the behaviour itself does not hold: when the only gap is a test that does not assert what the task names, or evidence it can produce itself, Test closes the gap and leaves the task ticked, changing nothing but tests and never a locked one. In Bug fix, Quick change and those three workflows, Develop is told to aim each test at what could look fine and still be wrong: beside the obvious example it covers the fault most likely to slip past it (a value just outside the rule, another field or case the rule covers, a second item) and asserts the result the rule names, not only that an error was thrown or a phrase appears. Their test steps count a test that would miss such a fault as a gap and close it the same way, with tests alone; a fault that a corrected test uncovers is a failed check. Troubleshoot is unchanged, because its Prove step already shows its test failing. A saved workflow does not take this wording by itself: for one still linked to its built-in and unchanged, choose **Review update** on it under **Settings → Workflows** and then **Apply update**; a copy you edited is left as you wrote it, to compare by hand. Its Plan step sizes the plan to the change: a change one developer can build and test in a sitting is one phase, a phase is always working behaviour (never checks or tests alone), and there are at most four. Each round tests only the phase it built; the full test suite runs once, when no phase is left. Feature from requirements plans the same way. A workflow made from a template before this keeps its own prompts; edit its Plan and Test steps to match. The Bug fix template gates Analyse and Specify on owner approval before implementation. Its Specify step also writes plan.md the same way, with at most four phases. Each Develop round builds one whole phase, and Test loops back up to eight rounds, so every phase has a round plus one for fixes. A fix whose checks will not fit in four phases, or that redesigns a system rather than correcting a fault, opens its Specify note with a **Scope warning:** line recommending a narrower fix or a feature workflow, so you see it before approving. A saved Bug fix made before fixes were phased keeps its prompts until you apply the built-in's update (**Review update** under **Settings → Workflows**); a copy you edited is left as it is.
The Feature from requirements template puts two steps before that build loop. Requirements asks you what it could not find out. Specify writes the specification as a file in the repository, beside the project's other specifications, and turns it into phases in the run's `plan.md`; it does not wait for your approval, so the build loop starts as soon as it is done. Turn on **Wait for my approval** on Specify to read the specification and plan first. The specification is committed with the feature; the plan stays in the run notes, which Git ignores. Use Feature build when the specification or todo already exists. The specification is written during the run, so a `**Repositories**` line cannot fill in the Run dialog for it: in a project with several repositories, tick the ones the feature needs when you start, or add one while the run waits for you.
Write a skill as `/name` at the start of a prompt (for example `/feature-dev {input}`).
Codex invokes skills with `$`, so when the CLI running the step is Codex, CodeDeck sends
that leading `/name` as `$name`; the rest of the prompt is sent as written.

An agent is a launch command plus a reset command. For supported CLI presets,
pick the provider and type a model ID; CodeDeck builds the launch command and
shows it. A blank model uses the CLI's default. **Skip permission
prompts** adds the CLI's own bypass flag; without it a run pauses whenever the agent
asks for permission. A built command starts with `command`, so the shell runs the CLI
itself: an alias or shell function with the same name (for example `codex='codex --yolo'`)
does not apply to it. Choose **Custom command** to write the command yourself (aliases,
extra flags, other CLIs). A model ID is not checked until a run launches the agent.
OpenCode uses `opencode mini`, because the full `opencode` interface takes no `--model`. It has no permission-skip flag: whether it asks is set in OpenCode's own `permission` configuration, and when it asks, the run pauses for you like any other permission prompt. It resets context with `/new`, which a new OpenCode agent is given; an agent switched to OpenCode while its reset command is still the old CLI's default gets `/new` too. OpenCode has no effort flag either; it takes an effort as a variant on the model, so a team's **low** or **high** for an OpenCode agent launches `--model <provider/model>#high`. Variants differ from model to model, and low and high are the two every model tried on the Alibaba token plan accepts; a model without the chosen variant stops the launch with OpenCode's "Variant unavailable". An effort needs a model, because the variant is written on it.

**Crew: several agents as one.** `crew/` is a separate package that has several agents build one phase together. Save it in **Settings → Agents** as an agent with a custom command (`node <repository>/crew/bin/codedeck-crew.mjs run --profile <name>`, reset command `/clear`) and choose it for a step; CodeDeck sees one agent and its run engine is unchanged. Its members run with their skip-permissions flags, so they have your own access to the machine. **Settings → Agents → Crew** sets the most agents that work at once and in a round, whether you or the agents decide how many work, the line-up and the limits, and switches crews off altogether. Setting up a profile and `crew.json`, stopping, cleaning up and comparing it with one agent: [crew/README.md](crew/README.md).

Kiro CLI builds `command kiro-cli chat --model <model>`; **Skip permission prompts** adds `--trust-all-tools`. It takes no effort on its command line (set thinking in Kiro itself), and its reset command defaults to `/clear`; change it if your Kiro asks to confirm a clear. Kiro has no headless naming command or ACP server in CodeDeck, so it cannot name sessions or be the Project Assistant. CodeDeck recognises Kiro from its process (`kiro-cli`, or Kiro 3's bundled `bun`) and from its screen: the status row with the context pie, the `›` input row, a turn's `Thinking...` line or `Kiro is working`, and its approval, trust and sign-in dialogs. Kiro takes the Enter after a pasted prompt as ending the paste, so a prompt left in its input row is sent with one more Enter. Kiro's shell integration wraps each shell in a `kiro-cli-term` terminal of its own; under that wrapper tmux reports the shell as the foreground program whatever runs inside. CodeDeck then takes the pane for Kiro while Kiro's input row (or its approval question) is the last thing on screen; any other agent CLI started in such a shell is not recognised, so turn the integration off on a machine that runs other agents in workflows.

**How reliably an agent takes its prompts.** Each agent in **Settings → Agents**, each team member
and fallback in **Teams**, and each step's agent in a run's **Change team** says how its prompts
went over the last 14 days, for example "Lost 13% of prompts (12 of 96) · 14d". A lost prompt is a
workflow pass whose prompt the agent did not take until CodeDeck sent it again or restarted the agent.
A prompt left unsent in the agent's input box, which CodeDeck sends by pressing Enter, is counted
apart ("45 left unsent"). Only passes at the agent's current settings count, since editing an agent
may change its model; eval runs are left out. From ten passes, an agent that lost one in ten or more
is shown in the warning colour. Nothing is changed or chosen for you.

In **Settings → Workflows → Teams**, choose the effort for each role's agent and
optional fallback. Reuse one saved agent across roles or teams at different efforts.
Choose the Setup agent's effort in **Settings → Workflows → Defaults**, or pick an
effort beside a step's agent in a run's **Change team** dialog. **CLI's default**
uses the command without an effort flag. Effort choices are available for presets
with a separate effort flag and are pinned when a run starts or changes teams.
Cursor takes `--effort` (`low`, `medium`, `high`, `xhigh`, `max`); a saved Cursor
agent such as `command agent --model example-model --force --trust` can be given one of
those levels in Teams or Change team.

**What a run's Claude Code agents start without.** A run starts a Claude Code agent with
the advisor and your Claude account's connectors off and with skills listed by name only,
so each pass begins with more room. Your own terminals are not affected, and the saved
agent command is not changed. **Settings → Workflows → Defaults → Plugins off for run
agents** adds to that: it lists the Claude Code plugins installed on this machine, the
ones you have on first, each with **Switch off**. A plugin switched off there is left out
of those sessions with its hooks, skills and MCP servers. Nothing is switched off until
you switch one, and **Switch back on** undoes it. A plugin that is already off in your own
Claude Code settings says so, and one that is switched off but no longer installed here
(or installed only on the remote host a run uses) stays listed until you switch it back on. A
change applies the next time a run starts an agent; an agent already running keeps the
plugins it started with. The list applies to every agent whose saved command starts
`claude` or `command claude`, also after `NAME=value` settings of your own (those keep
your environment and get no other switch). An agent whose saved command passes its own
`--settings` cannot take the list: while the list has entries, a run stops at that agent
and says so, until you remove `--settings` from the agent or empty the list.

For a workflow step run by Crew, CodeDeck sends the current exclusions with each
new attempt. Every Claude Code member, including the reporter, uses that list on
each turn, retry and resume. A reused Crew terminal picks up changes on the next
workflow attempt. Standalone Crew sessions, Codex and OpenCode are unaffected.

Select a local Git repository project and click **Run workflow** beside **New task**,
in the strip of Main and the project's tasks above the terminal tabs. Preflight blocks
ineligible projects. **Where to work** offers **New task**, **Open task**,
**Worktree** to search both open tasks and unclaimed worktrees, and **Main**. The dialog opens on the task you are looking at when a run can
start in it, and on a new task otherwise. Type a title for the new
task, or leave it empty: the task is then called after the run's input, and as soon as
a step of the run writes its note CodeDeck asks the CLI chosen under **Settings →
Session naming** for a short title that describes the work, and renames the task. A
title you typed, or one you change with **Rename**, is never replaced. Without a
session-naming CLI, or if it fails, the task keeps the title made from the input; the
failure is in the backend log and the next step note tries again. **Base branch.** A run's new task is cut from the branch Main is on, unless **Settings →
Workflows → Default base branch** names another (for example `develop`); the Run workflow
dialog's **Base branch** field names a different one for that run alone. The task starts from
that branch's latest local commit (nothing is fetched and Main is not switched) and merges back
into it, so **Merge** asks for Main to be on that branch. In a task with several repositories every
repository is cut from the same branch name; one that lacks it refuses the start, naming the
repository, before anything is created. The automatic pull before a run updates the branch Main is
on, not the base branch. A task made with **New task** outside a run still starts from what Main is on.

A new task gets its own copy of the project and the run
starts with Setup, which must leave that copy clean before the workflow's nodes can
begin; uncommitted changes in Main are not in it. A run in an open task or in Main
uses the place as it is: there is no Setup step and no setup agent is needed.

**A todo written in Main and not committed yet.** When the todo a new task's run reads is only in
Main's uncommitted files (you wrote the specification and the todo and want to start on them now),
the Run workflow dialog says so as you type, and **Start** asks whether to move Main's uncommitted
changes into the new task. It lists them. **Move and start** takes every uncommitted change of
that repository's Main (new, changed and deleted files; files Git ignores stay) into the task as its
first commit, "Uncommitted changes moved from Main", and leaves Main clean; the run then starts.
Nothing is pulled first, because the task must start from the commit the changes were made on, and
nothing is pushed: the work, the specification and the todo leave with the task's own branch, by a
merge or a pull request. Main is cleared only once the task holds the changes, and not at all if a
file in Main changed in the meantime. The run did not build that work, so when its Verify step finds
a critical or high defect that the moved commit already has, it does not send it back to Develop: the
run pauses and asks you, and the check's text starts with "Moved from Main:". Fix it, or defer it with
a reason. **Keep them in Main** starts nothing. In a project with
several repositories this is offered for the repository the run starts in. A new task cut from a
base branch that Main is not at cannot take Main's changes, and the start says so.

**Testing is the agents' job.** Setup does more than install: it runs one quick test, starts the
app from the task's copy on free ports and stops it, finds out how a test user signs in and which
emulators, simulators and browsers the machine has, and writes all of it to `environment.md` in
the run notes. What it could not make work is written there too, not asked about. It checks only
as far as the task needs, judged from what you asked for: an app the task does not need running is
not started, and in a task with several repositories one the work does not need is only installed
and recorded as not checked (in doubt, it counts as needed). Setup never boots an emulator or
simulator, it only lists them; the step that needs a device starts it. A wait in Setup is limited to
two minutes, and what does not answer in that time is recorded as not working. Every later
step that may change files is told that the test environment is its own: it starts the app, makes
test data, signs in and uses an emulator itself, keeps `environment.md` right, and asks you for an
environment only after it tried, saying what failed. A run in an open task or in Main has no
Setup, so its first working step writes the file.

Some checks no agent on your machine can do: a physical phone, a real account or recipient,
production. In the built-in workflows the step that agrees the checks (Specify, Scope, Plan,
Clarify) says for each check how an agent will verify it, and lists the rest as **Owner checks**
with what you should do and expect; where that step waits for your approval, you see the list
there and can send it back. Owner checks do not pause the run. The test step verifies what it can
of each, and the last step's note, the one shown under **Changes**, repeats them as your list. A
run can therefore read **Complete** with owner checks still open. If a check turns out to need you
after all, the test step asks once whether it becomes an owner check. A saved workflow takes this
wording when you apply the built-in's update (**Review update** under **Settings → Workflows**);
a copy you edited is left as you wrote it.

**A todo can say which repositories its work touches.** Among its header lines, before the first section, a todo may carry one line:

```
**Repositories**: backend (this todo), mobile-app (docs/todos/tag-pings-phone.md), frontend (minor)
```

`this todo` is the repository the todo lives in. A path is another repository's own todo, for work there that is big enough to be planned on its own. `minor` is a repository the same run may change without a todo of its own. Whoever writes the todo decides, usually the agent that writes the specification; CodeDeck only reads the line. In the Run workflow dialog, for a new task in a project with several repositories, what the line says is filled in for you: **Start in** is the repository that holds the todo, each `minor` repository is ticked under **Repositories**, and each repository with its own todo gets a ticked "Also start a run in…" box. Change any of it; nothing starts before **Start**. Start then starts the run, and one more run in a task of its own for every box left ticked. A repository's own todo is offered only when it is committed there and its path fits the workflow's Progress file; otherwise the box says why. A line CodeDeck cannot read is shown with the reason and nothing is filled in from it. Without the line the dialog still starts where the todo is.

**Runs in a project with several repositories.** The Run workflow dialog adds **Start in**: the
repository whose copy is the run's current directory, where its notes and its progress file are.
For a new task you also tick the other repositories it includes, in the same **Repositories** list
New task shows, where the repository the run starts in is always ticked; Setup prepares each one. For
an open task you choose among the repositories it still has open, and for Main among the
project's repositories (the run then works in that repository's own folder and changes it only).
Every step is told which copies of the task it may change, and where the project's remaining
repositories are so that it can read them and never change them; if one of those must change, the
step asks you. A task takes one unfinished run at a time. When you paste a full path to a todo,
the dialog identifies the matching repository and uses its relative path in the workflow.

**One terminal per agent.** A step opens a tab only when its agent has none yet in that
worktree. Otherwise it goes to the tab where that agent already runs, clears it with
the agent's reset command and sends its own prompt: two nodes that use the same agent
share one tab, and a new run in an existing worktree reuses the tabs an earlier run
left there. Nodes that use different agents get different tabs, because a terminal
holds one agent CLI. Earlier output of a shared tab stays in its scrollback; the
agent's conversation is cleared each time, including anything you typed there yourself.
A step goes back only to a terminal whose shell is still in the run's worktree; one that
is somewhere else (its shell changed folder, or tmux lost the session and a new one of
the same name was opened in the project) is set aside, and the step opens a new terminal
in the worktree.

A CLI that is still clearing or starting can drop a prompt pasted into it, and a CLI can
stop reading input altogether while its screen still shows an idle prompt (Codex has done
so right after the reset command). So while a pass runs, CodeDeck watches its terminal:
when the agent sits idle at a prompt that has not changed for 30 seconds, and has not
asked for anything in that pass, the prompt is taken to be lost and is sent once more.
If that is not taken either, CodeDeck starts the terminal again with a fresh shell in the
same folder (ending the agent and resetting the terminal's modes), starts the agent there
and sends the prompt, with nothing to clear. If the agent started again still takes
nothing, the run fails and says so, instead of showing a step as running that nothing
works on.

A machine that sleeps (a closed lid) in the middle of a step does not count as the agent going quiet: the final-signal idle time starts again when the machine wakes, so the step carries on and is not failed.

The agent-ready, reset-settle, final-signal idle, lost-prompt and stall-warning times described here are defaults. Owners can change them under Settings → Workflows → Defaults → Advanced.

The launch command itself is checked the same way. When the shell in a step's terminal
shows no sign of it for three seconds (its screen has not changed, or the command is
nowhere on it), CodeDeck logs what the terminal and its attachments were doing and
types the command into the terminal once more, directly through tmux. If that does not
arrive either, the run fails, saying the launch command never reached the terminal. An
agent that starts and then exits by itself (Codex does after updating itself) fails the
run as before; **Resume** launches it again.

A run keeps only the terminal it is working in showing status; its other terminals
are muted until their step starts. When the run waits for you, that step's terminal
stays live. When the run is stopped, interrupted, failed or complete, all its
terminals are muted, until **Close run** closes them; one that stays open after
that shows its status again. A change you make with the
eye icon lasts until the run's next state change.

Terminals that were already open in the task when the run started, such as the one you
wrote its specification in, are muted too: the run has taken that work over. They show
their status again after **Close run**. The eye icon shows one again meanwhile, and the
run leaves that choice alone while it works. A terminal you open after the run started
is not muted, and neither are terminals in Main.

A task that an open run is already using, one with no branch checked out, or one
whose files are no longer on disk cannot be chosen. A run never removes the place it
works in. When a run in a task or in Main ends or is stopped, **Close run** closes
the run and the terminals it used, and leaves the task and its files as they are.

When an agent needs something from you it pauses the run. CodeDeck asks every agent
to list its questions, each with the answer it recommends, before it pauses. The task
view shows each question on its own on the waiting step, with the agent's recommendation
already chosen. A question with choices lists them by letter, and the task view shows each as
its own choice with the recommended one chosen. Leave it, or pick **My own answer** and type yours; **Send answers** sends
one numbered answer for all of them, plus anything else you add for the agent. A request
that is not a numbered list is shown as written, with one box to answer in. Your answer is
typed into the agent's terminal for you; answering in the terminal yourself works
too. If the agent did not list its questions, the task view says so and you read its
terminal. A dialog the agent CLI shows (trust, permission, a question form), while starting
or in the middle of a pass, also pauses the run and is answered in the terminal only. The sidebar count for a project turns to the warning colour
while one of its runs waits for you, and the phone gets an "Input requested" push.
For a full-screen CLI, CodeDeck reads only the visible screen. If its question list extends beyond that screen, CodeDeck cannot read the full list and asks you instead.

**Looping a group of nodes.** Set a node's repeat to **Loop back to an earlier node**,
choose that node and a maximum number of rounds. The nodes from there to the looping
node then run in order, round after round: for example Develop → Test with Test
looping back to Develop builds and tests one phase per round. The looping node's agent
decides: when it reports work left the loop runs again, when it reports COMPLETE the
run moves on to the next node. Each node keeps the terminal tab of its agent across rounds; the
agent's context is cleared with the reset command before each new round. At the
maximum number of rounds the run pauses and **Continue** moves past the loop; the
step then reads "Stopped at its limit; you continued". Loops
cannot share a node, and the first node cannot loop.

When the loop's closing step reports work left, CodeDeck checks the number of ticked tasks in
the run's Progress file or its own `plan.md`. After two consecutive rounds without a new ticked
task, it stops before starting the next round and marks the run as waiting for you. **Resume**
gives the loop two more rounds to make progress. A run without a readable progress source is
not guarded.

**Rounds per phase.** A loop can also set **Rounds per phase (optional)**, 1 to 10. Each phase of
the run's plan (its Progress file or `plan.md`) then gets that many rounds, and the maximum becomes
the **Overall ceiling** for the whole loop. A phase counts from the round after the one that
finished the phase before it. When a phase has used its rounds, the run pauses and says so
("Test paused: Phase 2 used its 3 rounds."). **Run 3 more rounds** gives that phase its rounds
again, and **Stop with work remaining** ends the run. At the overall ceiling the run pauses as
before, and Continue gives one more round. While a phase budget applies, the two-rounds-without-a-
new-tick guard is off. A loop whose plan is missing, has no `## Phase` sections or cannot be read
counts only its overall rounds, and its step says why ("no phased plan, so no phase budget"). The
step rail reads "round 2 of 3 in Phase 2 · 10 of 40 overall".

**Let agents decide.** Tick this on a workflow to keep its runs going without you.
Each agent is told to go with the option it would recommend instead of asking, and to
write the decision down. If an agent pauses anyway and lists its questions, CodeDeck
answers "Proceed with your recommendations." for it and the run carries on. The task
view marks such a run **agents decide** with a count; open **Decisions** on a step
to read what was asked and answered there. You are still asked when a planning or building
agent pauses without listing what it needs or asks again in the same pass, when the Setup
step asks, and for a dialog an agent shows while starting. A step that reviews or tests is
answered whether this is ticked or not. With this on, an agent's
own choice is acted on before you see it: agents that skip permission prompts will
build, commit and push on those choices.

The task view shows steps, passes, loop rounds and the available controls. **Stop** stops
automation; the agent may still be working. **Resume** starts the current step again
in its own terminal: it waits for the agent there to reach its prompt, clears it with the
agent's reset command and sends the prompt again. If the agent has exited there, it is
started again in the same tab. A new tab is opened only when that terminal was closed.
In the task view, select the step and open **Audit timeline** to see what each recorded
**Resume** followed, including the stop reason and event detail when available.
When the whole tmux server dies, taking every terminal with it, a run does this by itself
in a new tab, once. If the server dies again before the agent finishes a pass, the run stays
stopped: something it starts may be the cause.
A step that repeats until COMPLETE pauses at its pass limit. Over a todo with phases the
limit follows the todo: two passes for each phase still open when the step is prompted,
never fewer than the workflow's saved number and never more than 100. Such a step stops as **Stopped: no progress** once as many passes in a row
tick no task as Settings → Workflows → Defaults allows rounds without progress (2 at first);
**Resume** starts it again. At the pass limit, **Continue** advances to the next
step. Runs survive browser disconnects. A backend restart marks active runs
**interrupted**, ready for an explicit Resume. The sidebar counts each project's
runs that are not finished. The count turns to the warning colour while any of them
cannot go on without you: one that waits for an answer, an approval or a decision at its
limit, and one that is interrupted, failed, stopped for lack of progress or stopped
because its terminal was closed. The strip of tasks above the terminals says how each
task's run stands in a word (running, needs your input, complete, failed, …).

When a run completes, it stays in view on its task as **Complete**, with its steps and
notes, and its task stays, with the work on the task's branch: commit, merge, open a
pull request or close it as described under **Tasks**.

**Close run** takes the run off the screen and closes the terminals it used: the one
each step worked in, and any a step had before. It is offered for a run that is
complete, stopped, failed or interrupted; an agent still working in one of those
terminals is stopped with it. A terminal you opened in the task yourself stays, and so
does one that another run still on screen uses. A terminal that is already gone is
skipped. The toast says how many were closed; one that could not be closed is named
and keeps its tab, which you can close by hand. The work itself is untouched: it is in
the task's files and on its branch.

Starting another run in the same task, or finishing the task, closes the run too.
Starting another run leaves the earlier run's terminals open, because the new run
goes on in the tabs its agents already have there; finishing the task closes all of
the task's terminals. These pipelines use local projects; remote
projects are ineligible.

### Role evals

Open **Settings → Workflows → Evals** to create a case from a local project's Git commit.
Give it a role, a prompt and checks, and provide a reference solution for Developer
and Reviewer cases. **Validate** checks the starting state and, when supplied, the
solution. A case becomes ready when validation passes at its current revision.
The **Make an eval case…** action on a finished Develop, Review or Test step fills in
a draft you can edit before saving.

With three ready cases for a role, choose **Evaluate** for a saved preset agent and
select an effort. You can also choose several roles under **Settings → Agents**.
CodeDeck uses the workflow run engine to score each case, with up to three runs per
case and early stopping when two agree. Open a run in Evals to see its checks,
signal, and read-only terminal and notes. The team editor shows the qualification
for the selected role, agent and effort, and you can still assign any agent.

Case snapshots, files and eval runs stay local and private. Workflow packages,
workflow exports and the Project Assistant's tools exclude them.

## Session naming

Add an agent under **Settings → Agents**, then choose it under **Settings → Session naming**.
An optional reasoning effort overrides that provider's CLI default. Agents with custom
launch commands cannot be used for naming because CodeDeck cannot run them headlessly.
The agent's saved launch command is never executed for naming: CodeDeck extracts its
provider and model, runs a fixed read-only or tool-disabled headless command in a
temporary directory, and asks for `{"title":"Short title"}`. A blank agent model
uses the CLI's default. The CLI must already be installed and signed in on the
machine running CodeDeck. Changes apply after saving; existing titles stay unchanged.

Claude Code, Codex, Cursor, Antigravity and Muse have headless naming commands.
If the CLI rejects the selected model, the title fails visibly so the owner can
choose another agent. A legacy provider/model selection moves to the matching
agent only when exactly one exists; otherwise the owner must choose an agent.
Legacy Conduit connection settings remain unset for naming.

After a submitted task starts running, CodeDeck sends a bounded terminal excerpt to
the selected local CLI for a short title. This works through the shared local/remote terminal activity
interface. Naming runs independently of terminal input, output, and navigation. Empty Enter presses do not arm naming. Startup
banners alone can return insufficient context and wait for another submission.

Use the pencil beside a pane's name to rename it. Manual titles take precedence over
pending generation. Failed naming retains the current label, shows the reason, and retries automatically every
10 seconds for up to one minute after the first failure. Each retry captures fresh terminal
context. After that window, **Retry naming** or a new task submission starts a fresh attempt.
Titles persist across reloads; a split tab uses its first pane's title. Hover a label to
see the original session ID. Existing sessions are eligible on their next submitted task;
there is no retrospective bulk naming.

CodeDeck bounds naming excerpts to 12,000 characters and does not persist them.
The configured CLI and its provider have their own retention policies. Naming runs
from a temporary directory, with a 65-second process timeout and a 1 MiB output limit.
The CLI runs on the CodeDeck server, including when the terminal itself is remote.

## Terminal Resilience

CodeDeck includes built-in resilience features for debugging and recovering misbehaving panes:

- **Debug inspector** — click the bug icon on any pane to see health status, lifecycle timeline, and diagnostics
- **Recovery actions** — Reconnect, Resync (transport catch-up without teardown), and Redraw (force repaint)
- **Truthful reconnects** — every attach/reconnect clears stale browser history and reseeds from a fresh tmux snapshot of the recent 10,000-line window
- **Visibility-aware recovery** — returning to a backgrounded tab automatically resizes, resyncs, and catches up missed live output
- **Replay buffer** — bounded per-session output buffer is transport-only catch-up, not the preserved-history authority
- **Heartbeat & stall detection** — detects stale views (throttled, paint lag) and surfaces the reason

### Terminal Runtime

CodeDeck requires `tmux` for all terminal sessions. If `tmux` is missing, the UI blocks terminal creation and prompts you to install it instead of silently downgrading durability.

```bash
# Supported terminal runtime contract
CODEDECK_TERMINAL_RUNTIME=tmux ./server.sh start
```

Legacy non-`tmux` runtime values are ignored; the backend still enforces tmux-required terminals.

### Prevent macOS Sleep

Set `CODEDECK_CAFFEINATE=1` to wrap the server under `caffeinate -i`, preventing idle sleep.

## Config

Projects and settings are stored in SQLite at `~/.codedeck.db`:

- `defaultPath` — starting directory for the project picker
- `editorCommand` — command for opening files (defaults to `code -r`)

The terminal driver's defaults and records are in tables of their own in the same file; see **Terminal driver**.

## Architecture

```
Browser (React + xterm.js)
  ↕ WebSocket (terminal I/O)
  ↕ REST (projects, files, sessions, health)
Node.js server (Express + node-pty)
  ↕ PTY pool (one per terminal pane)
  ↕ SQLite (project config)
  ↕ fs (file tree reads)
  ↕ child_process (open files in editor)
```

See [docs/steering/](docs/steering/) for detailed architecture, tech stack, and project structure.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and guidelines.

## License

[MIT](LICENSE)
