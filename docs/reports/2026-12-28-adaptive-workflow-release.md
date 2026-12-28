# Adaptive Workflow release verification

## Integrated result on 28 December 2026

The owner stopped the earlier workflow. We verified its integrated changes in a separate checkout based on `718c879c`. The new workflow is opt-in. The existing workflows remain available.

The final `npm run test:regression` ran on Node 22.12.0 with one Vitest worker per suite from 01:35 to 02:07 UTC. In total, 22,734 tests passed, eight conditional tests were skipped and none failed. The audit detected all 36 seeded faults.

| Suite | Passed | Skipped |
| --- | ---: | ---: |
| Root scripts | 37 | 0 |
| Crew | 2,676 | 0 |
| Server | 15,636 | 8 |
| Client | 4,385 | 0 |

Two of the eight skipped checks passed separately with `CODEDECK_QUALITY_BROWSER=1` at 390 and 1280 pixels. The browser fixture still expected an obsolete message. It now waits for “Ready to start” inside Dependency checks. Both widths and the SQLite control passed after this test-only correction. The nested tmux case runs in a child of the passing isolation suite. Five opt-in Aider, terminal and Muse checks were left off. No production code changed after the full suite.

The client build and all three Adaptive Chrome journeys passed at both widths. All eight Docker integration tests passed using explicit subnets for the two disposable Compose projects because automatic subnet allocation was exhausted. Existing networks were unchanged.

### What the additional checks covered

- **Diagnosis authority** — A qualified request for a diagnosis stays read-only. Contradictory requests are refused. Explicit delivery requests, including named artifacts, retain delivery authority.
- **Verifier edits** — The check now distinguishes retained assertions from cases where a catch suppresses the failure, a matcher never invokes a callback, or a method is replaced. Additional negative controls covered promise rejection handlers and method reassignment.
- **Independent assessment** — All 20 focused controls passed after nine initially failed. Six additional held-out cases passed. The prior repair and independent checks passed again on the integrated changes.

Intent classification recognizes specific language patterns. Structural inspection of a test cannot establish that arbitrary code executes a check. Keep the independent verification run and its failing controls. A new reproducible authority violation or swallowed failure warrants reopening the corresponding safeguard.

## Earlier verification record

The following entries preserve the original checkout and its historical evidence.

**Date**: 2026-12-28
**Branch**: `docs/adaptive-workflow-spec`, uncommitted working tree on `e40b943a`
**Node**: v22.12.0, one Vitest worker for every suite
**Todo**: [Phase 9](../todos/2026-12-27-165623-adaptive-workflow.md#phase-9-verify-and-expose-all-four-scenarios-together)

This record is what `localReleaseEvidence` in `server/pipelines/adaptive-definition.js` names. To withdraw the
workflow from the picker, set that entry back to `null`; saved copies and runs at work are not affected.

## 2026-12-28 correction

The earlier report overstated coverage of five Adaptive safeguards. Independent Verify reproduced the defects below after the recorded local regression. The suite counts in this report describe that earlier checkout. The full run was pending at this point. The integrated results above supersede these counts.

| Check | Defect in the earlier checkout | Focused evidence for the repair |
| --- | --- | --- |
| `intent.diagnosis` (A03) | Two emphasized investigation requests and “Please provide a diagnosis only” could authorize delivery. | The intent cases exercise preview, Start, stored authority and the Develop write fence. The Move Save case confirms a delivery request still authorizes delivery. |
| `verification.session` (A11) | Verify could finish a diagnosis in the Develop terminal. | The session cases exercise reused and fresh terminals for Adaptive work. The engine regressions also cover prior terminals, resume and closure. |
| `verification.atomic` (A12) | Refusing a mixed edit or a product-only edit left the integrated checkout edited. | The atomic cases check the checkout bytes after both refusals and a clean verification. The workspace suite passed 11 targeted tests covering dirty copies, concurrent edits and rollback across two repositories. The workflow acceptance cases also cover dry runs and a fresh attempt for an accepted digest. |
| `verification.checks` | A test correction could remove, replace or skip an active check and still close the run. | The retained-check cases cover skip options, callback skips, direct skips, unrelated replacements and the valid sum correction. |
| `audit.staffing` | The merged inventory omitted the shared staffing validator even though the audit passed. | The audit cases exercise import discovery, known inventory entries and drift from a new staffing operation. The operations register and premise audit must pass on the merged tree. |

The focused cases are the repair proof for this pass. Except for the workspace module result above, refer to the integrated Verify run for the results of those cases.

## Suites, run one after another

| Command | Result | Time |
|---|---|---|
| `cd crew && npx vitest run --maxWorkers=1` | 101 files, 2675 tests passed | 936 s |
| `cd server && npx vitest run --maxWorkers=1` | 396 files passed, 3 skipped; 14966 tests passed, 8 skipped | 1310 s |
| `cd client && npx vitest run --maxWorkers=1` | 180 files, 4271 tests passed (second run, see below) | 208 s |
| `cd crew && npm run test:docker` | 2 files, 8 tests passed (Docker 29.5.2) | 20 s |
| `cd client && npm run build` | built; the existing chunk-size advisory only | 5 s |

The first client run had one failure, `PipelineSettings.test.jsx` › closes the editor of a workflow that is deleted
while being edited (`expected true to be false` on the last dirty flag). The file passed alone (131/131) and is not
changed on this branch. Its assertion read a flag that reaches the test through two effects, outside `waitFor`; that
assertion and the same one in the test before it now wait for the flag. The full client suite was then run again.

## Browser journeys

Run with `PLAYWRIGHT_PACKAGE` pointing at a local `playwright-core`, real routes, temporary Git and SQLite:

| Command | Result |
|---|---|
| `node client/e2e/adaptive-intake.mjs` | desktop (1280 px) and phone (390 px) passed |
| `node client/e2e/adaptive-accounting.mjs` | desktop and phone passed |
| `node client/e2e/adaptive-visibility.mjs` | A14 at 1280 px and 390 px: keyboard, paging, reconnect, usage gap and answer replay passed |

The `request refused` lines in their output are the refusals the journeys provoke on purpose.

## Root checks

| Command | Result |
|---|---|
| `node scripts/workflow-audit.mjs --check` | 332 files, 58 events and commands, 167 premises (122 critical) |
| `npm run audit:workflow` | 21/21 audit tests passed; `--verify` exit 0 (each `Detected fault` line is a seeded fault it must catch) |
| `npm run check:crew` | no crossing between `crew/` and the application |
| `npm run check:catches` | 1407 files, no empty catch |

## Skips and gaps

- The 3 skipped server files and 8 skipped tests are conditional: live cases switched on by environment (`CODEDECK_LIVE_AIDER`, `CODEDECK_MUSE_PICKUP_CANARY`, `CODEDECK_QUALITY_BROWSER`, the last covered here by `client/e2e/adaptive-visibility.mjs`) and cases that run only where the filesystem denies reads. None is a gate. The skipped files were not listed one by one.
- No provider account, paid evaluation, remote host or production system was used.
- `test:premises` was not rerun separately: its files are part of the full crew and server suites above.

## After naming this record

Naming this file as `localReleaseEvidence` changes what the default gate offers, after the suites above ran. Checked again:

- `server/__tests__/adaptive-publish.test.js`: "this release" asserted `missing: []` and failed first (`expected [ 'localReleaseEvidence' ] to deeply equal []`), then 27/27 passed.
- `server/__tests__/workflow-builtin-routes.test.js` listed the ordinary templates only; it now derives the page from `builtinOffer()`. 7/7 passed.
- Every other server suite that reads built-in sources or the offer (13 files): 980 passed, 2 skipped. `WorkflowBuiltins.test.jsx`: 24/24.
- `node scripts/workflow-audit.mjs --check` and `npm run audit:workflow` again: 21/21, exit 0.
