# Setup Environment Reuse — Feature Specification

**Version:** 1.0
**Date:** 2026-12-10
**Status:** Draft

## 1. Overview

Every run that creates a task starts with Setup: one agent pass that installs dependencies, copies
the files Git ignores that the project needs, runs one test, starts the app and stops it, works out
how a test user signs in, lists devices, and writes `environment.md` in the run's notes folder
(`buildSetupPrompt`, `server/pipelines/run-worktree.js`). Each Setup works all of this out again from
nothing, although almost none of it changes between two tasks of one project.

One observed Setup took 6m 59s. Its terminal shows about 2.6 minutes of commands; the rest is the
agent reasoning between them. The two dependency installs took 6.3 s together. Getting the dev
server to answer took about 2 minutes, through a wrong start command and an address the server does
not listen on — both already written in the previous record. The time goes to **finding things
out**, not to doing them.

This feature makes Setup **confirm what is already known** instead of rediscovering it:

1. **The record is kept per project.** When Setup completes, CodeDeck keeps its `environment.md`
   in SQLite, per repository. The next Setup in that project is given it as the previous record and
   told to verify it, not to explore.
2. **CodeDeck copies the ignored files itself.** When Setup completes, CodeDeck records which
   ignored files in the worktree are byte-for-byte copies of the home checkout's. The next Setup
   finds them already copied.
3. **CodeDeck lists the devices itself.** Simulators, emulators and browsers are listed by
   commands CodeDeck runs before Setup starts, into `devices.md`; Setup no longer lists them.

Setup still installs, runs a test, starts the app and writes a fresh `environment.md` for its own
worktree. A wrong record therefore corrects itself on the next Setup: whatever no longer works is
investigated and written down again.

The saving is not measured yet. §10 says how it is measured.

### 1.1 In scope
- Keeping the record and the list of copied files per project and repository (§4, §8.1).
- Giving the record to the next Setup, and copying the listed files before it starts (§8.2, §8.3).
- Listing devices without an agent (§8.4).
- The Setup prompt with and without a previous record (§8.5).

### 1.2 Out of scope
- Cloning dependency folders from Main (`cp -c`) instead of installing. The observed install took
  6.3 s; this is not where the time goes.
- A lower default effort for Setup, and running Scope beside Setup.
- Giving the previous record to runs without Setup (a run in Main or in an open task). Their first
  working step writes `environment.md` as today.
- A screen or endpoint to show, edit or forget a record. Setup re-verifies every time, so a stale
  record costs one Setup's investigation and is then replaced.
- Remote projects: workflow runs are local only.

## 2. Domain hierarchy

```
Project
└── Repository (the project's own, or one it lists)
    └── Environment record (latest)        ← new, SQLite
        ├── text of environment.md
        ├── copied files (relative paths)
        └── run id, captured at

Run (purpose = work, with a notes folder)
└── Setup step
    ├── reads  environment-previous/<repository>.md   (written by CodeDeck)
    ├── reads  devices.md                             (written by CodeDeck)
    └── writes environment.md                         (as today)
```

## 3. Terms

- **Environment record**: the latest `environment.md` that a completed Setup (or a completed run)
  left for a repository of a project, with the files it copied.
- **Copied file**: an ignored path in a task's worktree whose bytes equal the same path in the home
  checkout when Setup completes. A folder is a copied file when every file in it is (the rule
  `sameBytes` in `server/tasks/task-landing.js` already applies).
- **Previous record**: an environment record given to a later Setup as
  `environment-previous/<repository>.md`. It is never named `environment.md`: later steps are told
  that `environment.md` describes **this** worktree, and the previous record names another one.

## 4. Data

New table, created in its store module like the other pipeline stores:

```sql
CREATE TABLE IF NOT EXISTS pipeline_environment_records (
  project      TEXT NOT NULL,
  repository   TEXT NOT NULL,
  record       TEXT NOT NULL,          -- environment.md, at most 64 KiB UTF-8
  copied_files TEXT NOT NULL,          -- JSON array of relative paths, at most 200
  run_id       TEXT NOT NULL,          -- the run it was captured from
  captured_at  TEXT NOT NULL,          -- ISO 8601
  PRIMARY KEY (project, repository)
);
```

Every field is guarded when a row is read back, and the row's `project`/`repository` name the
failure (never its text):
- `project`, `repository`: non-empty strings, at most 200 characters.
- `record`: non-empty string, at most 64 KiB in UTF-8.
- `copied_files`: parses as a JSON array of at most 200 strings, each relative, normalised, without
  `..` segments, not under `.codedeck/`, at most 512 characters.
- `run_id`: a run id in the form `run-store.js` accepts.
- `captured_at`: parses as a date.

A write is one `INSERT … ON CONFLICT DO UPDATE`: the latest capture wins.

## 5. Behaviour rules

1. Only runs with `purpose = 'work'` and a notes folder take part. Eval runs neither capture nor
   receive a record.
2. A repository's record is captured from a run that included it, keyed by the repository name the
   run uses for it (the `repository` of the Setup pairs).
3. A previous record is given only to a Setup. A run without Setup is unchanged.
4. The previous record is advisory. Setup always writes `environment.md` for its own worktree, and
   that file, not the previous record, is what later steps read.
5. A run that includes a repository with no record gets Setup's full instructions for that
   repository, as today; the repositories that have one get the verify instructions (§8.5).
6. Nothing CodeDeck copies is printed or logged; the audit and the prompt name paths only.

## 6. Capture

### 6.1 When
- **Setup completes** (its pass accepted as COMPLETE): capture `environment.md` and the copied
  files for every repository of the run.
- **The run reaches `complete`**: capture `environment.md` again for every repository, keeping the
  copied files from the Setup capture. Later steps are told to correct `environment.md` when it is
  wrong; this keeps their corrections.

### 6.2 What
- `environment.md` is read with the run notes' safe read (`verifiedRunFolder`). A file that is
  missing, empty or over 64 KiB is not captured; the audit says which and why, and the existing
  record stays.
- In a task with several repositories there is one `environment.md` with a section per repository.
  The whole file is stored for each repository of the run. It is not split: the previous record of
  each repository is then the whole file of the last run that included it.
- Copied files: `git status --porcelain -z --ignored` in each worktree, entries starting `!! `,
  excluding `.codedeck/` and the folders in `DISPOSABLE` (`node_modules`, `dist`, `build`, `target`,
  `.gradle`), kept when `sameBytes` holds against the repository's home checkout. More than 200
  entries: keep the first 200 in Git's order and audit the count dropped.

### 6.3 Failure
A capture that fails (Git, file system, database) is audited on the run with its message and does
not change the run's state. The run's own work never depends on the record.

## 7. Before Setup starts

`run-notes.js` `prepare` already writes `README.md` into the notes folder before the first step.
For a run with Setup, CodeDeck then, in this order:

1. **Copies the recorded files.** For each repository with a record, for each copied file:
   - The path must be relative and contained, by `realpath`, in both the home checkout and the
     worktree. A path that is not fails the precondition and the run's start, naming the repository
     and the path.
   - Present in the home checkout and absent from the worktree: copied, preserving mode, never
     following a link out of the checkout.
   - Absent from the home checkout: not copied, and listed for Setup as gone (§8.5).
   - Already present in the worktree: left as it is.
2. **Writes the previous records** to `environment-previous/<repository>.md` in the notes folder.
3. **Lists the devices** into `devices.md` (§8.4).

## 8. Detailed requirements

### 8.1 Store
`server/pipelines/environment-record-store.js`: `get(project, repository)`, `put(row)`, with the
guards of §4 on both paths. No delete in v1.

### 8.2 Capture hook
In the run engine, where a Setup pass is accepted as COMPLETE and where a run becomes `complete`,
call the capture of §6. Audit events: `environment_captured` (repository, bytes, copied count),
`environment_not_captured` (repository, reason).

### 8.3 Seeding
In the start path that builds the Setup pairs (`server/routes/pipelines.js`, `setupPairs`), look up
the record of each pair's repository. The result decides the Setup prompt (§8.5) and is passed to
the preparation of §7. Audit `environment_seeded` (repository, copied, gone).

### 8.4 Devices
`server/pipelines/device-inventory.js`, run before every Setup, each command with a 10 s limit:
- iOS simulators: `xcrun simctl list devices available -j` (macOS only).
- Android virtual devices: `emulator -list-avds`, with `emulator` found on `PATH` or under
  `$ANDROID_HOME/emulator` or `$ANDROID_SDK_ROOT/emulator`.
- Browsers: which of a fixed list of application bundles exist under `/Applications` (macOS) or
  which commands exist on `PATH` (other platforms).

Each section of `devices.md` says what was found, or that the tool is not installed, or the command
and its error. A probe that fails does not stop the run. Later steps already told to start a device
read `devices.md` (step guidance gains one sentence naming it).

### 8.5 Setup prompt
`buildSetupPrompt` / `buildSetupPromptForRepositories` take, per repository, whether a previous
record exists and which recorded files were gone from the home checkout.

- **Every Setup**: the device-listing sentence of step 5 is replaced by "The devices on this machine
  are listed in `devices.md` in this run's notes folder; copy that list into environment.md." Step 6
  (`git status --short` prints nothing) is unchanged.
- **No previous record** for a repository: steps 1–5 as today.
- **A previous record** for a repository:
  > `environment-previous/<repository>.md` in this run's notes folder records how this repository
  > was installed, tested, started and signed in to for an earlier task. CodeDeck has already
  > copied the ignored files it lists [except: …, which are no longer in the home checkout]. Do what
  > it records, in this worktree: install, run its one quick test, and, if this task needs the app
  > running, start and stop it the way it says. Do not look for another way to do what works.
  > Investigate only what fails or what this task needs that the record does not cover, and copy
  > any other ignored file the project needs. Write environment.md for this worktree as step 5
  > asks; carry over what you confirmed, with this worktree's paths and ports.

The prompt is snapshotted into the run's definition as today, so a run started before this ships
keeps its old Setup.

## 9. Error handling

| Case | Behaviour |
|---|---|
| A stored row fails a guard | The start fails with the guard's message naming project and repository; the owner sees it as the run start's error. |
| A recorded path escapes the checkout or worktree | Precondition failure: the start fails, naming repository and path. |
| A recorded file is gone from Main | Not copied; Setup is told (§8.5); audit lists it. |
| A copy fails (permissions, disk) | The start fails with the path and the file system's message; nothing else is copied after it. |
| A device probe fails or times out | Written in `devices.md` with its command and error; the run goes on. |
| A capture fails | Audited on the run; run state unchanged. |

## 10. Acceptance

Automated (scripted terminals and fixture repositories, no real agent):
- A Setup accepted as COMPLETE stores the record and the copied files; a second run in the same
  project copies the files before Setup, writes `environment-previous/<repository>.md`, and its
  Setup prompt has the verify wording.
- A project's first run gets today's instructions minus device listing.
- Eval runs and runs without a notes folder store and receive nothing.
- Each guard of §4 rejects its bad value (one red test per field).
- A path escaping the checkout fails the start; a path gone from Main is listed, not copied.
- `devices.md` is written with a missing tool reported, using injected command runners.

Owner check (needs a real agent on a real project):
- Start two Quick change runs in one project with a UI change. Record both Setup durations from the
  task view ("Done · …"). The second is expected to be shorter; the todo records both numbers, and
  this spec is revised if it is not.
