/**
 * What goes on while the owner has not answered, from the request to the verified task (Adaptive clarifications
 * §12 C04 and C05, §12.2): the real board and its program, Git, tmux, the relay, the journal in SQLite and the
 * routes over local HTTP. helpers/adaptive-journeys.js says what is scripted.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
  action, board, changedFiles, close, crash, decide, describe as describeStage, mainStatus, mark, marked, preview, product, recorded, restart, run, shown, start, startStage, turns,
  until, verify, waitForRun, whileWorking,
} from './helpers/adaptive-journeys.js';

let stage;
afterEach(async () => { if (stage) await close(stage); stage = null; });

async function launch(members, input, files = {}) {
  stage = await startStage({ files, members });
  const requestId = randomUUID();
  const { body } = await preview(stage, input, requestId);
  expect(body.ready, JSON.stringify(body)).toBe(true);
  const started = await start(stage, input, { digest: body.digest, requestId });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  stage.runId = started.body.id;
  return body.adaptive;
}
const merged = () => board(stage).events('merged').map(({ subject }) => board(stage).pieces.find(piece => piece.id === subject)?.title).filter(Boolean);
const states = async () => Object.fromEntries((await shown(stage)).work.items.map(item => [item.text, item.state]));
const answer = async (words, text) => {
  const { questionId, generation, revision } = (await shown(stage)).clarifications.find(one => one.prompt.startsWith(words));
  const reply = await decide(stage, { operationId: randomUUID(), questionId, generation, revision, answer: text });
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
};
/** The members wait for exactly these questions and nothing is left to build: right after an answer something still is. */
const idle = asked => until(async () => {
  const { work } = await shown(stage);
  return run(stage).status === 'needs_input' && work?.waiting === 'answers' && work.asked.join() === asked.join()
    && !work.items.some(item => ['ready', 'building'].includes(item.state)) && work;
}, `an idle wait for ${asked}`, 40_000, async () => `${JSON.stringify((await shown(stage)).work)}\n${await describeStage(stage)}`);
const built = name => existsSync(path.join(run(stage).worktreePath, name));

const shipment = async ({ status, holding, ask, plan, deliver, refusal, record, pieces, mark, marked, once, until }) => {
  const names = ['carton', 'caption', 'partner', 'weight', 'volume'];
  if (status.holds?.kind === 'split') {
    ask('--question', 'Which carton is the default?', '--kind', 'behaviour', '--targets', 'R1', '--dependants', 'R2', '--recommended', 'Large');
    ask('--question', 'May the partner see the shipment?', '--kind', 'permission', '--targets', 'R3');
    plan('One piece each', names.map((key, index) => ({
      key, title: key, goal: 'Build ' + key, covers: ['T' + (index + 1)], paths: [key + '.txt', 'tests/' + key + '.test.cjs'], depends_on: key === 'caption' ? ['carton'] : [],
    })), [{ piece: 'volume', config: 'builder', reason: 'No comparable timing yet', handoff: 'Calculate the volume', abstain: true }]);
  }
  for (const one of pieces().filter(({ status: state, waits_for: waits }) => state === 'open' && waits.length > 0)) record('refused', [one.title, refusal('claim', one.id)]);
  let holds = holding();
  if (!holds) {
    if (!pieces().some(one => one.status === 'open' && refusal('claim', one.id) === null)) return;
    holds = holding();
  }
  // One piece a turn: the rest needs turns that begin while the questions are open.
  const { title } = holds;
  if (title === 'weight' && once('weighing')) await until('the weight may be built', () => marked('go'));
  record('built', title);
  const text = { carton: 'large', caption: 'large carton', partner: 'access: off' }[title] ?? 'calculated';
  deliver(title, { test: 'tests/' + title + '.test.cjs', body: "test('" + title + "', () => assert.equal(read('" + title + ".txt'), '" + text + "\\n'));\n", change: { [title + '.txt']: text + '\n' } });
  mark('done-' + title);
};
const REQUEST = ['Resolve these.', '1. Set the default carton', '2. Show the carton in the caption', '3. Settle what the partner sees', '4. Calculate the weight', '5. Calculate the volume'].join('\n');

describe('adaptive-ready-work journey', () => {
  it('merges what is ready before any reply, waits without a turn over a restart and a crash, and builds the rest in order', async () => {
    await launch(shipment, REQUEST);
    await whileWorking(stage, () => marked(stage, 'weighing'), 'the weight was begun');
    await whileWorking(stage, async () => (await shown(stage)).work?.items.some(item => item.state === 'building'), 'the host showed the work');
    const view = await shown(stage);
    expect(view).toMatchObject({ openQuestions: 2, delivery: 'working', work: { waiting: null, asked: [], total: 5 } });
    expect(view.work.items.map(item => [item.state, item.questionIds])).toEqual([['held', ['Q1']], ['held', ['Q1']], ['held', ['Q2']], ['building', []], ['ready', []]]);
    mark(stage, 'go');

    const waiting = await idle(['Q1', 'Q2']);
    expect(waiting.items.map(item => item.state)).toEqual(['held', 'held', 'held', 'built', 'built']);
    expect(merged()).toEqual(['weight', 'volume']);
    expect(['weight', 'volume', 'carton', 'caption', 'partner'].map(name => built(`${name}.txt`))).toEqual([true, true, false, false, false]);
    expect(Object.fromEntries(recorded(stage, 'refused'))).toEqual({
      carton: expect.stringContaining('Q1'), caption: expect.stringContaining('Q1'), partner: expect.stringContaining('Q2'),
    });
    const spent = turns(stage).length;
    const { started, dispatches } = stage;
    const before = [started.length, dispatches.length];

    // Only the server starts again: the same terminal waits on, and the page still shows both sides.
    await restart(stage);
    await delay(1500);
    expect((await shown(stage)).work).toEqual(waiting);
    expect([turns(stage).length, started.length, dispatches.length]).toEqual([spent, ...before]);

    // Everything dies while it waits. Resume asks the same two questions again and pays for no turn.
    await crash(stage);
    expect((await action(stage, 'resume')).status).toBe(200);
    await until(() => run(stage).status === 'running', 'the run to go on', 20_000);
    await idle(['Q1', 'Q2']);
    expect((await shown(stage)).clarifications).toHaveLength(2);
    expect(turns(stage)).toHaveLength(spent);

    // A refusal settles its own item only.
    await answer('May the partner', 'No');
    await idle(['Q1']);
    expect(product(stage, 'partner.txt')).toBe('access: off\n');
    expect(built('carton.txt')).toBe(false);
    await answer('Which carton', 'Large');
    await until(() => run(stage).status !== 'needs_input', 'the terminal to go on', 20_000);
    const judged = await verify(stage, { proofs: Object.fromEntries([1, 2, 3, 4, 5].map(n => [`R${n}`, `Item ${n} is as asked`])) });
    expect(merged()).toEqual(['weight', 'volume', 'partner', 'carton', 'caption']);
    expect(recorded(stage, 'built')).toEqual(merged());
    expect(new Set(Object.values(await states()))).toEqual(new Set(['built']));
    await judged.pass();
    await waitForRun(stage, ['complete', 'needs_input', 'error', 'stopped']);
    expect(run(stage).status, run(stage).error).toBe('complete');
    expect(mainStatus(stage)).toBe('');
  }, 150_000);

  it('leaves a stopped run stopped when the answer comes, until Resume', async () => {
    await launch(shipment, REQUEST);
    mark(stage, 'go');
    await idle(['Q1', 'Q2']);
    const spent = turns(stage).length;
    expect((await action(stage, 'stop')).status).toBe(200);
    await answer('Which carton', 'Large');
    await delay(1500);
    expect(run(stage).status).toBe('stopped');
    expect(turns(stage)).toHaveLength(spent);
    expect((await shown(stage)).clarifications.find(one => one.prompt.startsWith('Which')).state).toBe('answered');
    expect(built('carton.txt')).toBe(false);

    expect((await action(stage, 'resume')).status).toBe(200);
    await until(() => built('caption.txt'), 'the released work to be built', 40_000, () => `${run(stage).status} ${JSON.stringify(stage.warnings)}`);
    await idle(['Q2']);
    expect(merged()).toEqual(['weight', 'volume', 'carton', 'caption']);
  }, 120_000);

  it('diagnoses the clear symptom while a permission and an unclear request wait, with no preview and no edit', async () => {
    const adaptive = await launch(async ({ status, ask, holding, explain, plan, pieces, refusal, record, mark }) => {
      if (status.holds?.kind === 'split') {
        ask('--question', 'May I open the preview?', '--kind', 'permission', '--targets', 'R2');
        ask('--question', 'What should be better about group booking, and with what result?', '--kind', 'intake', '--targets', 'R3');
        plan('One each', ['sum', 'preview', 'booking'].map((key, index) => ({ key, title: key, goal: 'Explain ' + key, covers: ['T' + (index + 1)], paths: [key + '/'], depends_on: [] })));
      }
      for (const one of pieces().filter(({ waits_for: waits }) => waits.length > 0)) record('refused', [one.title, refusal('claim', one.id)]);
      for (const one of pieces().filter(({ status: state, waits_for: waits }) => state === 'open' && waits.length === 0)) if (refusal('claim', one.id) === null) break;
      const holds = holding();
      if (!holds) return;
      if (holds.title === 'preview') mark('previewed');
      const add = input => input + 4;
      record('observed', [add('3'), add(3)]);
      explain('Cause: "3" is text. Evidence: "3" + 4 gives 34 and 3 + 4 gives 7. Scope: the sum.');
    }, ['1. Why does adding four to "3" show 34?', '2. Why does the preview look wrong?', '3. Why is group booking not better?'].join('\n'));
    expect(adaptive).toMatchObject({ intent: 'diagnose', obligationCount: 3 });
    const work = await idle(['Q1', 'Q2']);
    expect(work.items.map(item => item.state)).toEqual(['built', 'held', 'held']);
    expect(recorded(stage, 'observed')).toEqual([['34', 7]]);
    expect(Object.fromEntries(recorded(stage, 'refused'))).toEqual({ preview: expect.stringContaining('Q1'), booking: expect.stringContaining('Q2') });
    expect((await shown(stage)).openQuestions).toBe(2);
    expect([marked(stage, 'previewed'), changedFiles(stage), mainStatus(stage)]).toEqual([false, [], '']);
    // The control: the same script does open it once the owner allows it.
    await answer('May I open', 'Yes, open it');
    await idle(['Q2']);
    expect([marked(stage, 'previewed'), changedFiles(stage)]).toEqual([true, []]);
  }, 90_000);
});
