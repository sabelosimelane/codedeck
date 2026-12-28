/** A07 and A08 use the member command, a durable board, and isolated Git worktrees. */
import { afterEach, describe, expect, it } from 'vitest';
import { planned } from '../test-support/board.js';

const files = {
  'checks/probe.test.js': "import test from 'node:test';\nimport value from './dependency.js';\nimport assert from 'node:assert/strict';\ntest('probe', () => { if (value < 1) throw new Error('probe'); });\ntest('control', () => {});\ntest('cause probe', () => assert.equal(value, 0));\ntest('delayed', () => {});\n",
  'checks/dependency.js': 'export default 1;\n',
  'checks/fixture.json': '{"count":1}\n',
};
const file = 'checks/probe.test.js';
const check = (name = 'probe', changes = {}) => ({
  runner: 'node', cwd: './', file, name, risk: 'totals', purpose: 'focused', reason: null,
  reads: ['checks/fixture.json'], ...changes,
});
const hypothesis = (key, symptoms = ['T1.total']) => ({
  cause: { key, claim: `The ${key} path produces the symptom` }, symptoms,
  prediction: 'The symptom appears in the probe', probe: { file, name: 'probe' }, control: { file, name: 'control' },
  falsifier: 'The symptom disappears while the suspected cause is present', stop: 'Stop once the contrast is recorded',
  purpose: 'cause', paths: [file], separate: null,
});
const basis = (id, kind) => ({
  hypothesis: id, relation: 'supports', explains: ['T1.total'], observation: 'The observed total is wrong', paths: [file], basis: kind,
});
let run;
afterEach(async () => { await run?.close(); run = undefined; });

async function start() {
  const { reuseRun } = await import('../test-support/reuse.js');
  run = await reuseRun({ files, limits: { active: 3 } });
  run.member();
  run.plan([
    planned('totals', ['T1'], ['src/api/']),
    planned('menu', ['T2'], ['checks/dependency.js']),
  ]);
  return run;
}

async function accepted(pending) {
  const response = await pending;
  expect([response.code, response.stderr]).toEqual([0, '']);
  return response.result;
}

describe('adaptive-reuse A07', () => {
  it('deduplicates a race and cancels only explained work, fences late writes and preserves costs through restart', async () => {
    await start();
    const main = await accepted(run.json('m1', 'investigate', { ...hypothesis('arithmetic'), probe: { file, name: 'cause probe' } }));
    const competitor = { ...hypothesis('schema'), probe: { file, name: 'schema probe' } };
    const duplicate = { ...competitor, cause: { ...competitor.cause, claim: 'Different words for the same operation' } };
    const raced = await Promise.all([
      accepted(run.json('m1', 'investigate', competitor)), accepted(run.json('m2', 'investigate', duplicate)),
    ]);
    expect(raced.map(one => one.created).sort()).toEqual([false, true]);
    expect(raced[0].hypothesis).toBe(raced[1].hypothesis);
    const other = raced.find(one => one.created);
    if (run.piece(other.piece).claimed_by === null) await accepted(run.command('m2', ['claim', other.piece]));
    expect(run.piece(other.piece).claimed_by).toBe('m2');
    const queued = await accepted(run.json('m1', 'investigate', { ...hypothesis('queue'), probe: { file, name: 'queue probe' } }));
    const second = await accepted(run.json('m1', 'investigate', { ...hypothesis('menu', ['T1.total', 'T2.menu']), probe: { file, name: 'menu probe' } }));

    const unsupported = await accepted(run.json('m1', 'evidence', basis(main.hypothesis, { kind: 'correlation' })));
    expect(unsupported).toMatchObject({ accepted: false, cancelled: [], stopped: [] });
    expect(run.piece(queued.piece).status).toBe('open');
    expect(run.events('stop_requested')).toHaveLength(0);

    const worker = await run.worker('m2');
    const delayed = run.json('m2', 'test', check('delayed', { purpose: 'repeat', reason: 'Check the competing approach independently' }));
    const pending = await run.execution(delayed);
    const probe = await run.runCheck('m1', check('cause probe'));
    const control = await run.runCheck('m1', check('control'));
    const report = basis(main.hypothesis, { kind: 'contrast', failing: probe.check, control: control.check });
    await run.disconnectAfterStop('m1', report);
    expect(run.board.pendingStops(run.runId())).toEqual([expect.objectContaining({ memberId: 'm2', turn: worker.turn, pieceId: other.piece })]);
    expect(run.piece(other.piece).status).toBe('dropped');
    expect(run.piece(queued.piece).status).toBe('dropped');
    expect(run.piece(second.piece).status).toBe('open');
    const late = await run.command('m2', ['release', '--reason', 'late message']);
    expect(late.code).toBe(3);
    const stray = run.commit('m2', { 'src/api/late.js': 'export default 99;\n' });
    const finish = await run.command('m2', ['finish', '--summary', 'Late result']);
    expect(finish.code).toBe(3);
    expect(run.contains(stray)).toBe(false);
    pending.finish();
    expect((await delayed).code).toBe(3);
    await worker.end({ input: 19, output: 7 });
    expect(run.turns('m2')).toEqual([expect.objectContaining({ outcome: 'stopped', input_tokens: 19, output_tokens: 7 })]);

    const replacement = await run.replacement();
    await run.restartWithRecovery();
    expect(await replacement.ping()).toBe('pong');
    expect(run.board.pendingStops(run.runId())).toEqual([]);
    expect(run.events('stop_confirmed')).toEqual([expect.objectContaining({ body: expect.objectContaining({ via: 'restart' }) })]);
    expect(run.events('evidence').map(row => row.subject)).toEqual([unsupported.evidence, expect.stringMatching(/^E[1-9]\d*$/)]);
    expect(run.piece(second.piece).status).toBe('open');
    expect(run.internal).toEqual([]);
  }, 20_000);
});

describe('adaptive-reuse A08', () => {
  it('shares one invocation and reuses proof across a board note, then reruns for each changed input', async () => {
    await start();
    await accepted(run.command('m2', ['claim', 'P2']));
    const first = run.json('m1', 'test', check());
    const execution = await run.execution(first);
    const before = run.comparisonCount();
    const second = run.json('m2', 'test', check());
    await run.waitForConsumer(before);
    execution.finish();
    expect(await accepted(first)).toMatchObject({ how: 'executed', credited: true });
    expect(await accepted(second)).toMatchObject({ how: 'attached', credited: true });
    expect(run.invocations()).toBe(1);

    await accepted(run.command('m1', ['note', 'add', '--kind', 'fact', '--body', 'Progress only', '--paths', file]));
    expect(await accepted(run.json('m1', 'test', check()))).toMatchObject({ how: 'reused', credited: true });
    expect(run.invocations()).toBe(1);

    run.commit('m1', { 'checks/fixture.json': '{"count":2}\n' });
    expect(await run.runCheck('m1', check())).toMatchObject({ how: 'executed', changed: expect.arrayContaining(['fixture']) });
    run.commit('m1', { 'checks/dependency.js': 'export default 2;\n' });
    expect(await run.runCheck('m1', check())).toMatchObject({ how: 'executed', changed: expect.arrayContaining(['dependency']) });
    const risk = check('probe', { risk: 'other-totals' });
    expect(await run.runCheck('m1', risk)).toMatchObject({ how: 'executed', changed: expect.arrayContaining(['risk']) });
    const command = { ...risk, cwd: 'checks/' };
    expect(await run.runCheck('m1', command)).toMatchObject({ how: 'executed', credited: true });
    run.commit('m1', { [file]: files[file] + '// changed probe\n' });
    expect(await run.runCheck('m1', command)).toMatchObject({ how: 'executed', changed: expect.arrayContaining(['test']) });
    expect(run.invocations()).toBe(6);
    const final = await run.json('m1', 'test', { ...command, purpose: 'final' });
    expect(final.code).not.toBe(0);
    expect(final.stderr).toMatch(/workflow verifier/);
    expect(run.invocations()).toBe(6);
  }, 20_000);

  it('keeps a shared dependency merge from crediting a delayed invocation or its waiter', async () => {
    await start();
    const writer = run.member();
    await accepted(run.command(writer, ['claim', 'P2']));
    const reader = await accepted(run.json('m2', 'investigate', hypothesis('schema')));
    if (run.piece(reader.piece).claimed_by === null) await accepted(run.command('m2', ['claim', reader.piece]));
    const first = run.json('m1', 'test', check());
    const execution = await run.execution(first);
    const before = run.comparisonCount();
    const second = run.json('m2', 'test', check());
    await run.waitForConsumer(before);
    const revision = run.commit(writer, { 'checks/dependency.js': 'export default 9;\n' });
    await run.finish(writer, 'change dependency');
    expect(run.contains(revision)).toBe(true);
    // These are the member commands which pick up the integrated dependency.
    await accepted(run.command('m1', ['update']));
    await accepted(run.command('m2', ['update']));
    execution.finish();
    expect(await accepted(first)).toMatchObject({ credited: false });
    expect(await accepted(second)).toMatchObject({ how: 'stale', credited: false });
    expect(run.events('check_result')).toEqual([expect.objectContaining({ body: expect.objectContaining({ stable: false }) })]);
    expect(await run.runCheck('m1', check())).toMatchObject({ how: 'executed', credited: true });
    expect(run.invocations()).toBe(2);
  }, 20_000);
});
