# Continue a started worktree with a workflow

**Spec**: `docs/specifications/2026-12-19-continue-started-worktree-spec.md`
**Status**: Complete
**Created**: 2026-12-19
**Last completed**: Phase 3

## Phase 1: Read the worktree without writing

- [x] Service `server/pipelines/worktree-suggestions.js`: match path templates to files, derive
      inputs, validate paths and containment, report the existing phase progress, order results.
- [x] Route `GET /api/pipelines/worktree-suggestions`: validate the query, accept a candidate or
      an open-task worktree, return suggestions and use the existing problem responses.
- [x] Service and route tests: matching, ordering, progress, symlinks, size limit, invalid
      input, unknown project, non-worktree, non-selectable candidate, open-task worktree, host.

## Phase 2: The dialog uses the worktree the owner is in

- [x] Client API and response guard for the suggestions response.
- [x] Pass the active pane cwd (or the visible non-main worktree) to `RunWorkflowDialog`.
- [x] Dialog: choose the candidate or open task once, load suggestions, apply the first result
      only to untouched fields, show the todo and its phase, keep every existing behavior.
- [x] Dialog and TerminalArea tests for cwd matching, applied suggestions, edits, no result,
      failed lookup, unselectable candidate and the context passed to the open action.

## Phase 3: Finish

- [x] README and todo notes.
- [x] Focused server tests, client tests, full suites and the Vite build.

## Follow-up: make the prefilled workflow pass preflight

- [x] Requirement extraction accepts a document that links back to its active `todos/` document,
      without allowing ordinary document cycles. Regression test added.
- [x] Live preflight of the prefilled Feature Build from Spec selection now returns 200 and its
      real dependency state instead of `400 One or more fields failed validation.`

## Session notes

- The dialog already supports **An existing worktree**; this work only supplies the worktree and
  the todo automatically from the terminal's current directory.


## Verification

- Service tests: 9 passed in `server/__tests__/worktree-suggestions.test.js`.
- Route tests: 5 passed in `server/__tests__/pipelines-api.test.js` (worktree continuation suggestions).
- Client checks: 2703 passed across 131 test files; focused parser and Run workflow dialog suites passed.
- Vite client build passed.
- A live browser check against a real worktree showed the Run workflow dialog opening with
  **Continue in demo-feature · feature/x**, its path workflow selected and the todo path filled.
  The lookup returned the todo with its tasks done and next open phase. No run was started.
- The same lookup also runs when **An existing worktree** is chosen by hand, with no terminal
  context; the dialog test covers the prefilled workflow and input there too.
- With the real worktree, the next preflight returned 200 and `17 dependency decisions needed`
  (the existing critical-dependency review), not a validation error. Resolving those owner
  decisions is still required before Start; no decision was made for the owner.
- Full server suite: 5769 passed, with failures in environment-limited PTY/tmux live tests
  (`Operation not permitted`) and unrelated flaky suites; the directly affected API suites passed.
- A backend reload during the change meant three pre-existing terminal sessions were no longer
  listed by `/api/sessions` although their tmux sessions still existed. That is an existing
  restart limitation in this environment, unrelated to this feature.
