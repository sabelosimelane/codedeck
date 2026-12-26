import { afterEach, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { git, writeFiles } from '../test-support/repo.js';
import { mergeRun } from '../test-support/merge.js';
import { createMerge } from '../src/merge.js';
import { readCommand } from '../src/service/protocol.js';
import { quality } from '../src/quality.js';

let run;
afterEach(() => run?.close());
const built = { 'src/form/form.js': 'export const form = 1;\n' };
const tested = 'npx vitest run --maxWorkers=1 src/form/form.test.js | 4 passed';
const args = { summary: 'Implemented form', tested };

it('records the submitted HEAD and exact post-image line ranges, separate from the integration commit', async () => {
  run = await mergeRun({ inWorkflow: () => true });
  run.build('P1', { 'src/form/form.js': 'one\ntwo\n', 'src/form/log.txt': 'diff --git a/fake b/fake\n' });
  const submitted = git(run.member, 'rev-parse', 'HEAD');
  const base = run.integration();
  await run.merge.finish(run.who, args);
  const piece = quality(run.home, { crewRunId: run.runId, workflowRunId: null }).pieces[0];
  expect(piece.parentCommit).toBe(base);
  expect(piece.parentCommit).toBe(git(run.member, 'rev-parse', piece.commit + '^1'));
  expect(piece.parentCommit).not.toBe(submitted);
  expect(piece).toMatchObject({ units: ['T1'], commit: run.integration(), changes: [
    { path: 'src/form/form.js', from: 1, to: 2 },
    { path: 'src/form/log.txt', from: 1, to: 1 },
  ] });
  expect(run.db.prepare("SELECT actor, detail FROM events WHERE kind='submitted' AND subject='P1'").get())
    .toEqual({ actor: 'm1', detail: submitted });
}, 30_000);

it('accepts a bounded, one-line test report through the member protocol', () => {
  expect(readCommand('finish', args).args).toEqual(args);
  expect(readCommand('finish', { summary: 'standalone' }).args).toEqual({ summary: 'standalone' });
});
it.each([null, 2, '', ' ', 'test\ntext', 'a\rb', 'a\0b', 'x'.repeat(1001)])('rejects malformed tested field %#', value => {
  expect(() => readCommand('finish', { ...args, tested: value })).toThrow();
});
it('requires an explicit, boolean workflow decision from the host', async () => {
  run = await mergeRun();
  const options = { board: run.board, runId: run.runId, home: run.home, services: { env: async () => ({}) } };
  expect(() => createMerge({ ...options, inWorkflow: 1 })).toThrow(/inWorkflow/);
  const invalid = createMerge({ ...options, inWorkflow: () => 'true' });
  expect(() => invalid.finish(run.who, args)).toThrow(/boolean/);
});
it('keeps integration and task updates, deferring all broad commands including explicit check', async () => {
  let linked = true;
  run = await mergeRun({ inWorkflow: () => linked, checks: ['exit 42'] });
  run.build('P1', built);
  await expect(run.merge.check(run.who)).rejects.toThrow(/targeted tests/);
  const submission = run.merge.finish(run.who, args);
  linked = false; // A later brief must not change a queued submission.
  await expect(submission).resolves.toMatchObject({ piece: 'P1' });
  expect(run.piece('P1').summary).toContain(tested);
  expect(readFileSync(path.join(run.worktree, 'src/form/form.js'), 'utf8')).toBe(built['src/form/form.js']);
  expect(readFileSync(path.join(run.worktree, run.planFile), 'utf8')).toContain('[x] Add the form');
  linked = true;
  expect(await run.merge.finalCheck(run.who)).toEqual({ deferred: true });
  expect(run.environments).toEqual([]);
  linked = false;
  await expect(run.merge.check(run.who)).rejects.toThrow(/exit code 42/);
  expect(await run.merge.finalCheck(run.who)).toMatchObject({ passed: false });
});
it('P39 blocks B3 hits before a workflow merge and accepts the corrected piece without broad checks', async () => {
  run = await mergeRun({ inWorkflow: () => true, changed: true, checks: ['exit 42'], sharedPaths: ['server/', 'package.json'] });
  const root = path.resolve(import.meta.dirname, '../..');
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const command = pkg.scripts['crew:changed'];
  expect(command).toBe('node scripts/check-crew-boundary.mjs --changed-b3');
  const script = command.replace('scripts/check-crew-boundary.mjs', JSON.stringify(path.join(root, 'scripts/check-crew-boundary.mjs')));
  run.build('P1', {
    'server/feature.js': '// isCrew\n',
    'package.json': JSON.stringify({ scripts: { 'crew:changed': script, 'precrew:changed': 'exit 41' } }),
  });
  await expect(run.merge.finish(run.who, args)).rejects.toThrow(/server\/feature\.js:1  B3/);
  expect(run.integration()).toBe(run.commit);
  expect(run.piece('P1').status).toBe('claimed');
  writeFiles(run.member, { 'server/feature.js': '// fixed\n' });
  git(run.member, 'commit', '-qam', 'address the finding');
  await expect(run.merge.finish(run.who, args)).resolves.toMatchObject({ piece: 'P1' });
  expect(await run.merge.finalCheck(run.who)).toEqual({ deferred: true });
});

it('keeps opted-out workflow pieces free of repository commands', async () => {
  run = await mergeRun({ inWorkflow: () => true, changed: false, checks: ['exit 42'] });
  run.build('P1', built);
  await expect(run.merge.finish(run.who, args)).resolves.toMatchObject({ piece: 'P1' });
  expect(run.environments).toHaveLength(0);
});

it('never invokes a changed-file workflow hook on standalone merges', async () => {
  run = await mergeRun({ changed: true, checks: ['true'] });
  run.build('P1', built);
  await expect(run.finish()).resolves.toMatchObject({ piece: 'P1' });
  expect(await run.merge.finalCheck(run.who)).toEqual({ passed: true });
});

it('rejects missing, failed, overlong and suite-wide evidence before integrating a workflow piece', async () => {
  run = await mergeRun({ inWorkflow: () => true, checks: ['npm run all-suites'] });
  run.build('P1', built);
  for (const value of [undefined, 'passed', ' | passed', 'node --test form.js | ', 'node --test form.js | 0 passed',
    'node --test form.js | 1 failed', 'node --test form.js | 4 passed, 1 failed', 'npm test | passed',
    'true | passed', './mvnw test | passed', './gradlew test | passed', 'npm run build | passed',
    'npm test --workspace ./app | passed', 'npx vitest run --maxWorkers 1 | passed',
    'npx vitest run --maxWorkers=1 | 92 passed', 'npm run all-suites | passed', 'node --test | passed']) {
    await expect(run.merge.finish(run.who, { summary: 'Form', tested: value })).rejects.toThrow(/--tested/);
    expect(run.piece('P1').status).toBe('claimed');
  }
  await expect(run.merge.finish(run.who, { summary: 'x'.repeat(4000), tested })).rejects.toThrow(/4000/);
  expect(run.integration()).toBe(run.commit);
  expect(run.environments).toEqual([]);
  await expect(run.merge.finish(run.who, args)).resolves.toMatchObject({ piece: 'P1' });
});
it('still rejects edits outside the claim in workflow mode', async () => {
  run = await mergeRun({ inWorkflow: () => true, checks: ['exit 42'] });
  run.build('P1', { 'another.txt': 'unrelated' });
  await expect(run.merge.finish(run.who, args)).rejects.toThrow(/outside the piece/);
  expect(run.integration()).toBe(run.commit);
});
it('cannot skip standalone checks by submitting a developer test report', async () => {
  run = await mergeRun({ checks: ['exit 42'] });
  run.build('P1', built);
  await expect(run.merge.finish(run.who, args)).rejects.toThrow(/exit code 42/);
  expect(run.piece('P1').status).toBe('claimed');
  expect(run.integration()).toBe(run.commit);
});
it('refuses a changed path that cannot be reported before the integration ref moves', async () => {
  run = await mergeRun({ inWorkflow: () => true });
  run.build('P1', { 'src/form/a\tfile': 'ambiguous evidence' });
  await expect(run.merge.finish(run.who, args)).rejects.toThrow(/changed file/);
  expect(run.integration()).toBe(run.commit);
  expect(run.piece('P1').status).toBe('claimed');
});
