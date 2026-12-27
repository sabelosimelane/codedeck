# Single-worker regression benchmark

On 28 December 2026 the three Vitest suites took **28m 15s**, down from **34m 26s** on the same Mac. That saved **6m 11s (17.95%)** in this comparison.

| Suite | Before (s) | After (s) | Saved (s) | Passing before | Passing after | Skipped both |
|---|---:|---:|---:|---:|---:|---:|
| Crew | 718.01 | 585.95 | 132.06 | 1,718 | 1,718 | 0 |
| Server | 1,139.93 | 932.34 | 207.59 | 13,748 | 13,749 | 8 |
| Client | 208.12 | 176.99 | 31.13 | 4,049 | 4,051 | 0 |
| **Total** | **2,066.06** | **1,695.28** | **370.78** | **19,515** | **19,518** | **8** |

## What changed

- On macOS, when the shell resolves Git to the system launcher, the suites select the same developer tool once. The setup checks its version and exposes only Git through a temporary path. Custom Git installations keep their existing priority.
- Each server repository suite builds one seed on first use. Tests copy real repositories, including independent Git metadata, and create their own linked worktree. The 56 repository API cases went from 33.69s to 6.30s. The four repository suites together saved about 82s.
- Seven merge cases now wait for explicit check-start and release markers. Their summed assertion durations fell from 14.54s to 3.30s. Stand-in agents avoid redundant brief and list commands. The entire repairs file fell from 340.31s to 235.32s. The process race windows, live 90-second terminal check and heartbeat assertions remain intact.
- Twenty-nine pure helper and static style files use Node. UI tests still use jsdom. Vitest reported 47.60s of environment setup before and 32.00s after.
- The [combined regression command](workflow-audit/README.md#full-regression-with-workflow-verification) uses the full suites as the passing controls for the audit. It checked 95 premises and detected all 34 injected faults. The existing inventory needed reconciliation with three terminal suggestion changes already present in the baseline. Two ownership and transfer assertions now cover those changes.

### Additional audit savings

On the optimized checkout a separate focused audit spent 16.841s rerunning 186 Crew cases and 31.670s rerunning 497 server cases. Using `npm run test:regression` avoids those **48.51s of duplicate test execution** when a full regression and audit are both needed. The fault probes still run independently. This figure is excluded from the table and measures the omitted subprocesses only.

## Method and limits

The baseline was an export of committed main at `e40b943a7eb7014f8b6bf43ea323bff4e145b76a`. The optimized checkout started at that same commit. Uncommitted Adaptive Workflow and home-checkout edits were excluded. Both used Node 22.12.0, Vitest 4.1.4, the same installed dependencies and one worker. Each suite ran separately with no overlapping benchmark suites.

Run the following in each of `crew`, `server` and `client`, giving each report a distinct private path outside the repository.

```sh
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 --reporter=default --reporter=json --outputFile.json="$REPORT"
```

The table sums Vitest's reported durations. The first baseline Crew run lacked Git metadata and failed two boundary checks. After initializing the temporary export for Git file discovery, all 31 checks in that file passed, then all 1,718 Crew tests passed in a complete repeat. Only the complete passing repeat is counted. The optimized run used the combined audit runner with the same Vitest flags and copied its fresh JSON reports for comparison.

The inventory comparison counted each workspace-relative file, full test name and outcome, preserving duplicate names. Two parameterized titles in `suggestion-scheduler-protocol.test.js` interpolate `new Date()`. Only their timestamp was normalized. Every existing case matched. The three additions check Git fixture isolation and the two client environments. The same eight server skips remain. No separate line or branch coverage measurement was taken.

These are individual observations, not a repeated-trial average. Machine load, caches and suite order can affect timings. Some files ran slower. The totals exclude audit overhead, Docker, browser journeys and builds. Do not add the individual file savings to the suite totals.
