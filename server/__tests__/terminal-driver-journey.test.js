import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDriverPanes } from '../terminal-driver/pane.js';
import { driverTarget } from '../terminal-driver/targets.js';
import { createDriverEngine } from '../terminal-driver/engine.js';
import { createDriverMetrics } from '../terminal-driver/metrics.js';
import { createDriverModel } from '../terminal-driver/model.js';
import { driverApp } from './helpers/driver-app.js';
import { askOwner, benchClock, benchTerminals, done, prompt, settle } from './helpers/driver-bench.js';
import { INCARNATION } from './helpers/driver-screens.js';

const LIST = '/api/terminal-drivers';
const OBJECTIVE = 'Find why the invented parser test fails';
const FIRST = 'Which log line shows the first failure?';
const SECOND = 'What does the test print when you run it alone?';
const THIRD = 'Which commit made it fail;';

let clock;
let terminals;
let answers;
let packets;
let app;

/** The real router, access rules, stores, pane checks, model and engine. Only tmux, the CLI and the clock are invented. */
async function boot(db = new Database(':memory:')) {
  const port = createDriverPanes({ runtime: terminals.runtime, hostOf: () => 'local', monotonic: clock.now });
  app = await driverApp({
    db, port,
    createEngine({ store, agentStore, runStore, isClosing, logger }) {
      const client = {
        async decide(_settings, text) {
          packets.push(JSON.parse(text.slice(text.lastIndexOf('\n') + 1)));
          const answer = await answers.shift();
          if (answer === undefined) throw new Error('no answer was prepared');
          return typeof answer === 'string' ? answer : JSON.stringify(answer);
        },
      };
      const model = createDriverModel({ client, agentStore, metrics: createDriverMetrics(), logger });
      const engine = createDriverEngine({ store, panes: port, model, agentStore, runStore, isClosing, onReleased: () => {}, clock, logger });
      engine.start();
      return engine;
    },
  });
}
beforeEach(async () => {
  clock = benchClock();
  terminals = benchTerminals();
  answers = [];
  packets = [];
  terminals.add('demo-1', { transcript: ['• Private screen text'] });
  await boot();
});
afterEach(async () => { await app.engine.close(); app.db.close(); });

const start = async (sessionId = 'demo-1', over = {}) => {
  const shown = await app.send('get', `${LIST}?sessionId=${sessionId}&currentTerminal=true&size=1`);
  const target = shown.headers['x-driver-target'];
  expect(target).toBe(driverTarget({ sessionId, incarnationId: INCARNATION, paneId: terminals.get(sessionId).paneId }));
  return app.send('post', LIST, { sessionId, objective: OBJECTIVE, agentId: app.agent.id, effort: 'high', agentRevision: 1, promptCap: 15, target, ...over });
};
const read = async id => (await app.send('get', `${LIST}/${id}`)).body;
const turns = async id => (await app.send('get', `${LIST}/${id}/turns`)).body.data.map(({ seq, action, prompt: line, message, reason, status }) => [seq, action, line ?? message, reason, status]);
/** One settled stop, the prompt that follows and the agent's reply to it. */
async function turn(reply) {
  await clock.advance(5_000);
  await clock.advance(1_200);
  terminals.answer('demo-1', reply);
  await clock.advance(5_000);
}
const logs = () => Object.values(app.logger).flatMap(level => level.mock.calls);

describe('3.8 an investigation through the API', () => {
  it('asks three questions, sees the answers and closes with the whole record', async () => {
    answers.push(prompt(FIRST, 'No evidence yet'), prompt(SECOND, 'Reproduce it'), prompt(THIRD, 'Find the change'), done('The cause is a stale index.', 'The commit and the failing test agree'));
    const created = await start();
    expect(created.status).toBe(201);
    const { id } = created.body;
    expect(created.body).toMatchObject({ state: 'driving', activity: 'waiting_for_agent', promptsSent: 0, currentTerminal: true });

    await clock.advance(5_000);
    expect(await read(id)).toMatchObject({ activity: 'sending', promptsSent: 1 });
    await clock.advance(1_200);
    expect(await read(id)).toMatchObject({ activity: 'waiting_for_agent', promptsSent: 1 });
    terminals.answer('demo-1', 'Line 12 shows it');
    await clock.advance(5_000);
    await turn('It prints a parse error');
    await turn('An invented commit did');
    await clock.advance(10_000);

    expect(await read(id)).toMatchObject({ state: 'stopped', activity: null, stopReason: 'end_state_reached', message: 'The cause is a stale index.', promptsSent: 3, objective: OBJECTIVE });
    const record = [
      [1, 'prompt', FIRST, 'No evidence yet', 'sent'], [2, 'prompt', SECOND, 'Reproduce it', 'sent'], [3, 'prompt', THIRD, 'Find the change', 'sent'],
      [4, 'done', null, 'The commit and the failing test agree', 'applied'],
    ];
    expect(await turns(id)).toEqual(record);
    expect(terminals.inputs).toEqual([FIRST, SECOND, THIRD].flatMap(line => [['literal', 'demo-1', line], ['enter', 'demo-1']]));
    expect(packets.map(packet => [packet.turns.length, packet.promptsLeft])).toEqual([[0, 15], [1, 14], [2, 13], [3, 12]]);
    expect(packets[3].untrustedTerminalText).toContain('An invented commit did');

    // The same record from the next process, which drives nothing any more.
    await app.engine.close();
    await boot(app.db);
    expect(await turns(id)).toEqual(record);
    await clock.advance(60_000);
    expect(packets).toHaveLength(4);
    expect(terminals.inputs).toHaveLength(6);

    expect((await start()).status).toBe(201);
  });

  it('logs what happened with identifiers and fixed words only', async () => {
    answers.push(prompt(FIRST, 'Private reason'), { ...askOwner('Private message', 'Private reason'), recommendation: 'Private recommendation' });
    const created = await start();
    const { id } = created.body;
    const { logger } = app;
    await turn('Private reply');
    await clock.advance(10_000);
    const base = { driverId: id, sessionId: 'demo-1' };
    const time = expect.any(String);
    expect(logger.info.mock.calls).toEqual([
      ['driver.started', { ...base, time, traceId: created.headers['x-trace-id'] }],
      ['driver.turn', { ...base, seq: 1, action: 'prompt', status: 'pending', time, traceId: null }],
      ['driver.turn', { ...base, seq: 1, action: 'prompt', status: 'sent', time, traceId: null }],
      ['driver.turn', { ...base, seq: 2, action: 'ask_owner', status: 'applied', time, traceId: null }],
      ['driver.blocked', { ...base, seq: 2, time, traceId: null }],
    ]);
    expect(logger.warn.mock.calls).toEqual([]);
    expect(logger.error.mock.calls).toEqual([]);
    for (const text of ['Private', FIRST, OBJECTIVE]) expect(JSON.stringify(logs())).not.toContain(text);
  });

  const reply = (id, seq = 1, answer = 'Continue locally') => app.send('post', `${LIST}/${id}/replies`, { seq, answer });

  it('keeps a real question answerable after unsupported media and an exclusive SQLite lock', async () => {
    await app.engine.close();
    app.db.close();
    const directory = mkdtempSync(join(tmpdir(), 'driver-reply-'));
    const file = join(directory, 'test.db');
    await boot(new Database(file, { timeout: 0 }));
    const other = new Database(file, { timeout: 0 });
    try {
      answers.push(askOwner(), done());
      const { id } = (await start()).body;
      await clock.advance(5_000);
      const question = app.store.get(id).question;
      expect(question.seq).toBe(1);
      for (const headers of [{ 'Content-Type': 'text/plain' }, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }]) {
        const request = app.send('post', `${LIST}/${id}/replies`, JSON.stringify({ seq: 1, answer: 'Wait' }), headers);
        expect((await request).status).toBe(415);
      }
      other.exec('BEGIN EXCLUSIVE');
      expect((await reply(id)).status).toBe(503);
      other.exec('ROLLBACK');
      expect(app.store.get(id).question).toEqual(question);
      expect(logs().filter(([event]) => event === 'driver.resumed')).toHaveLength(0);
      expect((await reply(id)).status).toBe(200);
      expect((await reply(id)).status).toBe(409);
      expect(logs().filter(([event]) => event === 'driver.resumed')).toHaveLength(1);
    } finally {
      other.close();
      await app.engine.close();
      app.db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps label-ending questions answerable through storage and the next decision packet', async () => {
    const decision = askOwner('Rotate the secret:', 'Expiring Bearer', 'Wait for confirmation.');
    answers.push(decision, done());
    const { id } = (await start()).body;
    await clock.advance(5_000);
    const message = 'Rotate the secret:\n\nWhy it matters\nExpiring Bearer\n\nRecommendation\nWait for confirmation.';
    expect((await read(id)).message).toBe(message);
    expect((await reply(id)).status).toBe(200);
    await clock.advance(10_000);
    expect(packets[1].turns[0]).toMatchObject({ message, ownerReply: 'Continue locally' });
  });

  it('claims a direct answer once and resumes the real engine without typing the reply', async () => {
    answers.push(askOwner(), done());
    const { id } = (await start()).body;
    await clock.advance(5_000);
    expect((await read(id)).activity).toBe('blocked');
    expect((await reply(id, 1, 'password=invented')).status).toBe(400);
    expect((await reply(id, 2)).status).toBe(409);
    app.closing.add('demo-1');
    expect((await reply(id)).status).toBe(409);
    expect(app.store.get(id).question.seq).toBe(1);
    app.closing.delete('demo-1');
    const results = await Promise.all([reply(id), reply(id)]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    expect(results.find(result => result.status === 200).body).toEqual({ driverId: id, seq: 1 });
    expect((await read(id)).activity).toBe('waiting_for_agent');
    expect(logs().filter(([event]) => event === 'driver.resumed')).toEqual([
      ['driver.resumed', expect.objectContaining({ driverId: id, seq: 1, by: 'reply' })],
    ]);
    await clock.advance(10_000);
    expect(packets[1].turns[0].ownerReply).toBe('Continue locally');
    expect((await read(id)).state).toBe('stopped');
    expect((await reply(id)).status).toBe(409);
    expect(terminals.inputs).toEqual([]);
  });

  it('will not supersede a terminal answer before the next sample', async () => {
    answers.push(askOwner());
    const { id } = (await start()).body;
    await clock.advance(5_000);
    app.engine.ownerInput('demo-1', '\r');
    expect((await reply(id)).status).toBe(409);
    expect(app.store.get(id).question.seq).toBe(1);
  });

  it('keeps a legacy question open for the terminal', async () => {
    const { id } = app.seed('demo-1', { incarnationId: INCARNATION });
    app.store.ask(id, { lastSeq: 0, message: 'Approve?', reason: 'Legacy question' });
    app.engine.watch(app.store.get(id));
    expect((await reply(id)).status).toBe(409);
    expect(app.store.get(id).question.seq).toBe(1);
  });

  it('hands back to the owner, types nothing meanwhile, and goes on after the answer', async () => {
    const decision = { ...askOwner('Approve the invented deploy?', 'It changes production.'), recommendation: 'Wait until checks pass.' };
    const message = 'Approve the invented deploy?\n\nWhy it matters\nIt changes production.\n\nRecommendation\nWait until checks pass.';
    answers.push(decision);
    const { id } = (await start()).body;
    await clock.advance(60_000);
    expect(await read(id)).toMatchObject({ state: 'driving', activity: 'blocked', stopReason: null, stoppedAt: null, message, promptsSent: 0 });
    expect((await app.send('get', `${LIST}?state=driving`)).body.data.map(driver => [driver.id, driver.activity])).toEqual([[id, 'blocked']]);
    expect(await turns(id)).toEqual([[1, 'ask_owner', message, decision.reason, 'applied']]);
    expect(terminals.inputs).toEqual([]);
    expect(packets).toHaveLength(1);

    app.engine.ownerInput('demo-1', 'Yes\r');
    terminals.get('demo-1').working = true;
    await clock.advance(2_000);
    expect(await read(id)).toMatchObject({ state: 'driving', activity: 'waiting_for_agent', message: null });
    answers.push(done('It is deployed.', 'The version shows it'));
    terminals.answer('demo-1', 'Deployed');
    await clock.advance(10_000);
    expect(packets[1]).toMatchObject({ promptsLeft: 15, turns: [{ seq: 1, action: 'ask_owner', message, reason: decision.reason }] });
    expect(await read(id)).toMatchObject({ state: 'stopped', activity: null, stopReason: 'end_state_reached', message: 'It is deployed.' });
    expect((await turns(id)).map(row => row.slice(0, 3))).toEqual([[1, 'ask_owner', message], [2, 'done', null]]);
  });

  it.each([
    ['a CLI command', prompt('/clear')], ['a shell command', prompt('!ls')], ['two lines', prompt('one\ntwo')], ['a private key', prompt('Use -BEGIN PRIVATE KEY- now')],
    ['a field too many', { ...prompt(FIRST), confidence: 1 }], ['text around it', `Sure: ${JSON.stringify(prompt(FIRST))}`],
  ])('refuses a prompt with %s: a question to the owner, no input, no second call', async (_name, answer) => {
    answers.push(answer);
    const { id } = (await start()).body;
    await clock.advance(60_000);
    const message = 'Agent Reviewer did not return a valid decision.';
    expect(await read(id)).toMatchObject({ state: 'driving', activity: 'blocked', message, promptsSent: 0 });
    expect(await turns(id)).toEqual([[1, 'ask_owner', message, 'There is no decision to go on with', 'applied']]);
    expect(terminals.inputs).toEqual([]);
    expect(packets).toHaveLength(1);
  });

  it('shows a prompt the agent never took up', async () => {
    answers.push(prompt(FIRST));
    terminals.get('demo-1').onEnter = 'ignore';
    const { id } = (await start()).body;
    await clock.advance(60_000);
    expect(await read(id)).toMatchObject({ state: 'driving', activity: 'blocked', message: 'No work or dialog was observed within 30 seconds. Check the terminal before continuing.' });
    expect((await reply(id, 2)).status).toBe(409);
    expect(app.store.get(id).question.seq).toBe(2);
    expect((await turns(id)).map(row => row.at(-1))).toEqual(['not_accepted', 'applied']);
    expect(terminals.inputs).toEqual([['literal', 'demo-1', FIRST], ['enter', 'demo-1']]);
  });

  it('switches off in the middle of a line, with one log line for it, and twice is once', async () => {
    answers.push(prompt(FIRST));
    const { id } = (await start()).body;
    await clock.advance(5_050);
    const off = await app.send('put', `${LIST}/${id}`, { state: 'stopped' });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ state: 'stopped', stopReason: 'owner', message: null, promptsSent: 1 });
    expect((await app.send('put', `${LIST}/${id}`, { state: 'stopped' })).body.stoppedAt).toBe(off.body.stoppedAt);
    await clock.advance(60_000);
    expect((await turns(id)).map(row => row.at(-1))).toEqual(['unconfirmed']);
    expect(terminals.inputs).toEqual([['literal', 'demo-1', FIRST]]);
    const trace = off.headers['x-trace-id'];
    expect(logs().filter(([, fields]) => fields.traceId === trace).map(([event]) => event)).toEqual(['driver.turn', 'driver.stopped']);
    expect(logs().filter(([event]) => event === 'driver.stopped')).toHaveLength(1);
  });

  it('masks a credential in a prompt before it is stored or typed', async () => {
    answers.push(prompt('Why is password=invented-value refused?'));
    const { id } = (await start()).body;
    await clock.advance(6_200);
    const line = 'Why is password=[redacted] refused?';
    expect(terminals.inputs).toEqual([['literal', 'demo-1', line], ['enter', 'demo-1']]);
    expect((await turns(id))[0][2]).toBe(line);
  });

  it('says that an agent is deciding while it is', async () => {
    answers.push(new Promise(() => {}));
    const { id } = (await start()).body;
    await clock.advance(5_000);
    expect(await read(id)).toMatchObject({ activity: 'deciding', promptsSent: 0 });
  });

  it('refuses a Start while nothing drives, and stores none', async () => {
    await app.engine.close();
    const refused = await start();
    expect(refused.status).toBe(503);
    expect(refused.body.message).toBe('The terminal driver is not running');
    expect(app.store.active()).toEqual([]);
  });

  it('fails every request about drivers until a stop that failed is stored', async () => {
    answers.push(done());
    const { id } = (await start()).body;
    app.db.exec("CREATE TRIGGER full_disk BEFORE UPDATE ON terminal_drivers BEGIN SELECT RAISE(ABORT, 'invented fault'); END");
    await clock.advance(5_000);
    for (const [method, url, body] of [['post', `${LIST}/${id}/replies`, { seq: 1, answer: 'Wait' }], ['get', `${LIST}/${id}`], ['get', `${LIST}/${id}/turns`], ['put', `${LIST}/${id}`, { state: 'stopped' }]]) {
      expect((await app.send(method, url, body)).status).toBe(500);
    }
    expect((await app.send('get', '/api/terminal-driver-settings')).status).toBe(200);
    app.db.exec('DROP TRIGGER full_disk');
    expect(await read(id)).toMatchObject({ state: 'stopped', stopReason: 'end_state_reached' });
    expect(await turns(id)).toEqual([[1, 'done', null, 'The failing test passes', 'applied']]);
    await settle();
    expect(terminals.inputs).toEqual([]);
  });
});
