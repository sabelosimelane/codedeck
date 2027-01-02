# codedeck-crew

Several agents build one phase together, with no lead, after the
[SMAT paper](https://arxiv.org/html/2612.34628v1); §1.4 of the spec says where Crew differs. CodeDeck
sees a crew as one agent: it pastes a step's prompt into the coordinator pane and reads its screen,
the changed files, the note and the signal.
In automatic Develop, each worker runs in a separate tmux pane inside that same CodeDeck tab.

**A member runs with its CLI's skip-permissions flag, so it has your own access to this machine.**
Separate worktrees keep their files apart. They are not a permission boundary.

## What you need

- Node 22 or later, Git, and `npm install` at the repository root
- tmux for interactive automatic development
- Sign in to each CLI in your profile (`claude`, `codex`, `opencode`, `agy`, `cursor-agent` or `grok`)
- Docker with Compose 2.24.4 or later, only when `crew.json` has `services`

A crew works only in a **linked** Git worktree (`git worktree add`), such as a CodeDeck task.

In **Settings → Agents → Crew**, choose **Antigravity (agy)** for `agy`,
**Cursor (native)** for the original `cursor-agent`, or **Grok Build** for `grok`.
If `cursor-agent --help` shows Grok Build, select **Grok Build**. Crew checks
the executable before sending work to native Cursor and never switches providers
on your behalf. The corresponding profile IDs are `agy`, `cursor` and `grok`.
For native Cursor, choose a model variant and leave `effort` set to `null`.

## Set up

### 1. A profile: who is in the crew

```bash
node crew/bin/codedeck-crew.mjs init-profile
```

This creates a global profile in `~/.codedeck-crew/crew.db` and prints its launch command. Existing
settings stay intact. On first use, Crew imports and validates a legacy `profiles.json` if present.
Later changes go through **Settings → Agents → Crew**. Editing the old file has no effect.
**New profile** there copies the selected profile under a new name; **Save crew** stores it. To use
it for every run, end the command of your saved Crew agent in `run --profile <name>`. For one run,
choose it in **Run workflow**.

```json
{
  "version": 1,
  "profiles": {
    "standard": {
      "staffing": "fixed",
      "members": [
        { "name": "builder", "provider": "claude", "model": "opus", "effort": "high", "count": 2 },
        { "name": "second", "provider": "codex", "model": "gpt-6-sol", "effort": "medium", "count": 1 }
      ],
      "reporter": "builder",
      "skipPermissions": true,
      "limits": { "active": 3, "total": 3, "minutes": 240, "turnMinutes": 45, "turnsPerPiece": 8, "tokens": null }
    }
  }
}
```

- `staffing`: `fixed` adds a member when more pieces can be built side by side than members are free.
  In automatic Develop, `self` lets agents plan the split. The scheduler assigns a developer
  to each independent ready piece up to the configured limits, reusing free members before
  adding more in the order of the list, from [whoever starts](#who-starts-a-run). The list repeats and `count` is ignored. Developers use disjoint files.
  In a plan, `depends_on` lists pieces that must merge before development can start.
  Use `merge_after` when the developer can work from an agreed interface and only the
  final checks and merge need the implementation. For example, a browser test with
  `"depends_on": [], "merge_after": ["ui"]` starts alongside the UI. The developer
  commits the failing test locally and ends the turn, keeping the claim. Crew resumes
  the developer to update, check and finish when the UI merges. A one-turn budget
  requires waiting until the prerequisite merges. Crew preserves capacity and file
  access for prerequisites. Both lists use plan keys in `crew plan add` and piece IDs
  in `crew piece add` and `crew piece amend` (`--depends-on` and `--merge-after`).
  Existing plans retain their original start dependencies until explicitly amended.
  In manual `self` runs, one member starts and members can `recruit`, `wake` and `retire` each other.
  In automatic Develop any developer can `wake` another; the scheduler does the rest.
- `reporter`: who checks the result and writes the note. Either the name of an entry, or an agent of its own as
  `{"provider":"claude","model":"sonnet","effort":"low"}` (`effort` may be `null`). Its CLI has to be installed too.
- `limits.active` members work at once; `limits.total` are ever started in a round (in an
  Adaptive round, up to two that failed to start are replaced without counting); `minutes` and
  `tokens` bound a round, and you are asked before it goes further; `turnMinutes` bounds one turn;
  `turnsPerPiece` bounds one piece. `tokens: null` sets no token limit.

Every field is checked and every problem is reported at once.

#### Who starts a run

The agents of a profile take turns. Everyone starts one run in random order. Then the next rotation begins, in a new random order, and whoever started last is not first in it. The place in the list decides nothing.

- The starter gets the first place and the others follow in the order of the list, going round. In an adaptive round and in a manual `self` run it begins alone. Automatic development begins with it and those after it.
- An agent is its provider, model and effort. One given another effort or model waits for a turn of its own. The same agent under two names, or with a `count` above 1, has one turn.
- All rounds and crew runs for one workflow run keep the agent that started it, and use one turn. If that agent is no longer in the profile, another one's turn is used. In a terminal that is reused for another workflow run, the next one starts.
- Each profile has turns of its own. The terminal says who starts and why, and `crew.db` keeps a `starter` event for each start.

`codedeck-crew starters '{"profile":"standard","rotations":10}'` prints as JSON who may start next, and the runs that each agent started in the last 10 rotations. CodeDeck reads it to show [how each agent does](../docs/workflow-performance.md#agents-that-take-turns-to-start).

### 2. Enable automatic development in CodeDeck

In **Settings → Agents**, save one Crew agent with the custom launch command from `init-profile`.
Use the name of your chosen profile and set the reset command to `/clear`.

```
node /absolute/path/to/crew/bin/codedeck-crew.mjs run --profile standard
```

When Crew is enabled, new and resumed runs assign **Develop** and every step with the
**Developer** role to that agent. This takes precedence over team and individual assignments.
Other roles keep their assignments. **Change team** previews what **Resume** will use,
including for runs originally started with a solo developer.

Save one Crew command on the CodeDeck machine. Choose the host that holds the repository.
For managed remote development, CodeDeck sends Crew over the saved SSH connection for
repository checks, terminal starts and run activity. It passes the chosen profile to the
terminal. The remote host needs no separate Crew installation, matching path or saved profile.

The host needs Git, tmux, Node with built-in SQLite transaction support (tested with
Node 22.22), the selected agent CLIs and the project's tools. Preview runs checks under
your remote account. CodeDeck releases the temporary tmux buffer after startup.
Worktrees, helper scripts and run records live on the selected host. Resume can reuse
a running terminal there.

Automatic Develop requires at least two developers. Set the active and total limits to at least
two and, for fixed staffing, provide at least two slots. One member plans the split, then
developers build concurrently in independent worktrees. Even one task can have separate
server and client assignments. Each developer must commit changes. Reviews belong to Verify.

CodeDeck shows active developers side by side in their own terminals. **Show coordinator**
returns to the original terminal layout, including manual splits. **Show developers** switches
back. Worker terminals close when their turns end. Planning, dependent work, checks and
reporting can have fewer active terminals.

To use a solo developer for one run, clear **Use Crew** in **Run workflow** or, while stopped,
in **Change team**. If Crew was already assigned, select another agent or team. For a stopped
run, choose **Apply to run** to save the change. The choice stays with the run across retries
and repeat rounds. Recheck **Use Crew** and apply to opt back in.

With more than one saved profile, **Run workflow** asks **Who builds it?** and lists each profile with its
agents. It starts on the one the Crew agent's command names. Another choice counts for that run only, and the
run keeps it on Resume. The Adaptive Workflow takes only profiles in which the agents decide. In place of a
team it asks **Who checks it?**: the one agent that verifies the work. It starts on the Tester of the team
whose Developer is the Crew agent, or else of the first team that has a Tester.

### 3. Check repository readiness

CodeDeck adds `--auto-checks` to the launch command. The Crew program discovers commands from
the repository at preview, launch and the beginning of each round. No project settings file is needed.
Run `codedeck-crew checks --worktree /path/to/checkout` to test discovery without running the checks.

For a new Adaptive task, Preview and Start inspect the selected commit. After creation, CodeDeck
checks the actual task files again. To inspect a commit directly, add `--base HEAD` or
`--base refs/heads/<branch>`. Uncommitted changes in Main stay out of a new task.

- Discovery finds npm test and check scripts, plus build scripts for the combined result. It accepts
  literal workspace directories and single-level patterns such as `apps/*` and `packages/*`.
  Declared Vitest runners with a config file are supported.
- Maven and Gradle projects use their wrappers. A Makefile can supply a `test` target.
- For Python projects with `uv.lock`, discovery selects `uv run --locked pytest` when
  `pyproject.toml` declares pytest directly in project dependencies or in an enabled
  default `dev` group. A pytest configuration section or optional extra alone is insufficient.
  Preview reads metadata only. The checkout needs uv when the checks run.
- For a new Git project containing only documentation and project instructions, a linked
  delivery can start with one setup turn. The first developer creates the smallest working
  scaffold and a test. Crew checks in a disposable copy that changing the assertion makes
  the test fail, then restores it and runs the project checks. Development begins only after
  those checks pass. Preview identifies this case with `bootstrap: true` and changes no files.
- Existing applications and diagnosis runs still need a supported check before launch.
  Workspace globs require a different layout or support in the discovery code.

### Who runs the tests

In a CodeDeck workflow, each developer runs focused tests for their piece, including repairs.
Confirm the failure before changing the code. Rerun the focused tests after resolving a conflict.
If no safe target exists, ask the owner.

In Adaptive, use `crew test` for a focused check. Then submit with `crew finish --summary "Prevent double submission"`.
Crew checks Git status and verifies the current claim's checks against the merged inputs. It reruns stale
checks, records the targets and results on the board, and adds the claim reference and pass count to the
summary. Checks used for an accepted investigation stay with its evidence. Request the check
again to use it for delivery. A manual report cannot override a failed delivery check.
Verified repair cases count automatically too.
The repair still needs its original failing evidence.

For tests outside Crew, submit a passing result with the piece, for example

```sh
crew finish --summary "Prevent double submission" --tested "node --test test/login.test.js | 4 passed"
```

Use one line of up to 1,000 characters with the command and `passed` or `N passed` for a positive
count. Omit sensitive values. The combined piece summary has a 4,000-character limit. Crew records
the developer's report and never executes its text. The reporter passes this evidence to Verify.
Crew refuses `crew check` and skips repository-wide checks and builds on merge and at round end.
The workflow verifier independently runs the full suites, required checks and builds for changed
repositories at final acceptance. Use a workflow with a verifier for that coverage.

For a fast check before a workflow merge, a repository can define an npm script named
`crew:changed` at its root. Automatic discovery records that opt-in when the round starts.
With a manually configured project, `checks.changed: true` enables the same hook. Crew runs
only this script, with npm pre/post hooks disabled, after updating the member's checkout.
`CREW_INTEGRATION` gives the exact base commit to compare with `HEAD`. Keep the script scoped
to that diff. CodeDeck checks B3 on the changed application files and returns violations to
the developer before integration. Verify still runs the complete boundary check.

Standalone Crew runs retain comprehensive checks on each piece and the combined result, including
when using `--auto-checks`. To run a standalone round, use `codedeck-crew run --profile standard --auto-checks --brief brief.md`.
It exits 0 when work is complete, 3 when work remains, 4 when a question needs an answer and 1 on failure.

### One member first: `--policy` and `--intent`

`codedeck-crew run --profile standard --auto-checks --policy adaptive-v2 --intent deliver` starts [the agent whose turn it is](#who-starts-a-run). CodeDeck pins this policy on new [Adaptive workflow](../docs/steering/product.md#adaptive-workflow) runs. Resuming an earlier run keeps its saved policy.

- Both options are needed together, with `--auto-checks`. The policy is `adaptive-v2` or `adaptive-v1`, and the intent is `deliver` or `diagnose`.
- The profile must use self staffing. For a local workflow, edit the selected profile under **Settings → Agents** and choose **Save crew**. The next round uses the saved members and reporter. The workflow keeps its original resource limits.
- To apply a change to an unfinished round, choose **Stop** then **Resume**. CodeDeck waits for active work to finish. When Crew is waiting only for quota, Resume can deliver the new brief immediately. A replacement keeps the worktree and its claims and starts a fresh conversation. Saving alone never switches an active turn.
- A remote terminal receives its profile at launch. Local edits are available to that terminal on a fresh launch.
- A provider at its usage limit sits out until the announced reset, or for 30 minutes if no reset was supplied. It rests for at least a minute, also when the announced reset is already due. The limit follows the crew run across answers, restarts and rounds. A reset that the CLI announced holds for every Adaptive run on this machine; without one, only for the run that met it. `codedeck-crew limits` lists the shared limits, and `codedeck-crew limits --clear <provider>` removes one for new runs, for example after you switched accounts. A run that met the limit itself still waits. A colleague takes over unfinished work, or the first eligible agent in the profile joins within `limits.total`. If no one can take over, the crew waits for a reset. The reporter also uses an eligible provider.
- The brief must hold a line `OBLIGATIONS .codedeck/runs/<run>/obligations.json sha256=<digest>`. The scope is the first open phase of the progress file named there, or else one unit per item. When the file has `phases`, only those phases count. A file that does not match its digest is refused.
- The member splits and builds in the same turn, claims its pieces in the order of the plan, and holds one at a time.
- For v2 delivery with room for peers, assign specific files and separate shared wiring. Contract tests or fixtures can often start before integration. If a multi-unit phase has no holds and the first claim leaves no eligible peer, the planner must explain the blocking prerequisite in `serialReason` (1–500 characters at the top level of the plan). Crew records this as `serial_plan`. If a peer can start, submit staffing instead. A resumed builder can narrow its own and open pieces with `crew piece amend` before adding independent work and submitting estimates.
- `crew recruit --config <name> --reason <text> --piece <id> --handoff <text> --estimate '<json>'` asks for a peer for one open piece. Crew decides: it wakes a free peer, starts a new one, or keeps the assignment and says why. The piece is reserved for the peer at once, and its first message names the output and the stop condition of the estimate. Sending the same request again gives the same decision and starts nothing. When the reservation has ended since, `next` says so and how the piece stands.
- With v2 and room for another member, `crew plan add --file <json>` must include one `staffing` entry per independent piece left ready after the first claim. Each entry names the plan key in `piece`, a profile `config`, a `reason`, a `handoff` and either an `estimate` or `abstain: true`. Estimate durations use board IDs in plan order after the split ID. An abstention records `keep / no_basis`.
- The coordinator evaluates these entries as the first builder works. It can reserve work for an idle peer or start a new member when the estimated finish improves after overhead and the profile, paths and dependencies permit it. A `depends_on` prerequisite blocks development. With v2, `merge_after` lets a reserved peer build early and still requires the earlier merge before finishing.
- In `crew status`, `staffing.ready` lists opportunities, `staffing.decisions` gives the latest service decisions and `staffing.merged` gives timing for each merged piece. From the last claim to merge, `elapsedMs` includes pauses and `activeMs` counts only the claimant's turns. Use `activeMs` for comparable work. Skip a null value because no active time was measured. Update an estimate during the turn with `crew estimate --file <json>`, using a single entry with a board ID in place of the plan key. The coordinator logs the decision, reason code and projected gain when available.
- Before estimating or abstaining, check `staffing.priorMerged` when present. It lists up to 12 recent builds from earlier rounds on this board in the same workflow, newest merge first. Each entry has a piece ID, round, title and the same two timing fields. Cite the piece and its measured `activeMs` only when the work is comparable. Only unfinished pieces in the current round belong in `estimate.work`.
- `crew piece add` for work that shares a unit and a path with an open or claimed piece adds it to that piece, with its units and paths named. The piece keeps its own paths: `crew piece amend` adds others.
- With `diagnose`, a piece is finished without a change. A changed file is refused by name.

Without these options, automatic development still needs two members.

### Investigations, stops and shared checks

These commands exist in adaptive rounds only.

- `crew investigate --file <hypothesis.json>` proposes a cause as read-only work: `cause` (`key`, `claim`), `symptoms` (`T1` or `T1.slug`), `prediction`, `probe` and `control` (each `file` and test `name`), `falsifier`, `stop`, `purpose` (`cause` or `control`), `paths` and `separate` (`null`, or the hypothesis it differs from and the prerequisite that makes it distinct). It locks no file and merges nothing. A second proposal of the same explanation gets the first one and adds nothing. It is refused in a round with declared repair issues.
- `crew test --file <check.json>` runs one focused test: `runner` (`node`, `vitest` or `pytest`), `cwd`, `file`, `name`, `risk`, `purpose` (`focused` or `repeat`), `reason` (for a repeat) and `reads`. An equal check already running is shared, and a passing receipt is used again only while its inputs still match; the reply says `executed`, `reused`, `attached` or `stale`, and what changed. Only a reply with `"credited": true` counts. Output of a check that did not pass is kept in `~/.codedeck-crew/runs/<run>/checks/`. A check is ended after 5 minutes. Final, independent and held-out checks belong to the workflow verifier.
- `crew evidence --file <evidence.json>` publishes what was found: `hypothesis`, `relation`, `explains`, `basis`, `observation` and `paths`. Only a contrast of the failing probe and the passing control on the same inputs, or a conclusive trace, settles a cause. A correlation or an assertion is kept and settles nothing.
- A confirmed cause cancels at once, in one transaction, the work that has nothing left to explain and what is built on it. A control and a hypothesis with another open symptom go on. A member at work on cancelled work has its turn ended; it gets no other until the end is confirmed, and its unmerged work is kept. A turn that has not ended after 15 seconds is reported as unconfirmed and blocks only that member; the others go on. A later contradiction reopens only what has an open symptom again.
- `crew conclude --result refuted|inconclusive --reason <text>` closes the investigation you hold, after you published evidence for it.
- `crew piece add ... --assumes H2` marks a fix that only makes sense if `H2` is true, so that it is cancelled with it.

### Decisions of the owner

When the obligations file has `"decisions":"owner-v1"`, every question names what it is about. Without that field `crew ask-owner` works as before and refuses the flags below.

```sh
crew ask-owner --kind behaviour --targets R1 --dependants R2 --question "Keep or remove old exports?" \
  --recommended "Keep them" --option "Keep them" --option "Remove them" --evidence "docs/exports.md names no period"
```

- `--kind` is `intake`, `behaviour`, `acceptance`, `permission`, `conflict` or `expansion` for a decision of the owner, or `technical`. `--targets` names the items it decides and `--dependants` those that follow from it. An intake question may name `request`.
- A technical question needs one reason why it may be settled without the owner: `--rule-path`, `--rule-line` and `--rule-quote`, or `--undo "<how to reverse it>"`. The other kinds take none, and `--recommended` is optional for them.
- The same question about the same items gives the open question again, in whatever order the items are named. With other dependants, options, recommendation or basis it is refused: change your own with `--revises`. The same words about other items are another question.
- `--revises Q3` changes your own open question. An answer to the earlier version is then refused.
- Never ask for access, or for leave to delete, share or change something that is kept, inside a technical question. To delete a piece of code is technical. No text answers such a question, and it stays open until a new brief supersedes it. Ask for the permission in a question of its own.
- Text typed at the prompt never answers a decision of the owner. The answer comes through `codedeck-crew recovery-answer`, bound to one question and version, and is applied once. It has to name `questionSeq`, the `seq` of the `owner_question` record it is about; without it, or with an older one, nothing changes. An answer to a blocked repair has no `questionSeq`. It reaches the member that asked, grants no access and uses no repair attempt.

### Repairs that fail again

An adaptive round that builds (`--intent deliver`) keeps a ledger with one chain per broken product rule. The rule keeps its number (`R1`), cases and used attempts when the work gets another name, file, check or member. Rounds without an Adaptive policy have no ledger and keep their own rules.

| Stage | Who | What is needed |
|---|---|---|
| `repair` | The member that merged the work, or one replacement when that member is gone | The recorded cases, a neighbouring case and a passing control |
| `redesign` | The same member, or its replacement | `crew diagnose`, with a changed approach |
| `specialist` | One member with no earlier work on the rule and a new conversation. Crew picks it; no member can recruit or wake it | `crew diagnose` of its own |
| hold | The owner | One question. An answer allows one more attempt (stage `owner`); if that fails, the question comes back |

An attempt counts as used when Verify's retest fails, the member gives it up, its piece is taken back after all its turns, or the rule breaks again inside the round after the merge. The same evidence counts once. A failed member, a restart, a repeated brief and a refused place use nothing.

- `crew diagnose --file <diagnosis.json>` records `rule`, `missed`, `approach`, `why`, `callers` and `regressions` (`case` and `test`, one for every recorded case). An approach that was tried before is refused, and a later attempt cannot be finished without a diagnosis. When another case turns up after it, `crew finish` names that case and is refused until the diagnosis is recorded again with a regression for it. The approach may stay the same, and no attempt is used.
- `crew unable --file <unable.json>` gives an attempt up with a `reason` and `evidence`. `crew release` is refused for it.
- `crew reconcile --file <reconcile.json>` settles a rule that shares only some failing cases with a known one: `rule`, `sameAs` (the known rule, or `null`) and `reason`. Its piece cannot be finished before that.

A hold stops the pieces of its rule and everything that depends on them. The other pieces are built and merged. Only when nothing else can go on does the crew ask at its prompt, with a text that starts with `Repair blocked`. An answer that only accepts, such as "yes", is asked again. When the specialist needs a place above `limits.total`, the crew asks for one more place first; a yes adds one place and changes nothing else.

### Standalone runs with custom services

For a standalone run without `--auto-checks`, the CLI reads `crew.json`. This is the explicit mode
for manually configured services, ports and shared files. Automatic development does not load these
overrides.

At the repository root, tracked by Git. Its commands are trusted as the project's own scripts are.

```json
{
  "version": 1,
  "setup": ["npm ci"],
  "copy": [".env.local"],
  "ports": ["APP_PORT"],
  "env": { "DATABASE_URL": "postgres://app:app@127.0.0.1:${services.db.5432}/app" },
  "services": { "compose": "compose.yml", "include": ["db"], "memoryMb": 512, "init": ["npm run db:migrate"] },
  "checks": { "piece": ["npm test"], "final": ["npm run test:integration"] },
  "sharedPaths": ["package.json"],
  "knownPortUses": []
}
```

Only `version` and `checks.piece` are required.

- `setup` runs once in each new member worktree. `copy` lists files Git ignores that a member needs.
  On macOS, when the only setup command is `npm ci --no-audit --no-fund`, Crew uses
  `/usr/bin/python3` and APFS to share disk blocks with the first builder after each fresh install.
  Every member still needs temporary space for its own install, so npm installs run one at a time and need
  2 GiB free; any other worktree needs 512 MiB. Crew checks the root manifest and
  lockfile, then compares the cloned bytes and permissions before replacing any new file of at
  least 4 KiB under `node_modules`. Each member keeps its own writable files. This applies only
  during preparation. Existing ready worktrees are never rewritten.
- `ports` names variables that each get a free port from 20000 to 29999. `env` values may refer to
  them as `${ports.NAME}` and to a published service port as `${services.<service>.<port>}`.
- `services.init` runs each time services come up, so those commands must be repeatable.
- `checks.piece` must pass before a piece is merged; `checks.final` (or `piece`) once all are merged.
- `sharedPaths` are files several pieces may change at the same time.

A crew refuses to start when members could end up sharing a service: host networking, external or
fixed volume and network names, absolute binds, too little memory, or a tracked file that holds a
published host port. List a file in `knownPortUses` (`path`, `reason`) when that use is safe.

### When an edit counts

Crew validates the profile and checks at the beginning of each round. A round keeps its own
snapshot, so changes during work take effect in the next round. Under `fixed` a member takes the profile entry of its place
(`m1` the first slot of `members` with their counts, and so on), so an edited `count` can change what
a member runs; under `self` it keeps the entry of its name. Members that a lowered `active` or
`count` leaves no room for sit the round out.

## While it works

In another terminal, in the run worktree:

```bash
node crew/bin/codedeck-crew.mjs board    # units, pieces, members, notes, open questions
node crew/bin/codedeck-crew.mjs limits   # usage limits all runs share (--clear <provider>)
node crew/bin/codedeck-crew.mjs stats    # time, turns, tokens and cost by member (--json)
```

The work arrives in the run worktree **uncommitted**, and the branch does not move. Logs of each turn
are under `~/.codedeck-crew/runs/<run>/members/<member>/`.

- **Merging.** `crew finish` merges the others' work into the developer's worktree and checks file
  ownership. The developer resolves conflicts in the named files. Standalone runs also execute
  the project checks on the combined work.
- **Failed standalone checks.** The developer gets the failing tests by name, the last 100 lines, and the file with
  the whole output, under `~/.codedeck-crew/runs/<run>/checks/`.
- **Messages.** `crew say <member>` or `crew wake <member>` gives a waiting developer a turn. A message
  to `all` is read with the next turn. After two turns that changed nothing, messages wake nobody until
  something changes.

## Stopping

CodeDeck's **Stop** does not reach an agent's terminal: it only ends CodeDeck's waiting. To stop the
crew itself:

- **Ctrl-C** ends every turn and keeps the work. The next prompt continues the round.
- **Ctrl-C at the prompt, or closing the terminal**, also takes services down and ends the program.
  After a reported round it cleans the run up in a process of its own, which goes on after the terminal
  is gone. Its result is in `~/.codedeck-crew/runs/<run>/clean.log`.

A crew that was killed outright is recovered by the next start in the same worktree.

## Cleaning up

```bash
node crew/bin/codedeck-crew.mjs clean [--worktree <path> | --run <id>]
node crew/bin/codedeck-crew.mjs clean --forget-kept   # lists kept work and asks before deleting it
node crew/bin/codedeck-crew.mjs prune                 # runs whose worktree is gone, stray cdcrew-* projects
```

Work that was never merged is kept under `refs/codedeck-crew/<run>/kept/` and listed. A worktree is
never removed by force.

`services up|env|status|down [--worktree <path>]` gives any worktree its own database and ports
without a crew.

## Comparing with one agent

Run the same phase with **Use Crew** cleared, then with your crew. Compare `stats` (time, tokens, cost) and the number of Verify
rounds in CodeDeck's run history. A starting rule over three real phases: keep the crew if in at
least two it takes at most 60% of the time, at most 1.5 times the tokens, and at most one Verify
round more.

## Known limits

- A project whose tests hold a port in code must change them, or accept the risk in `knownPortUses`.
- A merge that passes its checks can still be wrong. Verify remains the judge.
- OpenCode moves a shell command to the background after 2 minutes unless the agent asks for longer
  (10 at most), so a `crew finish` with slow checks can return before the merge is done.
  If the turn ends first, Crew parks that developer until the queue accepts or refuses the piece.
  Other developers can continue independent work.
- A process that leaves its process group is not ended by the crew.

## Turn activity

`codedeck-crew activity '{"workflowRunId":"<uuid>","afterSeq":0,"size":100}'` prints one page (`size` 1 to 100) of the member turns of a workflow run, across its boards, without writing anything. `afterSeq` is the `throughSeq` of the page before. A turn appears when it opens and again when it closes (the `turn_closed` board event), with hashed session keys. A turn ended by a build without this event has no closing row, and CodeDeck reports it as a gap.

## Staffing decisions

`codedeck-crew staffing '{"workflowRunId":"<uuid>","afterSeq":0,"size":100}'` prints one page (`size` 1 to 100) of the staffing decisions of a workflow run's adaptive rounds, across its boards, without writing anything. `afterSeq` is the `throughSeq` of the page before. A decision appears as `decided`, with the estimate and the projected times. One that recruited or woke a peer appears again as `observed`, with the result `merged`, `released` or `start_failed`. Requests outside a workflow run are not listed.

The estimate is one JSON object, with times in milliseconds:

| Field | Meaning |
|---|---|
| `basis` | `{kind, evidence}`: `comparable` or `judgement` with one line of evidence, or `unknown` with `null`, which never adds a peer |
| `work` | `{piece, ms}` for every unfinished piece |
| `startupMs`, `briefingMs`, `integrationMs`, `verificationMs` | What the peer costs beside its work |
| `exclusive` | `{resource, pieces}` for pieces that cannot run at the same time, or an empty list |
| `output`, `stop` | What the peer delivers, and when it stops |

## Investigation and check records

`codedeck-crew reuse '{"workflowRunId":"<uuid>","afterSeq":0,"size":100}'` prints one page (`size` 1 to 100) of the hypotheses, evidence, stops, cancelled pieces and focused checks of a workflow run's adaptive rounds, in the order they happened, without writing anything. `afterSeq` is the `throughSeq` of the page before. Records made outside a workflow run are not listed. A stop that is not yet confirmed has no tokens to show, and `null` means unknown, never zero.

## Repair records and the owner's answer

`codedeck-crew recovery '{"workflowRunId":"<uuid>","afterSeq":0,"size":100}'` prints one page (`size` 1 to 100) of the repair ledger of a workflow run, in order and without writing anything. `afterSeq` is the `throughSeq` of the page before. Each row has a `kind`:

| Kind | Meaning |
|---|---|
| `repair_chain`, `repair_link`, `repair_example` | A rule, its other names, checks, issues and pieces, and its cases |
| `repair_attempt`, `repair_diagnosis`, `repair_outcome` | An attempt with its stage and member, the diagnosis before it, and its result: `merged`, `failed`, `unable` or `verified` |
| `repair_uncertain`, `repair_reconciled` | A rule that may be a known one, and how that was settled |
| `repair_pending` | The specialist waits for a place |
| `repair_hold`, `repair_answer` | The question to the owner with its generation, and the answer |
| `recovery_scope` | How much work is ready and held, and what each hold stops |
| `ready_scope` | Where the owner's decisions are protected: what each item is doing or waits for, the questions put to the owner, and the minutes and tokens used |

`codedeck-crew recovery-answer '{"workflowRunId":"<uuid>","crewRunId":"<uuid>","questionId":"Q1","generation":1,"operationId":"<uuid>","answer":"<text>"}'` hands the owner's answer to the running crew. It prints `{"state","reason"}`: `applied`, `replayed` (the same operation again), `conflict` (another answer or an old generation) or `offline` (no crew is running, nothing was written). CodeDeck calls it; an answer has up to 2,000 characters.

Limits:

- The answer goes over the crew's socket with the owner's token, and a member's token is refused. The token is a file of the same user, so an agent that looks for it could answer its own question.
- The crew checks that a diagnosis is complete and that its approach is worded differently, not that it is right.
- The crew does not judge the progress of a handoff by itself. The board keeps no record per rule of criteria met or hypotheses settled. It refuses an approach that was tried before and a diagnosis that leaves a known case out.
- The question names the minutes of each attempt, not its tokens or cost.

## Tests

```bash
cd crew && npm test             # scripted stand-in agents, no Docker
cd crew && npm run test:docker  # needs Docker
npm run check:crew              # nothing crosses between crew/ and CodeDeck
```

To remove the feature, delete `crew/`, `server/agent-profiles/crew.js` and its entry, the two
`server/__tests__/crew-*.test.js` files, the `crew` workspace and the `check:crew` script and CI step.

## Tracing repairs

For workflow repairs, the dispatcher declares each issue on an unindented
`REPAIR_ISSUE <issue ID> <canonical check ID>` line. Read `repairIssues` in
`crew status` for the IDs pinned to this round. Use `scope: "follow_up"` and
`covers: ["B1"]`. Every plan piece must supply a nonempty `issueIds` array of
distinct declared IDs and an `activity` of `implementation`, `test`,
`documentation` or `evidence`. Cover every issue at least once. Link a test
or evidence file to each issue it supports even when its path differs from the fix.

For later additions, including a reporter's internal repair, append
`--issue-ids <id1>,<id2> --activity test` (or the actual activity) to
`crew piece add`. Reporter cause evidence is still required separately. Add
a replacement before dropping the last piece for an issue. A failed automatic
final check has no proven issue link and remains unresolved. A repeated brief
preserves the round's IDs, even if the update omits the markers. A different
set needs a new round. Standalone and unmarked rounds omit the two fields.

For each new delivery the private quality record includes `commit` and its
`parentCommit`, the integration revision immediately before delivery. Historical
records without the first parent omit it. The submitting developer's HEAD is
stored separately in the journal.

During reporting, `crew status` provides the current integration revision and eligible
originals, including earlier rounds. For a simple repair, use `--repairs P1,P2` on
`crew piece add` and describe the evidence in the goal. For a mixed repair, use
`--findings` with `--classification <cause> --reason "<evidence>"`. Choose implementation
only for proven defects with sources for every location. Other causes are missing,
integration, specification, verification, infrastructure, baseline and unresolved.
Use unresolved when the cause is uncertain. For an omitted requirement without a
location use `--classification missing --reason "<evidence>"` and include
`--check-id T1` for a known covered unit. Supply findings as a JSON array of
objects with these fields.

| Field | Evidence |
| --- | --- |
| `checkId`, `revision` | Check name and full integration commit from reporter status |
| `path`, `line` | Relative file and positive line number, or null for the whole file |
| `category` | product, test, policy, documentation, integration, scope, evidence or unclassified |
| `originalIds` | Distinct `<board UUID>/P<number>` references. Use an empty array for missing or unproven origins. |

Keep a documentation omission separate from a failed test. A policy exception identifies
where a rule fired. It does not establish a product defect. If the integration moves,
review findings at the new revision before submitting. A replacement board can refer to
an earlier board only after a unique, recorded handoff for the same workflow step and
applied Git tree. A repeated piece number has no meaning across boards on its own.

First-pass yield counts merged originals without a linked repair. The workflow view
includes earlier accepted work. The single-board view stays scoped to that board.
Each affected original counts once, even if multiple findings name it. Shared developer
time counts once per repair and has no per-origin allocation. Coverage separates complete,
partial and unresolved repairs. Finding coverage covers structured evidence only.
The escaped defect rate uses product findings from Verify.

### Reviewed historical corrections

The workflow quality reader accepts a local version 1 review file at
`~/.codedeck-crew/quality-reviews/<workflow UUID>.json`. Keep it private and outside Git.
It is a trusted review record. Before creating one, confirm the workflow from the archived
brief and attempt journal, compare the previous integration tree to the replacement
baseline, and check each source against the repair's preimage. Keep the Git replay and
its results alongside the review. The report validates stored identifiers and commits.
It does not run historical code or reconstruct Git blame on every read.

- Set `version` to 1 and `workflowRunId` to the full workflow UUID.
- Each item in `predecessors` gives the earlier `runId`, `successorId`, `stepIndex`,
  `attempt`, integration `commit` and applied `baseTree`. Only finished boards without
  recorded turn origins are eligible. The reader brings in all accepted original pieces
  once, preserving the final claims. It leaves historical turn effort unassigned and
  suppresses cost per verified outcome when cost coverage is incomplete.
- Each item in `repairs` gives the board-qualified repair `id`, its merge `commit`,
  the structured `findings` above and an `origins` array of board-qualified `id` and
  merge `commit` pairs for every distinct source. Missing, contradictory or stale
  references are errors. Existing explicit attribution cannot be overwritten.

The reader uses the original SQLite journal in a read transaction. The reviewed file
can be tested independently by passing its absolute parent directory as the third
argument to `quality(home, query, directory)` in `src/quality.js`.
