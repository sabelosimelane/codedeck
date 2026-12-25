# codedeck-crew

Several agents build one phase together, with no lead. CodeDeck sees a crew as one agent: it pastes
a step's prompt into a terminal and reads the screen, the changed files, the note and the signal.

**A member runs with its CLI's skip-permissions flag, so it has your own access to this machine.**
Separate worktrees keep their files apart. They are not a permission boundary.

## What you need

- Node 22 or later, Git, and `npm install` at the repository root
- The CLI of each provider in your profile, signed in: `claude`, `codex` or `opencode`
- Docker with Compose 2.24.4 or later, only when `crew.json` has `services`

A crew works only in a **linked** Git worktree (`git worktree add`), such as a CodeDeck task.

## Set up

### 1. A profile: who is in the crew

```bash
node crew/bin/codedeck-crew.mjs init-profile
```

This writes `~/.codedeck-crew/profiles.json` (it never replaces one) and prints the launch line.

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
  `self` starts one member of the first entry, and members `recruit`, `wake` and `retire` each other
  up to the limits; `count` is ignored.
- `reporter`: the entry that checks the result and writes the note.
- `limits.active` members work at once; `limits.total` are ever started in a round; `minutes` and
  `tokens` bound a round, and you are asked before it goes further; `turnMinutes` bounds one turn;
  `turnsPerPiece` bounds one piece. `tokens: null` sets no token limit.

Every field is checked and every problem is reported at once.

Once the file is there, change it in CodeDeck under **Settings → Agents → Crew**: the most agents at once and
in a round, who decides how many work, the line-up, and the limits. The same place switches crews off: a run
that would use one is then refused before it starts, and one that is already working finishes. In the file
that is `"enabled": false` beside `profiles`.

### 2. `crew.json`: what the project needs to run several copies of itself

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
- `ports` names variables that each get a free port from 20000 to 29999. `env` values may refer to
  them as `${ports.NAME}` and to a published service port as `${services.<service>.<port>}`.
- `services.init` runs each time services come up, so those commands must be repeatable.
- `checks.piece` must pass before a piece is merged; `checks.final` (or `piece`) once all are merged.
- `sharedPaths` are files several pieces may change at the same time.

A crew refuses to start when members could end up sharing a service: host networking, external or
fixed volume and network names, absolute binds, too little memory, or a tracked file that holds a
published host port. List a file in `knownPortUses` (`path`, `reason`) when that use is safe.

### 3. Save the agent in CodeDeck

In **Settings → Agents**, add an agent with a custom command, using the line `init-profile` printed:

```
node /absolute/path/to/crew/bin/codedeck-crew.mjs run --profile standard
```

Set its reset command to `/clear`, and choose it for a workflow step. Effort is set per member in the
profile: CodeDeck's effort override, Role evals, session naming and the Project Assistant do not
apply to a custom command.

To run one round by hand instead: `codedeck-crew run --profile standard --brief brief.md`. It exits
0 when the work is complete, 3 when work remains, 4 when you are asked a question and 1 on failure.

### When an edit counts

Both files are read and checked at the start of every round, and the run keeps a copy. An edit made
during a round, by you or a member, counts from the next one. A next round with an invalid file is
refused until the file is put right. Under `fixed` a member takes the profile entry of its place
(`m1` the first slot of `members` with their counts, and so on), so an edited `count` can change what
a member runs; under `self` it keeps the entry of its name. Members that a lowered `active` or
`count` leaves no room for sit the round out.

## While it works

In another terminal, in the run worktree:

```bash
node crew/bin/codedeck-crew.mjs board    # units, pieces, members, notes, open questions
node crew/bin/codedeck-crew.mjs stats    # time, turns, tokens and cost by member (--json)
```

The work arrives in the run worktree **uncommitted**, and the branch does not move. Logs of each turn
are under `~/.codedeck-crew/runs/<run>/members/<member>/`.

## Stopping

CodeDeck's **Stop** does not reach an agent's terminal: it only ends CodeDeck's waiting. To stop the
crew itself:

- **Ctrl-C** ends every turn and keeps the work. The next prompt continues the round.
- **Ctrl-C at the prompt, or closing the terminal**, also takes services down and ends the program.
  After a reported round it cleans the run up.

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

Run the same phase with a `fixed` profile of one member (`count: 1`, `active: 1`, `total: 1`) and the
same `minutes`, then with your crew. Compare `stats` (time, tokens, cost) and the number of Verify
rounds in CodeDeck's run history. A starting rule over three real phases: keep the crew if in at
least two it takes at most 60% of the time, at most 1.5 times the tokens, and at most one Verify
round more.

## Known limits

- No crew has yet been run with real agents; tests use a scripted stand-in.
- A project whose tests hold a port in code must change them, or accept the risk in `knownPortUses`.
- A merge that passes its checks can still be wrong. Verify remains the judge.
- OpenCode moves a shell command to the background after 2 minutes unless the agent asks for longer
  (10 at most), so a `crew finish` with slow checks can return before the merge is done.
- A process that leaves its process group is not ended by the crew.

## Tests

```bash
cd crew && npm test             # scripted stand-in agents, no Docker
cd crew && npm run test:docker  # needs Docker
npm run check:crew              # nothing crosses between crew/ and CodeDeck
```

To remove the feature, delete `crew/`, `server/agent-profiles/crew.js` and its entry, the two
`server/__tests__/crew-*.test.js` files, the `crew` workspace and the `check:crew` script and CI step.
