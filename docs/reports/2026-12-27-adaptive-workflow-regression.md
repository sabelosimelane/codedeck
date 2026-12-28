# Adaptive workflow: second local regression

**Date**: 2026-12-27 and 2026-12-28

This is a second, separate run of the final regression. The record that `localReleaseEvidence` names is
`docs/reports/2026-12-28-adaptive-workflow-release.md`; this one adds what that run did not meet.

**No failure of this change is open.** One defect in our own tests was found and repaired. Two older browser
scripts do not match today's application; both failures are older than this change.

## Results

Parts ran one after another, each suite with `npx vitest run --maxWorkers=1`, on commit `580fdfe2`. The browser scripts
logged Node 22.22.0, so the suites probably ran on it too; the repeats used Node 22.12.0.

| Part | Passed | Failed | Skipped | Time |
|---|---|---|---|---|
| Client build | built | 0 | 0 | 7 s |
| `crew` suite, 101 files | 2650 | 25 | 0 | 849 s |
| `server` suite, 399 files | 14965 | 1 | 8 | 1314 s |
| `client` suite, 180 files | 4271 | 0 | 0 | 208 s |
| `crew`, `npm run test:docker` | 8 | 0 | 0 | 20 s |

After the repair below, all of `crew` ran again in three parts at the same time, one worker each, with a closed tmux pane
in the environment: 102 files, 2676 passed, 0 failed (614 s). The Docker checks passed again, 8 of 8.
The `server` and `client` suites were not repeated: the repair touches only `crew` test files.

## Failures

**25 in `crew`, repaired.** All were in four files: `adaptive-intake`, `adaptive-recovery-integration`,
`adaptive-recovery-rounds` and `adaptive-staffing-rounds`. Most said `Invalid tmux parent session`.

- Cause: `crew/test-support/project.js` passed `TMUX` and `TMUX_PANE` of the calling terminal to the program under test.
  The tests then opened splits in that terminal, and failed once its pane had closed.
- Proof: with a pane that does not exist, two of the files failed in 12 of 18 tests with the same message. With the
  variables absent, all four passed.
- Repair: the test project removes both variables. `crew/__tests__/test-project.test.js` failed before it and passes now.

**1 in `server`, intermittent.** `suggestion-scheduler-backend.test.js`, "ends a running request when the backend is told
to stop": `the call did not come`. The file passed three times out of three alone. Neither it nor
`server/prompt-suggestions` is changed on this branch. The test waits about 7 seconds for a process to start; that a busy
machine used them up is a guess, not proven.

## Browser scripts

In Chrome, at desktop and phone width where the script has both.

| `client/e2e/` | Result |
|---|---|
| `adaptive-intake`, `adaptive-accounting`, `adaptive-visibility` | Passed |
| `workflow-performance`, `dependency-preview` | Passed with the module mapping described under gaps |
| `team-improvements` | Failed before its first page: its example agent has an effort in the launch command, which the agent store refuses |
| `terminal-driver` | First run timed out at the maximized pane. Two repeats passed every step, then failed the last check: the script does not know `GET /api/prompt-suggestions/settings` |

The last two are older than this change: the scripts, the refusal and the settings request are the same on the commit the
branch started from. So `team-improvements` gives no evidence about the Improvements screen; its component tests are in
the `client` suite.

## Skips

Eight in `server`, none a gate:

- a live Aider edit, a live Muse terminal, a recorded stop with a real agent, and two cases with a remote Muse
- two owner browser cases of the pipelines API, at 390 and 1280 pixels
- "kills only its own server with the environment it starts with" in `tmux-isolation.test.js`

## Infrastructure gaps

- Playwright is no dependency of this repository. The scripts used a `playwright-core` already on the machine. Three import
  `playwright` and could not start until that name was mapped to it, outside the repository.
- Not run: real agent CLIs, paid evaluations, remote hosts, and the browser scripts `suggestion-*` and `workflow-location`.

After the runs the Docker containers were the same as before, and no test process of these runs was left.
