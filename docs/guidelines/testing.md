# Testing Guidelines — CodeDeck

## Testing Philosophy

Focus test effort where bugs cause the most damage:
- **Required**: API contracts (correct status codes, response shapes), data integrity (DB state after mutations), error handling (failure paths return proper errors to the frontend).
- **Recommended**: Input validation boundaries, WebSocket reconnection behavior, edge cases in file tree traversal.
- **Skip**: Don't test framework behavior (Express routing basics, React rendering internals). Focus on YOUR logic and YOUR integration boundaries.

## Test Stack

| Layer | Tool | What it tests |
|-------|------|--------------|
| Service unit tests | Vitest | Pure service functions — business logic in isolation |
| API integration tests | Vitest + supertest | Express routes end-to-end (HTTP → DB → response) |
| Frontend component tests | Vitest + React Testing Library | Component behavior with mocked API |
| E2E tests (optional) | Playwright | Full browser flow if needed |

## Test Structure

```
server/
  __tests__/
    services/           — Unit tests for service functions
    api/                — Integration tests for Express routes
client/
  src/
    __tests__/          — Component and hook tests
```

## API Integration Tests

For each Express route, test:

### Happy Path (Required)
- [ ] Valid request → correct HTTP status + correct response body
- [ ] After mutation: query DB directly to verify state was written correctly
- [ ] Response body matches what was persisted

### Input Validation (Required)
- [ ] Missing required fields → 400 with `{ error: "..." }`
- [ ] Invalid path (non-existent directory) → 400
- [ ] Duplicate resource → 409

### Error Paths (Required)
- [ ] Resource not found → 404
- [ ] Verify error response shape: `{ error: string }`

### Side Effects (Required for mutations)
For POST (create):
- [ ] Record exists in DB after success
- [ ] Record does NOT exist after validation failure

For PUT (update):
- [ ] Only targeted fields changed
- [ ] Other fields preserved

For DELETE:
- [ ] Record removed from DB
- [ ] Subsequent GET returns 404 or empty

### Idempotency (Recommended)
- [ ] DELETE on already-deleted resource → 200 (not 500)
- [ ] PUT with same data → same result

## Service Unit Tests

Service functions are pure — test them without Express or SQLite:

```javascript
import { describe, it, expect } from 'vitest';
import { addProject } from '../../services/projectService.js';

describe('addProject', () => {
  it('returns error when project path already exists', () => {
    const existing = [{ name: 'foo', path: '/home/user/foo' }];
    const result = addProject('bar', '/home/user/foo', existing);
    expect(result.error).toBe('project already exists');
    expect(result.status).toBe(409);
  });

  it('returns the new project on success', () => {
    const result = addProject('bar', '/home/user/bar', []);
    expect(result.data).toEqual({ name: 'bar', path: '/home/user/bar' });
  });
});
```

## Frontend Tests

### Component Tests (Recommended)
- Mock API calls with `vi.fn()` or MSW
- Verify that success triggers a toast/confirmation
- Verify that failure triggers an error toast
- Verify that loading states appear during async operations

### Error Handling Coverage (Required)
For every component that calls an API:
- [ ] Test the failure path — does the component show an error?
- [ ] Test network failure — does it show "server unreachable"?
- [ ] Test that state is NOT updated on failure (no silent corruption)

## Running Tests

```bash
# Run all server tests (use maxWorkers to avoid OOM)
cd server && npx vitest --maxWorkers=1

# Run a specific test file
cd server && npx vitest __tests__/api/projects.test.js --maxWorkers=1

# Run client tests
cd client && npx vitest --maxWorkers=1
```

The server suite never sees the tmux server of the terminal it is run in: `server/vitest.tmux-isolation.js` removes `TMUX` and sets a private `TMUX_TMPDIR` before any test starts. A live test may use its own folder on top of that, but must not rely on restoring `TMUX` in `finally`: a test that times out keeps running beside the next one. It also puts a small `tmux` program first on `PATH` that names the test's own socket, because tmux takes the owner's server without a word when it cannot resolve `TMUX_TMPDIR`. Never call tmux by its full path in a test.

## Rules

1. **Every API route must have at least a happy path and one error path test.**
2. **Verify DB state directly** — don't trust the API response alone after mutations.
3. **No `catch(() => {})` in test helpers** — if something fails, the test should fail.
4. **Each test is independent** — no shared mutable state between tests. Seed data per test.
5. **Name tests descriptively**: `returns 400 when project name is missing` not `test1`.
6. **Run tests before reporting** — don't hand back a failing suite.

## Workflow verification and learning

This index maps the [local acceptance cases](../specifications/2026-12-16-085814-workflow-verification-and-learning-spec.md#9-local-acceptance-cases) to checks. It does not certify a release. Run from the repository root with disposable data and deterministic reviewers. Keep live model calls disabled. The server files below are under `server/__tests__/`, with the suffix `.test.js`.

| ID | Exercise and control | Server test files |
| --- | --- | --- |
| A01 | Missing critical contract, owner choices, stale preview, safe launch replay | dependency-discovery, launch-review, pipelines-api |
| A02 | Original requirements across linked runs, inaccessible or malformed evidence | quality-requirements, quality-a02-integration, quality-store |
| A03 | Early phase versus independent final Review, reopened work and handoff order | review-scope, review-protocol, review-engine |
| A04 | Mock accepts the report, pinned consumer rejects it, repaired round trip works | quality-adverse, test-protocol |
| A05 | Withdrawn support versus continuing independent support | quality-adverse |
| A06 | Manual retry before and after persistence, changed catalogue | quality-adverse |
| A07 | Disabled and enabled behaviour at 4,999, 5,000 and 5,001 entries | quality-adverse |
| A08 | Unresolved findings, repair, exact evidence reuse, direct close and Commit | closure-decision, closure-protocol, review-engine |
|  | A run finishes without its owner and lists what no agent could check | closure-decision, review-engine, pipeline-run-engine, after-run-checks, dependency-discovery |
| — | A product repair names its rule and the neighbouring cases probed; Develop gets them | repair-cases, review-engine, pipeline-run-engine |
| A09 | Template versions, role mapping, edited copies and launch compatibility | built-in-workflow-versions, workflow-builtin-routes, workflow-changes, pipelines-api |
| A10 | Urgent cross-revision review, missing reviewer, middle and tail evidence | workflow-improvements, workflow-review-pages |
| A11 | Met, missed and unverified delivery, mixed attribution, restart and correction | team-scoring-service, team-scoring-engine, team-delivery-evidence |
| A12 | Two reports of one defect, retraction, restored assessment and cost scope | quality-links, escape-metrics, team-scoring-service, pipelines-api |
| A13 | Frozen pairs, controls, abstention, false passes, ties and stale adoption | benchmark-scoring, workflow-improvements, pipelines-api |
| A14 | Decision replay, UI bundle, launch through correction, HTTP and SQLite | quality-timeline, quality-journey, pipelines-quality-api, pipelines-api |

For a focused local check, run these commands sequentially. The bundle test alone does not open a browser.

```sh
(cd server && ../node_modules/.bin/vitest run --maxWorkers=1 quality-timeline.test.js quality-journey.test.js pipelines-quality-api.test.js)
(cd server && ../node_modules/.bin/vitest run --maxWorkers=1 pipelines-api.test.js -t 'A12|A13|A14')
(cd client && ../node_modules/.bin/vitest run --maxWorkers=1 RunWorkflowDialog RunQualityPanel Improvement TaskScreen runsApi)
```

During release verification, run the full server and client suites sequentially with `--maxWorkers=1` and build the client. For the opt-in journey, install Chrome and make Playwright resolvable or set `PLAYWRIGHT_PACKAGE` to the local package path. Check that both widths actually run. Keep skip counts separate from passing checks.

```sh
(cd server && ../node_modules/.bin/vitest run --maxWorkers=1)
(cd client && ../node_modules/.bin/vitest run --maxWorkers=1)
(cd client && npm run build)
(cd server && CODEDECK_QUALITY_BROWSER=1 ../node_modules/.bin/vitest run --maxWorkers=1 pipelines-api.test.js -t 'A14 owner browser')
```

At 390 and 1280 pixels also check keyboard operation and focus after rescan, conflict and correction. Inspect the task's evidence, team coverage, workflow review status and benchmark comparisons. On the phone client replay an existing run and inspect a missing-dependency conflict. Record the source revision, commands, passed, failed and skipped counts, client and browser versions, and any unavailable external checks. An isolated local journey cannot establish provider accuracy or physical device behaviour.
