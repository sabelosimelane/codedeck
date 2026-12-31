import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_BRIEF } from '../terminal-driver/chat-packet.js';
import { createChatStore } from '../terminal-driver/chat-store.js';
import { createDriverStore } from '../terminal-driver/driver-store.js';
import { DRIVER_BREAKER } from '../../shared/terminal-driver.mjs';
import { deferred, driverBench, prompt, settle } from './helpers/driver-bench.js';
import { driverApp, uuid } from './helpers/driver-app.js';

const LIST = '/api/terminal-drivers';
const QUESTION = 'Are we going in the right direction?';
const packetOf = text => JSON.parse(text.slice(text.lastIndexOf('\n') + 1));

let app;
let calls;
beforeEach(async () => {
  calls = [];
  app = await driverApp({ decide: (settings, text, { signal }) => { const call = { settings, text, signal, ...deferred() }; calls.push(call); return call.promise; } });
});
afterEach(() => {
  app.chat.close();
  // A chat reads the terminal. It must never write to it, or change what the driver does.
  expect(app.port.typeLiteral).not.toHaveBeenCalled();
  expect(app.port.pressEnter).not.toHaveBeenCalled();
  app.db.close();
});

const ask = (id, body = { question: QUESTION }) => app.send('post', `${LIST}/${id}/chat`, body);
const read = async (id, query = '') => (await app.send('get', `${LIST}/${id}/chat${query}`)).body;
async function answered(id, question, answer) {
  const response = await ask(id, { question });
  expect(response.status, JSON.stringify(response.body)).toBe(202);
  await settle();
  calls.at(-1).resolve(answer);
  await settle();
}

describe('asking a driver about its session', () => {
  it('takes the question at once and stores the answer when it comes', async () => {
    const { id } = app.seed('demo-1');
    const response = await ask(id);
    expect(response.status).toBe(202);
    expect(response.body).toEqual({ seq: 1, question: QUESTION, status: 'pending', answer: null, failure: null, createdAt: expect.any(String), settledAt: null });
    await settle();
    calls[0].resolve('Yes.\n\n- The cause is **proven**.');
    await settle();
    const page = await read(id);
    expect(page.page).toEqual({ currentPage: 0, size: 20, totalElements: 1, totalPages: 1, hasNextPage: false });
    expect(page.data).toEqual([{ ...response.body, status: 'answered', answer: 'Yes.\n\n- The cause is **proven**.', settledAt: expect.any(String) }]);
  });

  it('asks the agent of the driver, with everything the driver knows', async () => {
    const { id } = app.seed('demo-1');
    app.prompts(id, 2);
    app.screens.set('demo-1', { text: '• The parser test fails.\npassword=hunter22\n', executionStatus: 'running' });
    await answered(id, 'What is the cause?', 'A stale index.');
    await ask(id, { question: `  ${QUESTION}\n` });
    await settle();
    const { settings, text } = calls[1];
    expect(settings).toEqual({ agentId: app.agent.id, effort: 'high' });
    expect(text.startsWith(`${CHAT_BRIEF}\n`)).toBe(true);
    expect(packetOf(text)).toEqual({
      objective: 'Find the cause',
      driver: { state: 'driving', stopReason: null, message: null, promptsSent: 2, promptCap: 50 },
      turns: [1, 2].map(seq => ({ seq, action: 'prompt', status: 'sent', prompt: `Question ${seq}`, message: null, reason: 'Evidence is missing', ownerReply: null })),
      earlierChat: [{ question: 'What is the cause?', answer: 'A stale index.' }],
      agentStatus: 'running',
      untrustedTerminalText: '• The parser test fails.\npassword=[redacted]',
      truncated: false,
      ownerQuestion: QUESTION,
    });
  });

  it('changes nothing about the driver, and the driver is told nothing of the chat', async () => {
    const bench = driverBench();
    const driver = bench.seed('demo-1');
    const chats = createChatStore(bench.db);
    chats.ask(driver.id, 'Private chat question');
    chats.answer(driver.id, 1, 'Private chat answer');
    expect(bench.store.get(driver.id)).toEqual(driver);
    bench.engine.start();
    await bench.advance(6_000);
    expect(bench.calls).toHaveLength(1);
    expect(JSON.stringify(bench.calls[0].packet)).not.toContain('Private chat');
    bench.calls[0].answer(prompt('Go on?'));
    await settle();
    await bench.engine.close();
    bench.db.close();
  });

  it('answers about a driver that stopped, while its terminal is still there', async () => {
    const { id } = app.seed('demo-1');
    app.stop(id);
    await answered(id, QUESTION, 'It got there.');
    expect(packetOf(calls[0].text).driver).toMatchObject({ state: 'stopped', stopReason: 'owner' });
    expect((await read(id)).data[0].status).toBe('answered');
  });

  it('sends the answered ones of the last ten exchanges', async () => {
    const { id } = app.seed('demo-1');
    for (let index = 1; index <= 12; index += 1) {
      app.chats.ask(id, `Q${index}`);
      if (index === 12) app.chats.fail(id, index, 'no_answer');
      else app.chats.answer(id, index, `A${index}`);
    }
    await ask(id);
    await settle();
    expect(packetOf(calls[0].text).earlierChat.map(({ question }) => question)).toEqual(Array.from({ length: 9 }, (_, index) => `Q${index + 3}`));
  });
});

describe('one question at a time', () => {
  it('two at once leave one, and the next may follow its answer', async () => {
    const { id } = app.seed('demo-1');
    const both = await Promise.all([ask(id), ask(id)]);
    expect(both.map(({ status }) => status).sort()).toEqual([202, 409]);
    await settle();
    expect(calls).toHaveLength(1);
    calls[0].resolve('Yes.');
    await settle();
    expect((await ask(id)).body.seq).toBe(2);
  });

  it('pages in order, in both directions, and filters by status', async () => {
    const { id } = app.seed('demo-1');
    for (let index = 1; index <= 3; index += 1) { app.chats.ask(id, `Q${index}`); app.chats.answer(id, index, `A${index}`); }
    app.chats.ask(id, 'Q4');
    const seqs = async query => (await read(id, query)).data.map(({ seq }) => seq);
    expect(await seqs('?size=3')).toEqual([1, 2, 3]);
    expect(await seqs('?size=3&page=1')).toEqual([4]);
    expect(await seqs('?sort=seq,desc')).toEqual([4, 3, 2, 1]);
    expect(await seqs('?status=pending')).toEqual([4]);
    for (const query of ['?status=open', '?sort=question,asc', '?size=0', '?size=101', '?page=x', '?other=1']) {
      expect((await app.send('get', `${LIST}/${id}/chat${query}`)).status, query).toBe(400);
    }
  });
});

describe('what is refused', () => {
  it.each([
    ['a', 202], ['x'.repeat(1999), 202], ['x'.repeat(2000), 202], ['x'.repeat(2001), 400], ['two\nlines\tand a tab', 202], ['<img src=x onerror=alert(1)>', 202], ["'; DROP TABLE terminal_drivers; --", 202],
    ['', 400], [' \n', 400], [null, 400], [[], 400], [1, 400], ['x\u001b[2J', 400], ['password=zebra-crossing', 400],
  ])('question %j answers %i', async (question, status) => {
    const { id } = app.seed('demo-1');
    const response = await ask(id, { question });
    expect(response.status).toBe(status);
    if (status === 202) expect(response.body.question).toBe(question);
    else expect(response.body.errors.map(({ field }) => field)).toEqual(['question']);
    expect(JSON.stringify(app.logger.warn.mock.calls)).not.toContain('zebra');
    expect((await read(id)).data).toHaveLength(status === 202 ? 1 : 0);
  });

  it('names every bad field together', async () => {
    const response = await app.send('post', `${LIST}/x/chat?page=1`, { more: 1 });
    expect(response.body.errors.map(({ field }) => field)).toEqual(['id', 'page', 'question', 'more']);
  });

  it('refuses an unknown driver, a stopped backend and a terminal that is gone or replaced', async () => {
    expect((await ask(uuid(42))).status).toBe(404);
    expect((await app.send('get', `${LIST}/${uuid(42)}/chat`)).status).toBe(404);
    const { id } = app.seed('demo-1');
    app.engine.isRunning.mockReturnValueOnce(false);
    expect((await ask(id)).status).toBe(503);
    const real = app.reals.get('demo-1');
    app.terminal('demo-1', { paneId: '%42', incarnationId: real.incarnationId });
    expect((await ask(id)).status).toBe(409);
    app.reals.delete('demo-1');
    expect((await ask(id)).status).toBe(409);
    expect(calls).toEqual([]);
  });

  it('refuses when the saved agent is not the one the owner chose', async () => {
    const { id } = app.seed('demo-1');
    app.agentStore.update(app.agent.id, { name: 'Reviewer', launchCommand: 'command codex --model gpt-6-astra', resetCommand: '/clear', revision: 1 });
    const response = await ask(id);
    expect([response.status, response.body.message]).toEqual([409, 'Agent Reviewer is unavailable or changed.']);
    expect((await read(id)).data).toEqual([]);
  });
});

describe('a question without an answer says why', () => {
  const failure = async (id) => {
    await settle();
    const { status, answer, failure: words } = (await read(id)).data.at(-1);
    expect([status, answer]).toEqual(['failed', null]);
    return words;
  };

  it('when the agent fails, and quotes nothing it wrote', async () => {
    const { id } = app.seed('demo-1');
    await ask(id);
    await settle();
    calls[0].reject(Object.assign(new Error('Private stderr'), { code: 'decision_cli', reason: 'timeout' }));
    expect(await failure(id)).toBe('Agent Reviewer did not answer. Ask again.');
    expect(JSON.stringify(Object.values(app.logger).flatMap(level => level.mock.calls))).not.toContain('Private');
  });

  it.each([['nothing', ' '], ['too much', 'x'.repeat(8001)], ['terminal codes', 'Yes\u001b[2J'], ['an unbounded key', 'It says\n-----BEGIN PRIVATE K']])('when it answers %s', async (_name, answer) => {
    const { id } = app.seed('demo-1');
    await ask(id);
    await settle();
    calls[0].resolve(answer);
    expect(await failure(id)).toBe('Agent Reviewer did not answer. Ask again.');
  });

  it('masks a secret in an answer before it is stored', async () => {
    const { id } = app.seed('demo-1');
    await answered(id, QUESTION, 'It printed password=hunter22 on line 3.');
    expect((await read(id)).data[0].answer).toBe('It printed password=[redacted] on line 3.');
  });

  it('when the terminal cannot be read, or was replaced after the question', async () => {
    const { id } = app.seed('demo-1');
    app.port.observe.mockRejectedValueOnce(new Error('Private reading'));
    await ask(id);
    expect(await failure(id)).toBe('The terminal could not be read. Ask again.');
    app.port.observe.mockResolvedValueOnce(null);
    await ask(id);
    expect(await failure(id)).toBe('The terminal closed before the driver could look at it.');
    expect(calls).toEqual([]);
  });

  it('stops asking an agent that keeps failing, without stopping the driver', async () => {
    const { id } = app.seed('demo-1');
    for (let index = 0; index < DRIVER_BREAKER.volumeThreshold; index += 1) {
      await ask(id);
      await settle();
      calls[index].reject(new Error('down'));
      await settle();
    }
    const refused = await ask(id);
    expect([refused.status, refused.body.message]).toEqual([503, 'The agent failed several times in a row. Try again in a few minutes']);
    expect(calls).toHaveLength(DRIVER_BREAKER.volumeThreshold);
    expect(app.metrics.snapshot()).toMatchObject({
      driver_circuit_transitions_total: { open: 0 }, driver_decisions_total: { failure: 0 },
      driver_chat_circuit_transitions_total: { open: 1 }, driver_chat_answers_total: { success: 0, failure: 3, rejected: 1 },
    });
  });
});

describe('after a restart', () => {
  it('a question that was under way is closed, never asked again', async () => {
    const { id } = app.seed('demo-1');
    await ask(id);
    await settle();
    app.chat.close();
    expect(calls[0].signal.aborted).toBe(true);
    calls[0].reject(new Error('stopped'));
    await settle();
    expect((await read(id)).data[0].status).toBe('pending');
    expect((await ask(id)).status).toBe(503);
    app.chats.interruptPending();
    expect((await read(id)).data[0]).toMatchObject({ status: 'failed', failure: 'CodeDeck restarted before the answer came. Ask again.' });
    expect(calls).toHaveLength(1);
  });
});

describe('the stored chat', () => {
  let db;
  let store;
  let chats;
  let id;
  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    store = createDriverStore(db);
    chats = createChatStore(db);
    ({ id } = store.start(() => ({ sessionId: 'demo-1', incarnationId: uuid(1), paneId: '%1', agentCli: 'codex', objective: 'Find it', agentId: uuid(2), agentName: 'Reviewer', agentRevision: 1, effort: null, promptCap: 5 })));
  });
  afterEach(() => db.close());

  it('is added to a database from before it, with the drivers kept', () => {
    db.exec('DROP TABLE terminal_driver_chats');
    const before = store.get(id);
    const upgraded = createDriverStore(db);
    expect(upgraded.get(id)).toEqual(before);
    expect(createChatStore(db).ask(id, 'Q').seq).toBe(1);
  });

  it('goes with its driver', () => {
    chats.ask(id, 'Q');
    db.prepare('DELETE FROM terminal_drivers').run();
    expect(db.prepare('SELECT count(*) AS n FROM terminal_driver_chats').get().n).toBe(0);
  });

  it('settles a question once', () => {
    chats.ask(id, 'Q');
    expect(chats.ask(id, 'Another')).toBeNull();
    expect(chats.answer(id, 1, 'A')).toBe(true);
    expect(chats.answer(id, 1, 'B')).toBe(false);
    expect(chats.fail(id, 1, 'no_answer')).toBe(false);
  });

  it('never puts an answer before its question when the clock was set back', () => {
    const times = ['2026-12-24T10:00:01.000Z', '2026-12-24T10:00:00.000Z'];
    const late = createChatStore(db, { now: () => times.shift() });
    late.ask(id, 'Q');
    late.answer(id, 1, 'A');
    expect(late.recent(id, 1)[0].settledAt).toBe('2026-12-24T10:00:01.000Z');
  });

  it.each([
    ['driver_id', "UPDATE terminal_driver_chats SET driver_id='x'"], ['seq', 'UPDATE terminal_driver_chats SET seq=0'],
    ['question', "UPDATE terminal_driver_chats SET question=' Q'"], ['status', "UPDATE terminal_driver_chats SET status='open'"],
    ['answer', 'UPDATE terminal_driver_chats SET answer=NULL'], ['failure', "UPDATE terminal_driver_chats SET failure='no_answer'"],
    ['created_at', "UPDATE terminal_driver_chats SET created_at='today'"], ['settled_at', 'UPDATE terminal_driver_chats SET settled_at=NULL'],
  ])('refuses a row with a wrong %s', (field, sql) => {
    chats.ask(id, 'Q');
    chats.answer(id, 1, 'A');
    db.pragma('ignore_check_constraints = ON');
    db.pragma('foreign_keys = OFF');
    db.exec(sql);
    expect(() => chats.recent(field === 'driver_id' ? 'x' : id, 5)).toThrow(expect.objectContaining({ entity: 'terminal_driver_chats', field }));
  });

  it.each([['question', s => s.ask(id, 'password=hunter22')], ['answer', s => { s.ask(id, 'Q'); s.answer(id, 1, 'password=hunter22'); }], ['failure', s => { s.ask(id, 'Q'); s.fail(id, 1, 'because'); }]])('refuses to write a wrong %s', (field, write) => {
    expect(() => write(chats)).toThrow(expect.objectContaining({ entity: 'terminal_driver_chats', field }));
  });
});
