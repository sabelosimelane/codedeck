/**
 * The decisions of an owner, from a member's question to the change that follows from the answer (Spec §12
 * C01 to C03): the real board and its program, the relay, the journal in SQLite and the routes over local
 * HTTP. helpers/adaptive-journeys.js says what is scripted. The reply of the board is lost once, and the
 * server starts again before it reads what became of the decision.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { action, answerAll, close, decide, preview, processesOf, product, recorded, restart, run, shown, start, startStage, turns, verify, waitForRun, whileWorking } from './helpers/adaptive-journeys.js';

let stage;
afterEach(async () => { if (stage) await close(stage); stage = null; });

const members = async ({ status, ask, inbox, plan, deliver, once, record }) => {
  if (once('asked')) {
    ask('--question', 'Array or map for the lookup?', '--kind', 'technical', '--targets', 'R1', '--recommended', 'A map', '--undo', 'Change one private function');
    ask('--question', 'Keep or remove old exports?', '--kind', 'behaviour', '--targets', 'R1', '--recommended', 'Keep them', '--option', 'Keep them', '--option', 'Remove them');
    ask('--question', 'May the partner folder be read?', '--kind', 'permission', '--targets', 'R1');
    return;
  }
  record('told', inbox());
  if (status.holds?.kind === 'split') {
    plan('One line of one file', [
      { key: 'say', title: 'Say what happens', goal: 'The file says what happens to old exports', covers: ['T1'], paths: ['retention.txt', 'tests/'], depends_on: [] },
    ]);
  }
  deliver('say', { test: 'tests/retention.test.cjs', body: "test('says', () => assert.match(read('retention.txt'), /remove/));\n", change: { 'retention.txt': 'old exports: remove\n' } });
};

const question = async words => (await shown(stage)).clarifications.find(one => one.prompt.startsWith(words));
const command = ({ questionId, generation, revision }, answer) => ({ operationId: randomUUID(), questionId, generation, revision, answer });
const asks = words => whileAsking(() => run(stage).inputRequest?.questions?.includes(words));
const whileAsking = async check => { await expect.poll(async () => Boolean(await check()), { timeout: 30_000, interval: 100 }).toBe(true); };

async function launch(agentsDecide) {
  stage = await startStage({ files: { 'retention.txt': 'old exports: undecided\n' }, members, agentsDecide });
  const input = 'Say in retention.txt what happens to old exports.';
  const requestId = randomUUID();
  const { body } = await preview(stage, input, requestId);
  expect(body.ready, JSON.stringify(body)).toBe(true);
  const started = await start(stage, input, { digest: body.digest, requestId });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  stage.runId = started.body.id;
}

it('adaptive-owner-question: a stage ends only after every program the server had started', async () => {
  stage = await startStage({ files: { 'retention.txt': 'old exports: undecided\n' }, members });
  const { root } = stage;
  // As a call to the members' program: only its environment says which stage it belongs to.
  const call = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { env: { JOURNEY_STAGE: root }, stdio: 'ignore' });
  await once(call, 'spawn');
  await close(stage);
  stage = null;
  expect(processesOf({ root })).toEqual([]);
  expect(existsSync(root)).toBe(false);
}, 30_000);

describe('adaptive-owner-question journey', () => {
  it.each([true, false])('takes one decision at a time to the board, once, across a lost reply and a restart (agents decide: %s)', async agentsDecide => {
    await launch(agentsDecide);
    if (!agentsDecide) {
      // The control: with automation off the technical choice waits as well, for the usual answer.
      await asks('Array or map');
      expect((await answerAll(stage, 'A map')).status).toBe(200);
    }
    await asks('Keep or remove');
    const before = turns(stage).length;
    expect((await answerAll(stage, 'Proceed with your recommendations.')).status).toBe(409);

    const keep = await question('Keep');
    const may = await question('May');
    expect([keep.state, may.state, may.acceptable]).toEqual(['open', 'open', false]);
    // The same operation on another question, and a changed retry, are refused; an equal one is replayed.
    const chosen = command(keep, 'Remove them');
    const take = stage.program.recoveryAnswer;
    let lost = 0;
    stage.program.recoveryAnswer = async given => {
      const reply = await take(given);
      if (lost === 0) { lost += 1; throw new Error(`the reply was lost: ${reply.state}`); }
      return reply;
    };
    const [first, again] = await Promise.all([decide(stage, chosen), decide(stage, chosen)]);
    expect([first.status, again.status].sort()).toEqual([200, 201]);
    expect((await decide(stage, { ...chosen, answer: 'Keep them' })).status).toBe(409);
    expect((await decide(stage, { ...command(may, 'Remove them'), operationId: chosen.operationId })).status).toBe(409);
    await whileAsking(() => lost === 1);

    await restart(stage);
    await whileAsking(async () => (await question('Keep')).state === 'applied');
    expect((await question('May')).state).toBe('open');
    expect(turns(stage)).toHaveLength(before);
    if (run(stage).status === 'interrupted') expect((await action(stage, 'resume')).status).toBe(200);

    // The terminal goes on with the first answer before the second is given: until then it still shows both.
    await whileAsking(() => { const { questions } = run(stage).inputRequest ?? {}; return questions?.includes('May the partner') && !questions.includes('Keep or remove'); });
    expect((await decide(stage, command(await question('May'), 'No'))).status).toBe(201);
    await whileAsking(() => run(stage).status !== 'needs_input');
    const judged = await verify(stage, { proofs: { R1: 'The file says that old exports are removed' } });
    expect(product(stage, 'retention.txt')).toBe('old exports: remove\n');
    await judged.pass();
    await waitForRun(stage, ['complete', 'needs_input', 'error', 'stopped']);
    expect(run(stage).status, run(stage).error).toBe('complete');

    const view = await shown(stage);
    expect(view.clarifications.map(one => [one.state, one.answer])).toEqual([['applied', 'Remove them'], ['applied', 'No']]);
    expect(view).toMatchObject({ openQuestions: 0, nextQuestionId: null });
    const told = recorded(stage, 'told').flat().join('\n');
    expect(told.match(/Remove them/g)).toHaveLength(1);
    expect(told).toMatch(/grants no access: No/);
  }, 90_000);
});
