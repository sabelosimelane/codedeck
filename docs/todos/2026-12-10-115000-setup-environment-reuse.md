# Setup Environment Reuse

**Spec**: `docs/specifications/2026-12-10-115000-setup-environment-reuse-spec.md`
**Status**: Not started
**Created**: 2026-12-10

Tests use scripted terminals, fixture repositories and injected command runners; nothing needs a real
agent or the owner's projects. Run Vitest with `--maxWorkers=1` and Node 22 on `PATH`.

Tests that read the Setup prompt or the environment record today and will move:
- `pipeline-run-worktree.test.js` (12 references);
- `pipeline-step-guidance.test.js` (4);
- `pipeline-run-live.test.js` (2).

## Phase 1: CodeDeck lists the devices
> Setup no longer lists devices; `devices.md` is written before it starts.
> **Inputs:** the platform, `PATH`, `ANDROID_HOME`/`ANDROID_SDK_ROOT`, `/Applications`
> **Outputs:** `devices.md` in the run's notes folder; Setup prompt points at it

- [ ] Red tests for `device-inventory.js`: simulators found, emulator not installed, a probe timing out, non-macOS (§8.4)
- [ ] Implement `server/pipelines/device-inventory.js` with injected `execFile` and `fs`
- [ ] Write `devices.md` in `prepare` for a run with Setup
- [ ] Setup prompt: replace the device-listing sentence (§8.5); update the 12 prompt tests
- [ ] Step guidance: one sentence naming `devices.md` for steps that may change files

## Phase 2: The record is kept
> A completed Setup, and a completed run, leave the record and the copied files in SQLite.
> **Inputs:** the run's `environment.md`, the worktrees, the home checkouts
> **Outputs:** `pipeline_environment_records` rows; `environment_captured` / `environment_not_captured` audits

- [ ] Red tests: one per field guard of §4, on read and on write
- [ ] Implement `server/pipelines/environment-record-store.js`
- [ ] Extract `sameBytes`/`sameFolder` and `DISPOSABLE` from `task-landing.js` into a shared module, behaviour unchanged (existing landing tests stay green)
- [ ] Red tests: capture on Setup COMPLETE; recapture on run complete keeps copied files; missing/empty/oversized file not captured; eval run and run without notes not captured; capture failure leaves run state alone
- [ ] Wire the capture into the run engine (§8.2)

## Phase 3: The next Setup gets it
> A second run in the project finds its ignored files copied and a Setup that verifies.
> **Inputs:** the stored record per repository
> **Outputs:** copied files, `environment-previous/<repository>.md`, the verify prompt; `environment_seeded` audit

- [ ] Red tests: files copied before Setup; file gone from Main listed and not copied; path escaping checkout fails the start; file already in worktree left alone
- [ ] Red tests: prompt has the verify wording per repository with a record, today's wording without one; several repositories, one with a record and one without
- [ ] Implement the lookup in the Setup start path and the copy + seed in `prepare` (§7, §8.3)
- [ ] Update `buildSetupPrompt` / `buildSetupPromptForRepositories` (§8.5)
- [ ] Update README (Workflow pipelines → Testing is the agents' job) and `docs/steering/structure.md`

## Owner checks
- [ ] Two Quick change runs in one project with a UI change: record both Setup durations here.

## Session notes
- Evidence behind the spec: one observed Setup took 6m 59s, with about 2.6 min of commands, 6.3 s of
  installs and about 2 min getting the dev server to answer; the rest was agent reasoning.
