// One focused check for all who need it: what is shared, what is run again and what counts for nobody.
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Refused } from '../src/board/errors.js';
import { openDatabase } from '../src/board/db.js';
import { checkedRecord } from '../src/board/reuse-records.js';
import { readRows } from '../src/board/rows.js';
import { createChecks } from '../src/checks.js';
import { argvOf, readResult, runFocused } from '../src/focused-test.js';
import { git, repository, temporaryFolder, writeFiles } from '../test-support/repo.js';

const RUN = '11111111-2222-4333-8444-555555555555';
const LINK = { workflowRunId: '99999999-2222-4333-8444-555555555555', stepIndex: 1, attempt: 1 };
// It says that it started, then waits until the test lets it go.
const HELD = `import { test } from 'node:test';
import { appendFileSync, existsSync } from 'node:fs';
test('waits', async () => {
  appendFileSync(process.env.STARTS, 'x');
  while (!existsSync(process.env.GATE)) await new Promise(resolve => setTimeout(resolve, 10));
});
test('is not asked for', () => { appendFileSync(process.env.STARTS, 'other'); });
`;
const VALUE = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { value } from '../src/value.mjs';
test('value is one', () => assert.equal(value, 1));
test.skip('later', () => {});
test('breaks', () => { throw new Error('no such service'); });
`;

const pure = { runner: 'node', cwd: './', file: 'test/value.test.mjs', name: 'value is one', risk: 'behavior', purpose: 'focused', reason: null, reads: [] };
const held = { ...pure, file: 'test/held.test.mjs', name: 'waits' };

let folder;
let main;
let db;
let checks;
let link;
let env;
let claims;
let extra;
const at = id => path.join(folder.root, 'worktrees', id);
const who = memberId => ({ runId: RUN, memberId });
const rows = kind => readRows(db, 'events', { run_id: RUN, kind }).map(row => ({ id: row.subject, actor: row.actor, ...checkedRecord(row) }));
const starts = () => (existsSync(env.STARTS) ? readFileSync(env.STARTS, 'utf8').length : 0);
const release = () => writeFileSync(env.GATE, '');
async function until(what, ready) {
  for (let waited = 0; waited < 10_000; waited += 10) {
    if (ready()) return;
    await new Promise(resolve => { setTimeout(resolve, 10); });
  }
  throw new Error(`never: ${what}`);
}
const run = (memberId, check = pure) => checks.test(who(memberId), check);

const board = {
  read: () => ({ run: { integration_commit: git(main, 'rev-parse', 'main') } }),
  authoriseCheck({ memberId }) {
    const piece = claims.get(memberId);
    if (!piece) throw new Refused('you hold no piece');
    return { run: { id: RUN, round: 1, phase_source: null }, member: { id: memberId, worktree: at(memberId) }, piece: { id: piece } };
  },
};
const create = (given = {}) => createChecks({
  db, runId: RUN, now: () => new Date(), currentLink: () => link, board, home: path.join(folder.root, 'home'),
  environment: async member => ({ ...env, ...extra[member.id] }), processes: undefined, ...given,
});

beforeEach(() => {
  folder = temporaryFolder();
  main = repository(folder.root, {
    'package.json': '{"type":"module"}\n', 'src/value.mjs': 'export const value = 1;\n', 'src/other.mjs': 'export const other = 1;\n',
    'fixtures/data.json': '{}\n', 'test/value.test.mjs': VALUE, 'test/held.test.mjs': HELD,
  });
  for (const id of ['m1', 'm2', 'm3']) git(main, 'worktree', 'add', '-q', '--detach', at(id));
  db = openDatabase(path.join(folder.root, 'home', 'crew.db'));
  link = LINK;
  env = { PATH: process.env.PATH, HOME: folder.root, STARTS: path.join(folder.root, 'starts'), GATE: path.join(folder.root, 'gate') };
  extra = {};
  claims = new Map([['m1', 'P1'], ['m2', 'P2'], ['m3', 'P3']]);
  checks = create();
});
afterEach(async () => {
  release();
  await checks.idle();
  db.close();
  folder.remove();
});

describe('a check that is running', () => {
  it('starts one process for identical requests from two worktrees and credits both', async () => {
    const first = run('m1', held);
    const second = run('m2', held);
    await until('the process started', () => starts() > 0);
    // m3 asks while it runs, well after the others.
    const third = run('m3', held);
    release();
    const replies = await Promise.all([first, second, third]);
    expect(starts()).toBe(1);
    expect(replies.map(one => one.how).sort()).toEqual(['attached', 'attached', 'executed']);
    expect(replies.every(one => one.check === 'C1' && one.credited && one.result === 'pass')).toBe(true);
    expect(rows('check_run')).toHaveLength(1);
    expect(rows('check_run')[0]).toMatchObject({ id: 'C1', why: 'first', previous: null, changed: [], link: LINK, round: 1 });
    expect(rows('check_use').map(({ id, how, changed }) => ({ id, how, changed }))).toEqual([
      { id: 'C1', how: 'attached', changed: [] }, { id: 'C1', how: 'attached', changed: [] }]);
  });

  it('gives no credit to a waiter whose own inputs moved meanwhile', async () => {
    const first = run('m1', held);
    await until('the process started', () => starts() > 0);
    const second = run('m2', held);
    // Its identity is read before the edit.
    await new Promise(resolve => { setTimeout(resolve, 500); });
    writeFiles(at('m2'), { 'src/value.mjs': 'export const value = 2;\n' });
    release();
    expect(await first).toMatchObject({ how: 'executed', credited: true });
    const stale = await second;
    expect(stale).toMatchObject({ check: 'C1', how: 'stale', credited: false });
    expect(stale.changed.length).toBeGreaterThan(0);
    expect(stale.next).toContain('Your inputs changed');
    expect(rows('check_use')).toMatchObject([{ actor: 'm2', how: 'stale', changed: stale.changed, comparison: null }]);
  });

  it.each([['ended', null], ['was replaced by another', 'P9']])('refuses a waiter whose claim %s and records no use', async (_what, piece) => {
    const first = run('m1', held);
    await until('the process started', () => starts() > 0);
    const second = run('m2', held);
    const refused = expect(second).rejects.toThrow(Refused);
    await new Promise(resolve => { setTimeout(resolve, 500); });
    claims.set('m2', piece);
    release();
    await refused;
    expect(await first).toMatchObject({ credited: true });
    expect(rows('check_use')).toEqual([]);
  });

  it('refuses a waiter that claimed the same piece again meanwhile: its result was for the claim that ended', async () => {
    const claimed = () => db.prepare('INSERT INTO events (run_id, at, actor, kind, subject, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(RUN, new Date().toISOString(), 'm2', 'claim', 'P2', '');
    claimed();
    const first = run('m1', held);
    await until('the process started', () => starts() > 0);
    const refused = expect(run('m2', held)).rejects.toThrow(Refused);
    await new Promise(resolve => { setTimeout(resolve, 500); });
    claimed();
    release();
    await refused;
    await first;
    expect(rows('check_use')).toEqual([]);
  });

  it('keeps the result for the others when the claim of the one who started it ends', async () => {
    const refused = expect(run('m1', held)).rejects.toThrow(Refused);
    await until('the process started', () => starts() > 0);
    const second = run('m2', held);
    await new Promise(resolve => { setTimeout(resolve, 500); });
    claims.delete('m1');
    release();
    await refused;
    expect(await second).toMatchObject({ how: 'attached', credited: true });
    expect(starts()).toBe(1);
  });

  it('credits nobody when the inputs of the run itself moved', async () => {
    const first = run('m1', held);
    await until('the process started', () => starts() > 0);
    const second = run('m2', held);
    await new Promise(resolve => { setTimeout(resolve, 500); });
    writeFiles(at('m1'), { 'src/value.mjs': 'export const value = 2;\n' });
    release();
    expect(await first).toMatchObject({ how: 'executed', result: 'pass', credited: false });
    expect(await second).toMatchObject({ how: 'stale', credited: false, changed: [] });
    expect(rows('check_result')).toMatchObject([{ result: 'pass', stable: false }]);
    // The unstable receipt is no proof for a later request either.
    expect(await run('m2', held)).toMatchObject({ check: 'C2', how: 'executed', credited: true, previous: 'C1' });
    expect(rows('check_run')[1]).toMatchObject({ why: 'no_credit' });
  });

  it('is not shared with other inputs: both run', async () => {
    writeFiles(at('m2'), { 'src/other.mjs': 'export const other = 2;\n' });
    const both = [run('m1', held), run('m2', held)];
    await until('both started', () => starts() === 2);
    release();
    expect((await Promise.all(both)).map(one => one.how)).toEqual(['executed', 'executed']);
  });

  it('lets its waiters go when the execution breaks', async () => {
    let fail;
    let calls = 0;
    checks = create({ execute: () => { calls += 1; return new Promise((_resolve, reject) => { fail = reject; }); } });
    const both = [run('m1'), run('m2')];
    await until('it began', () => fail !== undefined);
    await new Promise(resolve => { setTimeout(resolve, 500); });
    fail(new Error('the program could not be started'));
    const replies = await Promise.all(both);
    expect(calls).toBe(1);
    expect(replies.every(one => one.result === 'error' && !one.credited && one.output.includes('could not be started'))).toBe(true);
    expect(rows('check_result')).toMatchObject([{ result: 'error', exitCode: null }]);
  });

  it('ends with the crew as interrupted', async () => {
    const stop = new AbortController();
    checks = create({ signal: () => stop.signal });
    const first = run('m1', held);
    await until('the process started', () => starts() > 0);
    stop.abort();
    expect(await first).toMatchObject({ result: 'interrupted', credited: false });
  });
});

describe('a receipt', () => {
  it('is reused by each consumer with a record of its own and without a run', async () => {
    await run('m1');
    expect(await run('m2')).toMatchObject({ check: 'C1', how: 'reused', result: 'pass', credited: true, changed: [], output: null });
    expect(await run('m3')).toMatchObject({ check: 'C1', how: 'reused' });
    expect(rows('check_run')).toHaveLength(1);
    expect(rows('check_use').map(({ id, actor, how }) => [id, actor, how])).toEqual([['C1', 'm2', 'reused'], ['C1', 'm3', 'reused']]);
  });

  it('is reused over an unrelated change, with the comparison that shows it', async () => {
    await run('m1');
    writeFiles(at('m2'), { 'src/other.mjs': 'export const other = 2;\n' });
    expect(await run('m2')).toMatchObject({ how: 'reused', credited: true });
    const [{ comparison }] = rows('check_use');
    expect(comparison).toMatchObject({ files: ['src/other.mjs'] });
    expect(comparison.from).not.toBe(comparison.to);
  });

  it.each([
    ['dependency', () => writeFiles(at('m2'), { 'src/value.mjs': 'export const value = 1; // checked\n' }), {}],
    ['test', () => writeFiles(at('m2'), { 'test/value.test.mjs': `${VALUE}\n// changed\n` }), {}],
    ['fixture', () => writeFiles(at('m2'), { 'fixtures/data.json': '{"a":1}\n' }), {}],
    ['configuration', () => writeFiles(at('m2'), { 'package.json': '{"type":"module","private":true}\n' }), {}],
    ['environment', () => { extra.m2 = { REGION: 'north' }; }, {}],
    ['toolchain', () => writeFiles(at('m2'), { 'node_modules/.package-lock.json': '{"packages":{}}\n' }), {}],
    ['base', () => {
      writeFiles(main, { 'src/other.mjs': 'export const other = 3;\n' });
      git(main, 'commit', '-qam', 'Move on');
      git(at('m2'), 'checkout', '-q', '--detach', 'main');
    }, {}],
    ['risk', () => {}, { risk: 'migration' }],
    ['coverage', () => {}, { reads: ['fixtures/data.json', 'src/other.mjs'] }],
  ])('is not reused after a change of %s, which is named', async (dimension, change, asked) => {
    const check = { ...pure, reads: ['fixtures/data.json'] };
    await run('m1', check);
    change();
    const again = await run('m2', { ...check, ...asked });
    expect(again).toMatchObject({ check: 'C2', how: 'executed', credited: true, previous: 'C1' });
    expect(again.changed).toContain(dimension);
    expect(rows('check_run')[1]).toMatchObject({ why: 'invalidated', previous: 'C1', changed: again.changed });
    // Asking again under the changed inputs finds the new receipt.
    expect(await run('m2', { ...check, ...asked })).toMatchObject({ check: 'C2', how: 'reused' });
  });

  it('is not reused over any change when what the test reads is not known in full', async () => {
    release();
    await run('m1', held);
    writeFiles(at('m2'), { 'src/other.mjs': 'export const other = 2;\n' });
    expect(await run('m2', held)).toMatchObject({ check: 'C2', how: 'executed', previous: 'C1', changed: ['dependency_map'] });
  });

  it('gives no credit over a changed file whose path cannot be recorded, and does not break', async () => {
    await run('m1');
    writeFiles(at('m2'), { 'src/a\\b.txt': 'x\n' });
    expect(await run('m2')).toMatchObject({ check: 'C2', how: 'executed', previous: 'C1', changed: ['dependency_map'] });
  });

  it('is found again when the inputs are back, though a newer one exists', async () => {
    await run('m1');
    writeFiles(at('m2'), { 'src/value.mjs': 'export const value = 1; // checked\n' });
    await run('m2');
    expect(await run('m3')).toMatchObject({ check: 'C1', how: 'reused' });
  });

  it('of another workflow run gives nothing', async () => {
    await run('m1');
    link = { ...LINK, workflowRunId: '88888888-2222-4333-8444-555555555555' };
    expect(await run('m2')).toMatchObject({ check: 'C2', how: 'executed', previous: null });
    expect(rows('check_run')[1].why).toBe('first');
  });

  it.each([
    ['fail', 'value is one', { 'src/value.mjs': 'export const value = 2;\n' }],
    ['skip', 'later', {}],
    ['error', 'breaks', {}],
    ['error', 'there is no such test', {}],
  ])('that is a %s (%s) gives no credit and runs again', async (result, name, files) => {
    for (const id of ['m1', 'm2']) writeFiles(at(id), files);
    const first = await run('m1', { ...pure, name });
    expect(first).toMatchObject({ result, credited: false, how: 'executed' });
    expect(first.output).toContain(path.join('checks', 'C1.log'));
    expect(await run('m2', { ...pure, name })).toMatchObject({ check: 'C2', result, credited: false, how: 'executed' });
    expect(rows('check_run')[1]).toMatchObject({ why: 'no_credit', previous: 'C1' });
    expect(rows('check_use')).toEqual([]);
  });

  it('that a failure on the same inputs contradicts counts for nobody, whichever came first', async () => {
    const outcomes = ['ok', 'not ok', 'ok', 'ok'];
    checks = create({ execute: async () => {
      const word = outcomes.shift();
      return { code: word === 'ok' ? 0 : 1, signal: null, ended: null, output: `${word} 1 - value is one\ncode: 'ERR_ASSERTION'\n` };
    } });
    expect(await run('m1')).toMatchObject({ result: 'pass', credited: true });
    expect(await run('m1', { ...pure, purpose: 'repeat', reason: 'it looked unsteady' })).toMatchObject({ result: 'fail', credited: false });
    const after = await run('m2');
    expect(after).toMatchObject({ how: 'executed', result: 'pass', credited: false });
    expect(after.next).toContain('has failed on the same inputs');
    // Not even that newer pass is taken up.
    expect(await run('m3')).toMatchObject({ how: 'executed', credited: false });
  });

  it('is passed over by a deliberate repetition, which neither attaches nor is reused away', async () => {
    const repeat = { ...held, purpose: 'repeat', reason: 'measure how steady it is' };
    const all = [run('m1', held)];
    await until('the first started', () => starts() === 1);
    all.push(run('m2', repeat));
    await until('the second started', () => starts() === 2);
    release();
    await Promise.all(all);
    expect(await run('m3', repeat)).toMatchObject({ check: 'C3', how: 'executed' });
    expect(starts()).toBe(3);
    expect(rows('check_run').slice(1).map(({ why, request }) => [why, request.reason])).toEqual([
      ['repeat', 'measure how steady it is'], ['repeat', 'measure how steady it is']]);
  });
});

describe('who may ask', () => {
  it('runs nothing without a claim', async () => {
    claims.delete('m1');
    await expect(run('m1')).rejects.toThrow(Refused);
    expect(rows('check_run')).toEqual([]);
  });

  it('runs nothing when the claim ends while the inputs are read', async () => {
    const asked = expect(run('m1')).rejects.toThrow(Refused);
    claims.delete('m1');
    await asked;
    expect(rows('check_run')).toEqual([]);
  });

  it.each(['final', 'independent', 'heldout'])('leaves a %s check to the verifier', async purpose => {
    await expect(run('m1', { ...pure, purpose })).rejects.toThrow('belongs to the workflow verifier');
    expect(rows('check_run')).toEqual([]);
  });

  it('refuses a test file that a link leads to outside the checkout', async () => {
    writeFiles(folder.root, { 'outside/value.test.mjs': VALUE });
    symlinkSync(path.join(folder.root, 'outside'), path.join(at('m1'), 'linked'));
    await expect(run('m1', { ...pure, file: 'linked/value.test.mjs' })).rejects.toThrow(/leads out of your worktree/);
  });
});

it('marks a check a killed crew left as interrupted, once, and runs it again', async () => {
  // The first program never gets to record its result.
  create({ execute: () => new Promise(() => {}) }).test(who('m1'), pure).catch(() => { /* It never ends. */ });
  await until('it was recorded', () => rows('check_run').length === 1);
  checks.recover();
  checks.recover();
  expect(rows('check_result')).toMatchObject([{ id: 'C1', result: 'interrupted', exitCode: null, durationMs: null, stable: false }]);
  expect(await run('m2')).toMatchObject({ check: 'C2', how: 'executed', credited: true, previous: 'C1' });
});

it('does not take a check that still runs for a leftover', async () => {
  const first = run('m1', held);
  await until('the process started', () => starts() > 0);
  checks.recover();
  release();
  expect(await first).toMatchObject({ result: 'pass', credited: true });
  expect(rows('check_result')).toHaveLength(1);
});

describe('the command', () => {
  const hostile = '$(touch hacked) `touch hacked`; touch hacked | "x" .* [a] --watch';

  it('keeps a hostile name and path as arguments, without a shell', async () => {
    const file = "test/a b; touch hacked $(x)'.test.mjs";
    writeFiles(at('m1'), { [file]: `import { test } from 'node:test';\ntest(${JSON.stringify(hostile)}, () => {});\n` });
    expect(await run('m1', { ...pure, file, name: hostile })).toMatchObject({ result: 'pass', credited: true });
    for (const folder_ of [at('m1'), path.join(at('m1'), 'test')]) expect(existsSync(path.join(folder_, 'hacked'))).toBe(false);
  });

  it('runs the file that was asked for, not one its name matches as a pattern', async () => {
    const body = "import { test } from 'node:test';\ntest('one', () => {});\n";
    const none = "import { test } from 'node:test';\ntest('another', () => {});\n";
    for (const [file, neighbour] of [['test/x[ab].test.mjs', 'test/xa.test.mjs'], ['test/(a)/w*?.test.mjs', 'test/(a)/wzz.test.mjs']]) {
      writeFiles(at('m1'), { [file]: none, [neighbour]: body });
      expect(await run('m1', { ...pure, file, name: 'one' })).toMatchObject({ result: 'error', credited: false });
      writeFiles(at('m1'), { [file]: body, [neighbour]: none });
      expect(await run('m1', { ...pure, file, name: 'one' })).toMatchObject({ result: 'pass', credited: true });
    }
  });

  it.each([
    ['test/{a,b}.test.mjs', /cannot take a path with a brace/],
    ['test/a\\b.test.mjs', /check\.file must be a repository path/],
  ])('refuses %s, which node cannot take literally', async (file, why) => {
    writeFiles(at('m1'), { [file]: VALUE });
    await expect(run('m1', { ...pure, file })).rejects.toThrow(why);
    expect(rows('check_run')).toEqual([]);
  });

  it('gives the test no access to the board', async () => {
    env.CREW_TOKEN = 'invented-token';
    env.CREW_SOCKET = '/srv/app/crew.sock';
    writeFiles(at('m1'), { 'test/env.test.mjs': `import { test } from 'node:test';
test('env', () => { throw new Error(['CREW_TOKEN', 'CREW_SOCKET'].map(key => String(process.env[key])).join()); });
` });
    const { output } = await run('m1', { ...pure, file: 'test/env.test.mjs', name: 'env' });
    expect(output).toContain('undefined,undefined');
    expect(output).not.toContain('invented-token');
  });

  it('is built per runner, with one worker and the name as a literal', () => {
    expect(argvOf({ ...pure, name: 'a.b' })).toEqual([process.execPath, '--test', '--test-reporter=tap', '--test-name-pattern=^a\\.b$', './test/value.test.mjs']);
    expect(argvOf({ ...pure, runner: 'vitest', cwd: 'app/', file: 'app/t/x.test.js', name: 'a (b)' })).toEqual(
      ['npx', '--no-install', 'vitest', 'run', '--maxWorkers=1', '--reporter=verbose', './t/x.test.js', '--testNamePattern=(?:^| )a \\(b\\)$']);
    expect(argvOf({ ...pure, runner: 'pytest', file: '-x/test_a.py', name: 'test_a' })).toEqual(['python3', '-m', 'pytest', '-v', './-x/test_a.py::test_a']);
  });

  it('runs a real vitest test by its name', async () => {
    const cwd = path.resolve(import.meta.dirname, '..');
    const ran = await runFocused({
      argv: argvOf({ ...pure, runner: 'vitest', cwd: 'crew/', file: 'crew/__tests__/paths.test.js', name: 'no test has this name' }), cwd, env: process.env });
    expect(ran.output).toMatch(/skipped/);
    expect(readResult({ runner: 'vitest', file: 'crew/__tests__/paths.test.js', name: 'no test has this name', ...ran })).toBe('error');
  }, 30_000);

  it.each([['has ended', 'setTimeout(() => process.exit(0), 200)', 60_000, null], ['took too long', 'setTimeout(() => {}, 60000)', 300, 'timeout']])(
    'does not wait for a process of its own session when the test %s', async (_what, then, timeoutMs, ended) => {
      const started = performance.now();
      const ran = await runFocused({
        argv: [process.execPath, '-e', `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'inherit', detached: true }).unref(); console.log('said'); ${then}`],
        cwd: folder.root, env, timeoutMs });
      expect(ran).toMatchObject({ ended, output: 'said\n' });
      expect(performance.now() - started).toBeLessThan(5000);
    }, 15_000);

  it('ends a run that takes too long, with all it started', async () => {
    const marker = path.join(folder.root, 'late');
    const ran = await runFocused({
      argv: [process.execPath, '-e', `require('child_process').spawn('sh', ['-c', 'sleep 1; touch ${marker}'], { stdio: 'inherit' }); setTimeout(() => {}, 60000)`],
      cwd: folder.root, env, timeoutMs: 300 });
    expect(ran.ended).toBe('timeout');
    await new Promise(resolve => { setTimeout(resolve, 1200); });
    expect(existsSync(marker)).toBe(false);
  });
});

describe('the reading of an output', () => {
  const files = { node: 'test/a.test.mjs', vitest: 'app/t/a.test.js', pytest: 'tests/test_a.py' };
  const read = (runner, output, code) => readResult({ runner, file: files[runner], name: 'adds a row', code, signal: null, output });
  it.each([
    ['node', 'ok 1 - adds a row', 0, 'pass'],
    ['node', 'ok 1 - adds a row # SKIP', 0, 'skip'],
    ['node', "not ok 1 - adds a row\n code: 'ERR_ASSERTION'", 1, 'fail'],
    ['node', "not ok 1 - adds a row\n error: 'no such module'", 1, 'error'],
    ['node', 'ok 1 - /srv/app/test/a.test.mjs', 0, 'error'],
    ['node', 'ok 1 - adds a row\nok 2 - adds a row', 0, 'error'],
    ['node', 'ok 1 - adds a row', 1, 'error'],
    ['vitest', ' ✓ t/a.test.js > rows > adds a row 12ms', 0, 'pass'],
    ['vitest', ' ↓ t/a.test.js > rows > adds a row', 0, 'skip'],
    ['vitest', ' × t/a.test.js > rows > adds a row 3ms\nAssertionError: expected 1 to be 2', 1, 'fail'],
    ['vitest', ' × t/a.test.js > rows > adds a row 3ms\nTypeError: x is undefined', 1, 'error'],
    ['vitest', ' ✓ t/a.test.js > rows > also adds a row 1ms', 0, 'error'],
    ['vitest', ' ✓ t/a.test.jsx > rows > adds a row 1ms', 0, 'error'],
    ['vitest', ' ✓ |unit| t/a.test.js > adds a row 1ms', 0, 'pass'],
    ['pytest', 'tests/other_test_a.py::adds a row PASSED      [100%]', 0, 'error'],
    ['pytest', 'tests/test_a.py::adds a row PASSED      [100%]', 0, 'pass'],
    ['pytest', 'tests/test_a.py::adds a row FAILED      [100%]\nE   assert 1 == 2', 1, 'fail'],
    ['pytest', 'tests/test_a.py::adds a row SKIPPED (later)  [100%]', 0, 'skip'],
    ['pytest', '', 5, 'error'],
  ])('%s: %j with code %i is %s', (runner, output, code, expected) => {
    expect(read(runner, output, code)).toBe(expected);
  });

  it('takes no result from a run that was ended', () => {
    expect(readResult({ runner: 'node', file: files.node, name: 'adds a row', code: null, signal: 'SIGTERM', output: 'ok 1 - adds a row' })).toBe('error');
  });
});
