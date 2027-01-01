import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentStore } from '../pipelines/agent-store.js';
import { isDriverPath } from '../routes/terminal-drivers.js';
import { createDriverStore } from '../terminal-driver/driver-store.js';
import { createTerminalDriverService, mountPrivateAccess } from '../terminal-driver/service.js';
import { driverTarget } from '../terminal-driver/targets.js';
import { whatDiffered } from '../terminal-driver/turn.js';
import { backendWorld } from './helpers/backend.js';
import { observationOf } from './helpers/driver-screens.js';
import { askOwner, benchClock, benchTerminals, deferred, done, prompt, settle } from './helpers/driver-bench.js';
import { loopbackTestServer } from './helpers/loopback-test-server.js';

const world = vi.hoisted(() => ({ runtime: null, client: null }));
vi.mock('../terminal-runtime.js', async importOriginal => {
  const real = await importOriginal();
  return { ...real, createTerminalRuntime: (...args) => world.runtime(real.createTerminalRuntime(...args)) };
});
vi.mock('../cli-naming-client.js', async importOriginal => ({ ...(await importOriginal()), createCliNamingClient: () => world.client }));

const LIST = '/api/terminal-drivers';
const SETTINGS = '/api/terminal-driver-settings';
const OBJECTIVE = 'Private objective about the parser';
const FIRST = 'Private question one?';
const askDecision = (...args) => ({ ...askOwner(...args), recommendation: 'Wait for the checks to pass.' });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('4.6 the load of the trial, through the same composition', () => {
  let clock;
  let terminals;
  let sql;
  let db;
  let calls;
  let service;
  let app;
  let agent;
  let logger;
  beforeEach(async () => {
    clock = benchClock();
    terminals = benchTerminals();
    sql = [];
    calls = [];
    logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    db = new Database(':memory:', { verbose: statement => sql.push(statement) });
    db.pragma('foreign_keys = ON');
    const agentStore = createAgentStore(db);
    agent = agentStore.create({ name: 'Reviewer', launchCommand: 'command codex --model gpt-6-sol', resetCommand: '/clear' });
    vi.spyOn(terminals.runtime, 'identifyDriverPanes');
    vi.spyOn(terminals.runtime, 'readDriverPane');
    app = express();
    const { http } = mountPrivateAccess(app, { access: {}, logger });
    app.use((req, res, next) => (isDriverPath(req.path) ? next() : express.json()(req, res, next)));
    service = createTerminalDriverService({
      db, http, logger, runtime: terminals.runtime, agentStore, runStore: { list: () => [] }, hostOf: () => 'local', onReleased: () => {}, clock,
      client: { decide: (_settings, _text, { signal }) => { const call = { ...deferred(), signal }; calls.push(call); return call.promise; } },
    });
    app.use(service.router);
    app = await loopbackTestServer(app);
  });
  afterEach(async () => { await service.close(); db.close(); });
  const get = path => request(app).get(path).set('Host', 'localhost:43001');

  // At 189 columns Grok wraps the reply inside two rails, moves the transcript up,
  // and adds send/newline hints to the left of the right-aligned [unified] marker.
  const longLine = ['a'.repeat(178), 'b'.repeat(177), 'c'.repeat(93)].join(' ');
  // A fixed two-row question above a separately scrolling answer. With the 296-character
  // draft the first answer row moves out of view and the other nine nonblank rows (including
  // the upper rail) stay in order. The prior question's continuation is the tenth from the end.
  const twoRows = 'a'.repeat(175) + ' ' + 'b'.repeat(120);
  const threeRows = 'a'.repeat(175) + ' ' + 'b'.repeat(174) + ' ' + 'c'.repeat(48);
  function pinnedConversation(scenario, grown) {
    const question = ['     ❯ Investigate the failing test.     10:14 PM', '       Show what changed.'];
    const answer = [
      '     First observation', '     Second observation', '', '     Result', '', '     Context', '',
      '     Worked for 12s', '', '     ◆ Recap', '', '     Summary', '     continued', '', '     Final line', '', '',
    ];
    if (scenario === 'unmarked question') question[0] = '     ❯ A quotation without a timestamp';
    if (scenario === 'short question') { question.pop(); answer.unshift('     Earlier line'); }
    if (grown && scenario === 'changed question') question[1] = '       Different instructions.';
    if (grown && scenario === 'edited answer') answer[1] = '     Changed result';
    if (grown && scenario === 'lost extra answer') { answer.shift(); answer.push(''); }
    // Grok 2.0.31 also pins the question with just one blank and no indicator slot.
    if (scenario.startsWith('compact pinned')) {
      answer.unshift('     • Earlier line');
      if (scenario.endsWith('unknown separator')) answer[0] = ' '.repeat(94) + '!';
      if (grown && scenario.endsWith('changed request')) question[1] = '       Something else.';
      if (grown && scenario.endsWith('edited reply')) answer[2] = '     • New output';
      if (grown && scenario.endsWith('extra scroll')) { answer.shift(); answer.push(''); }
      return ['', ...question, '', ...answer.slice(grown)];
    }
    if (scenario.startsWith('overflow')) {
      question.push('       Include evidence.');
      answer.pop();
      const arrow = ' '.repeat(scenario.endsWith('misaligned') ? 93 : 94) + '▲';
      if (grown && scenario.endsWith('edited')) answer[2] = '     Unexpected text';
      if (grown && scenario.endsWith('extra')) { answer.shift(); answer.push(''); }
      return ['', ...question, '', grown ? arrow : '', ...answer.slice(grown)];
    }
    const indicator = scenario.includes('arrow') && !(grown && scenario === 'changed arrow');
    return ['', ...question, '', indicator ? ' '.repeat(94) + '▲' : '', ...answer.slice(grown)];
  }
  it.each([
    ['matching', FIRST, true],
    ['stashed', FIRST, true],
    ['stash removed', FIRST, false],
    ['stash added', FIRST, false],
    ['other notice', FIRST, false],
    ['changed', FIRST, false],
    ['wrapped', longLine, true],
    ['scrolled under header', longLine, true],
    ['pinned question', twoRows, true],
    ['short question', twoRows, true],
    ['compact pinned answer', threeRows, true],
    ['compact pinned changed request', threeRows, false],
    ['compact pinned edited reply', threeRows, false],
    ['compact pinned extra scroll', threeRows, false],
    ['compact pinned unknown separator', threeRows, false],
    ['stationary arrow', FIRST, true],
    ['fixed arrow', twoRows, true],
    ['overflow at two rows', threeRows, true],
    ['overflow misaligned', threeRows, false],
    ['overflow edited', threeRows, false],
    ['overflow extra', threeRows, false],
    ['changed arrow', twoRows, false],
    ['unmarked question', twoRows, false],
    ['changed question', twoRows, false],
    ['edited answer', twoRows, false],
    ['lost extra answer', twoRows, false],
    ['changed header', longLine, false],
    ['missing header', longLine, false],
    ['excess scroll', longLine, false],
    ['truncated', longLine, false],
    ['changed mode', longLine, false],
    ['missing marker', longLine, false],
    ['new output above', longLine, false],
  ])('starts a Codex driver on a Grok terminal and checks the %s draft before Enter', async (scenario, line, send) => {
    const screen = (draft = '', working = false) => {
      const lines = line === FIRST ? [draft] : draft.split(' ');
      const hints = draft ? 'Enter:send  │  Opt+Enter:newline  │  ' : '';
      const shortcuts = working ? '  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts'
        : '  ' + hints + 'Shift+Tab:mode  │  Ctrl+x:shortcuts';
      const mode = draft && scenario === 'changed mode' ? 'plan' : 'default';
      const branch = draft && scenario === 'changed header' ? 'other' : 'main';
      const header = draft && scenario === 'missing header' ? '' : '  [Sidebar] ' + branch + ' ~/work/demo     39k / 256k';
      const stashed = scenario === 'stashed' || (scenario === 'stash removed' && !draft) || (scenario === 'stash added' && draft);
      const notice = stashed ? ' Stashed ─' : (scenario === 'other notice' && draft ? ' Warning ─' : '');
      const pinned = line === twoRows || line === threeRows || scenario === 'stationary arrow';
      const scrolled = ['scrolled under header', 'changed header', 'excess scroll', 'new output above'].includes(scenario);
      const transcript = Array.from({ length: 21 }, (_, i) => '  Result ' + i);
      if (draft && scenario === 'excess scroll') { transcript.shift(); transcript.push(''); }
      return {
        width: 189, cursorRow: 26, cursorColumn: 6 + lines.at(-1).length,
        rows: [
          '', header, '',
          ...(pinned ? pinnedConversation(scenario, lines.length - 1) : [
            ...(scrolled ? transcript.slice(lines.length - 1) : Array(22 - lines.length).fill('')),
            draft && scenario === 'new output above' ? '  Another result' : '  Worked for 12s',
          ]),
          '  ╭' + notice.padStart(183, '─') + '╮',
          ...lines.map((text, i) => (i ? '  │   ' : '  │ ❯ ') + text.padEnd(180) + '│'),
          '  ╰' + (' Grok 4.7 (medium) · ' + mode + ' ─').padStart(183, '─') + '╯',
          '', draft && scenario === 'missing marker' ? shortcuts : shortcuts.padEnd(178) + '[unified]', '',
        ],
      };
    };
    if (scenario === 'pinned question') {
      const read = draft => observationOf(screen(draft), { command: 'agent-host-2.0.' });
      expect(whatDiffered({ before: read(''), after: read(line) })).toEqual({
        columnsBefore: 189, columnsAfter: 189, rowsBefore: 31, rowsAfter: 31,
        aboveBefore: 26, aboveAfter: 25, grown: 1, differsAt: 10,
      });
    }
    const terminal = terminals.add('demo-1', { command: 'agent-host-2.0.', screen: screen() });
    terminals.hooks.after = async operation => {
      if (operation === 'enter') terminal.screen = screen('', true);
      if (operation !== 'literal') return;
      if (terminal.draft.length === 400) service.ownerInput('demo-1', '\x1b[<35;55;8M');
      const echo = scenario === 'changed' ? 'Different question?' : terminal.draft;
      terminal.screen = screen(scenario === 'truncated' ? echo.slice(0, 400) : echo);
    };
    service.start();
    const response = await request(app).post(LIST).set('Host', 'localhost:43001').send({
      sessionId: terminal.sessionId, objective: OBJECTIVE, agentId: agent.id, agentRevision: agent.revision,
      effort: 'high', promptCap: 15, target: driverTarget(terminal),
    });
    expect(response.status, response.body.message).toBe(201);
    expect(createDriverStore(db).active()[0].agentCli).toBe('grok');
    expect(terminals.inputs).toEqual([]);
    await clock.advance(5_000);
    expect(calls).toHaveLength(1);
    calls[0].resolve(JSON.stringify(prompt(line)));
    await clock.advance(2_000);
    const expected = [['literal', 'demo-1', line.slice(0, 400)]];
    // A changed screen vetoes the second piece. In the truncation case
    // the first 400 characters are correct and only the second write is lost.
    if (line.length > 400 && (send || scenario === 'truncated')) expected.push(['literal', 'demo-1', line.slice(400)]);
    if (send) expected.push(['enter', 'demo-1']);
    expect(terminals.inputs).toEqual(expected);
    const { turns } = createDriverStore(db).history(response.body.id);
    expect(turns[0].status).toBe(send ? 'sent' : 'unconfirmed');
  });

  /** 1,000 drivers of the past over 20 terminals; the last one had 50 prompts. */
  function past() {
    const store = createDriverStore(db);
    let last = null;
    db.transaction(() => {
      for (let index = 0; index < 1_000; index += 1) {
        const sessionId = `demo-${(index % 20) + 1}`;
        const { incarnationId, paneId } = terminals.get(sessionId) ?? terminals.add(sessionId);
        last = store.start(() => ({ sessionId, incarnationId, paneId, agentCli: 'codex', objective: 'Find the cause', agentId: agent.id, agentName: agent.name, agentRevision: 1, effort: 'high', promptCap: 50 }));
        if (index === 999) for (let seq = 0; seq < 50; seq += 1) { store.reserve(last.id, { lastSeq: seq, prompt: `Question ${seq + 1}`, reason: 'Evidence is missing' }); store.accept(last.id, seq + 1); }
        store.stop(last.id, { reason: 'owner', message: null });
      }
    })();
    return last.id;
  }
  const drive = count => {
    const store = createDriverStore(db);
    for (let number = 1; number <= count; number += 1) {
      const sessionId = `demo-${number}`;
      const { incarnationId, paneId } = terminals.get(sessionId) ?? terminals.add(sessionId);
      store.start(() => ({ sessionId, incarnationId, paneId, agentCli: 'codex', objective: 'Find the cause', agentId: agent.id, agentName: agent.name, agentRevision: 1, effort: 'high', promptCap: 15 }));
    }
  };
  const driverReads = () => sql.filter(statement => /^\s*(?:SELECT|WITH)/i.test(statement) && /terminal_driver/.test(statement));

  it('reads a page of 1,000 drivers with one look at 20 terminals and at most four queries', async () => {
    const longest = past();
    service.start();
    for (const query of ['?size=100', '?currentTerminal=true&size=100', '?sessionId=demo-20&currentTerminal=true&size=1', '?page=9&size=100']) {
      sql.length = 0;
      terminals.runtime.identifyDriverPanes.mockClear();
      const { status, body } = await get(`${LIST}${query}`);
      expect(status).toBe(200);
      expect(body.data.length).toBeGreaterThan(0);
      expect(driverReads().length).toBeLessThanOrEqual(4);
      expect(terminals.runtime.identifyDriverPanes).toHaveBeenCalledTimes(1);
      expect(terminals.runtime.identifyDriverPanes.mock.calls[0][0].length).toBeLessThanOrEqual(20);
    }
    expect((await get(LIST)).body.page.totalElements).toBe(1_000);
    const turns = await get(`${LIST}/${longest}/turns?size=100`);
    expect(turns.body.data).toHaveLength(50);
    expect(terminals.runtime.readDriverPane).not.toHaveBeenCalled();
  });

  it('does nothing at all for records of the past', async () => {
    past();
    service.start();
    sql.length = 0;
    expect(clock.pending()).toBe(0);
    await clock.advance(600_000);
    expect(sql).toEqual([]);
    expect(terminals.runtime.readDriverPane).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('watches 20 terminals and asks two at a time, each once, in the order they were taken up', async () => {
    drive(20);
    const queued = createDriverStore(db).active().map(({ sessionId }) => sessionId);
    service.start();
    await clock.advance(5_000);
    // One timer for each driver, whatever it waits for.
    expect(clock.pending()).toBe(20);
    let open = 0;
    for (let answered = 0; answered < 20; answered += 1) {
      open = calls.length - answered;
      expect(open).toBe(Math.min(2, 20 - answered));
      calls[answered].resolve(JSON.stringify(askDecision(`Approve ${answered}?`)));
      await settle();
    }
    expect(calls).toHaveLength(20);
    expect(logger.info.mock.calls.filter(([event]) => event === 'driver.blocked').map(([, { sessionId }]) => sessionId)).toEqual(queued);
    expect(logger.info.mock.calls.filter(([event]) => event === 'driver.stopped')).toEqual([]);
    expect(service.metrics()).toMatchObject({ driver_circuit_transitions_total: { open: 0, halfOpen: 0, close: 0 }, driver_decisions_total: { success: 20, failure: 0, rejected: 0 } });
    // Every one still watches its terminal for the owner's answer, and asks nothing more.
    expect(clock.pending()).toBe(20);
    await clock.advance(60_000);
    expect(calls).toHaveLength(20);
    expect(terminals.inputs).toEqual([]);
  });

  it('counts failures, the opening of the circuit and the calls it refuses, without naming anything', async () => {
    drive(20);
    service.start();
    await clock.advance(5_000);
    for (let index = 0; index < calls.length; index += 1) { calls[index].reject(new Error('Private stderr')); await settle(); }
    const { driver_circuit_transitions_total: circuit, driver_decisions_total: decisions } = service.metrics();
    expect(circuit).toEqual({ open: 1, halfOpen: 0, close: 0 });
    expect(decisions.failure).toBe(calls.length);
    expect(decisions.failure + decisions.rejected).toBe(20);
    expect(decisions.rejected).toBeGreaterThan(0);
    expect(logger.info.mock.calls.filter(([event]) => event === 'driver.circuit')).toEqual([['driver.circuit', { state: 'open', time: expect.any(String) }]]);
    expect(JSON.stringify([service.metrics(), ...Object.values(logger).flatMap(level => level.mock.calls)])).not.toMatch(/Private|Reviewer|Find the cause/);
    expect((await get('/api/terminal-drivers/metrics')).status).toBe(400);
  });

  it('cancels both calls and every timer when it closes, and closes twice without harm', async () => {
    drive(20);
    service.start();
    await clock.advance(5_000);
    await Promise.all([service.close(), service.close()]);
    expect(calls.map(({ signal }) => signal.aborted)).toEqual([true, true]);
    expect(clock.pending()).toBe(0);
    expect(createDriverStore(db).active()).toHaveLength(20);
  });
});

describe('in the real server/index.js', () => {
  let deck;
  beforeEach(() => {
    deck = backendWorld(world);
    deck.terminals.add('demo-1', { transcript: ['• Private screen text'] });
  });
  afterEach(async () => { await deck.close(); });

  async function start(sessionId = 'demo-1') {
    const agent = deck.agent();
    const shown = await deck.send('get', `${LIST}?sessionId=${sessionId}&currentTerminal=true&size=1`);
    return deck.send('post', LIST, { sessionId, objective: OBJECTIVE, agentId: agent.id, effort: 'high', agentRevision: agent.revision, promptCap: 15, target: shown.headers['x-driver-target'] });
  }
  const listed = async sessionId => (await deck.send('get', '/api/sessions')).body.find(row => row.sessionId === sessionId);
  const phone = async sessionId => (await deck.send('get', '/api/mobile/v1/sessions')).body.data.find(row => row.id === sessionId);
  const events = () => deck.db.prepare('SELECT value FROM mobile_attention_events').all().map(row => JSON.parse(row.value).kind);

  describe('4.5 the running backend', () => {
    it('traces before it decides who gets in, and refuses in the format of the family', async () => {
      await deck.boot();
      for (const path of [LIST, SETTINGS, `${LIST}/not-a-uuid`]) {
        const denied = await deck.send('get', path, undefined, { Host: 'elsewhere.test' });
        expect(denied.status).toBe(403);
        expect(denied.headers['x-trace-id']).toMatch(UUID);
        expect(denied.headers['cache-control']).toBe('no-store');
        expect(denied.headers['content-type']).toMatch(/^application\/problem\+json/);
        expect(denied.body).toMatchObject({ title: 'Forbidden', status: 403, traceId: denied.headers['x-trace-id'], path });
      }
      expect((await deck.send('put', SETTINGS, { nonsense: true }, { Origin: 'https://elsewhere.test' })).status).toBe(403);
      expect(deck.logged('driver.request_refused')).toHaveLength(4);
      const other = await deck.send('get', '/api/sessions', undefined, { Host: 'elsewhere.test' });
      expect(other.body.title).toBe('Companion Error');
      expect(other.headers['x-trace-id']).toBeUndefined();
    });

    it('leaves the bodies of both families to them, and every other body as it was', async () => {
      await deck.boot();
      for (const [method, path] of [['post', LIST], ['put', SETTINGS]]) {
        const broken = await deck.send(method, path).set('Content-Type', 'application/json').send('{"objective": ');
        expect([broken.status, broken.body.errors]).toEqual([400, [{ field: 'body', message: 'Send valid UTF-8 JSON' }]]);
        expect((await deck.send(method, path).set('Content-Type', 'text/plain').send('{}')).status).toBe(415);
        expect((await deck.send(method, path, { objective: 'x'.repeat(17_000) })).status).toBe(413);
      }
      expect((await deck.send('put', '/api/config/editorCommand', { value: 'code' })).body).toEqual({ key: 'editorCommand', value: 'code' });
    });

    it('serves the settings and the drivers from the database of the backend', async () => {
      await deck.boot();
      const agent = deck.agent();
      expect((await deck.send('get', SETTINGS)).body).toMatchObject({ promptCap: 15 });
      const wanted = { ...(await deck.send('get', SETTINGS)).body, agentId: agent.id, effort: 'high', promptCap: 7 };
      expect((await deck.send('put', SETTINGS, wanted)).body.promptCap).toBe(7);
      expect(JSON.parse(deck.db.prepare('SELECT value FROM terminal_driver_settings').get().value).promptCap).toBe(7);
      expect((await deck.send('get', LIST)).body).toMatchObject({ data: [], page: { totalElements: 0 } });
      expect((await deck.send('get', '/api/terminal-drivers-other')).body).not.toHaveProperty('traceId');
    });

    it('drives a terminal through three stops, keeps desktop and phone quiet, and reports the end once', async () => {
      await deck.boot();
      await deck.send('get', '/api/sessions');
      await settle();
      deck.answers.push(prompt(FIRST, 'Private reason'), prompt('Private question two?'), prompt('Private question three?'), done('Private result'));
      const created = await start();
      expect(created.status).toBe(201);
      const statuses = [];
      const pass = async seconds => {
        for (let second = 0; second < seconds; second += 1) {
          await deck.advance(1_000);
          const row = await listed('demo-1');
          statuses.push([row.executionStatus, row.finished]);
        }
      };
      for (const reply of ['Private reply one', 'Private reply two', 'Private reply three']) {
        await pass(13);
        expect(deck.terminals.get('demo-1').working).toBe(true);
        deck.terminals.answer('demo-1', reply);
      }
      expect(await listed('demo-1')).toMatchObject({ executionStatus: 'running' });
      await pass(3);
      expect(await listed('demo-1')).toMatchObject({ executionStatus: 'running', executionReason: 'driver_active', finished: false });
      expect(await phone('demo-1')).toMatchObject({ status: 'running', finished: false });
      expect(statuses.filter(([status, finished]) => status === 'idle' || finished)).toEqual([]);
      expect(events()).toEqual([]);
      await pass(25);
      expect(deck.record(created.body.id)).toEqual(['stopped', 'end_state_reached', [[1, 'prompt', 'sent'], [2, 'prompt', 'sent'], [3, 'prompt', 'sent'], [4, 'done', 'applied']]]);
      expect(await listed('demo-1')).toMatchObject({ executionStatus: 'idle', executionReason: 'agent_prompt_idle', finished: true });
      expect(await phone('demo-1')).toMatchObject({ status: 'idle', finished: true });
      expect(events()).toEqual(['idle']);
      // 4.6: nothing that was asked, answered or shown reaches a log line.
      expect(deck.logged('driver.turn').length).toBeGreaterThan(0);
      expect(JSON.stringify(deck.output)).not.toContain('Private');
      expect(JSON.stringify(deck.output.filter(([event]) => String(event).startsWith('driver.')))).not.toContain('Reviewer');
    });

    it('lets no credential and no unused text into the provider input, the terminal, the database or a log', async () => {
      const SCREEN = ['screen-label-value', 'screen-bearer-value', 'screenKeyBodyAAAABBBBCCCC'];
      const AGENT = ['agent-prompt-value', 'agent-reason-value', 'agent-message-value'];
      const terminal = deck.terminals.get('demo-1');
      terminal.transcript.push(`• password="${SCREEN[0]}"`, `• Authorization: Bearer ${SCREEN[1]}`, '-----BEGIN RSA PRIVATE KEY-----', SCREEN[2], '-----END RSA PRIVATE KEY-----', '• Unmasked screen text');
      deck.terminals.add('demo-2', { transcript: [...terminal.transcript] });
      await deck.boot();
      deck.answers.push(prompt(`Why is password=${AGENT[0]} refused?`, `It said Bearer ${AGENT[1]}`), askDecision(`Replace secret: ${AGENT[2]}`));
      const { id } = (await start()).body;
      await deck.advance(6_200);
      deck.terminals.answer('demo-1', 'It was refused');
      await deck.advance(11_000);
      expect(deck.record(id)).toEqual(['driving', null, [[1, 'prompt', 'sent'], [2, 'ask_owner', 'applied']]]);
      deck.answers.push('Invalid reply text');
      const failed = (await start('demo-2')).body.id;
      await deck.advance(6_000);
      expect(deck.record(failed)).toEqual(['driving', null, [[1, 'ask_owner', 'applied']]]);

      const tables = deck.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name);
      const places = {
        provider: JSON.stringify(deck.packets),
        terminal: JSON.stringify(deck.terminals.inputs),
        database: JSON.stringify(tables.map(name => deck.db.prepare(`SELECT * FROM "${name}"`).all())),
        log: JSON.stringify(deck.output),
      };
      // Each place was really written to, so an empty one cannot pass for a clean one.
      expect(deck.packets).toHaveLength(3);
      expect(places.provider).toContain('Unmasked screen text');
      expect(places.terminal).toContain('Why is password=[redacted] refused?');
      expect(places.database).toContain('It said Bearer [redacted]');
      expect(places.database).toContain('Replace secret: [redacted]');
      expect(places.log).toContain('driver.blocked');
      for (const [place, text] of Object.entries(places)) for (const value of [...SCREEN, ...AGENT]) expect(text.includes(value), `${value} in ${place}`).toBe(false);
      for (const place of ['database', 'log']) for (const text of ['Unmasked screen text', 'Invalid reply text']) expect(places[place].includes(text), `${text} in ${place}`).toBe(false);
      // Masked or not, what was decided belongs to the record alone.
      for (const text of ['Why is password', 'It said Bearer', 'Replace secret', OBJECTIVE]) expect(places.log.includes(text), `${text} in log`).toBe(false);
    });

    it('goes on after a question only when the owner sent something in that terminal', async () => {
      const typed = [];
      const plain = world.runtime;
      const spawn = () => ({ pid: 1, onData() {}, onExit() {}, resize() {}, kill() {}, write: data => { typed.push(data); } });
      world.runtime = real => ({
        ...plain(real), spawn, spawnAsync: async () => spawn(), resizeSession() {}, getSessionIncarnation: id => deck.terminals.get(id).incarnationId,
        captureSessionSnapshot: () => ({ data: '', lineCount: 0, windowLines: 10_000, historyGuaranteed: true, historyWarningReason: null, historyWarningMessage: null }),
      });
      await deck.boot();
      deck.answers.push(askDecision());
      const { id } = (await start()).body;
      const activity = async () => (await deck.send('get', `${LIST}/${id}`)).body.activity;
      await deck.advance(6_000);
      expect(await activity()).toBe('blocked');
      // Its agent works by itself for a while: nobody answered.
      deck.terminals.get('demo-1').working = true;
      await deck.advance(4_000);
      expect(await activity()).toBe('blocked');

      const socket = new WebSocket(`ws://127.0.0.1:${deck.port()}/ws/terminal?sessionId=demo-1&cols=80&rows=24&protocol=2`, { headers: { Host: 'localhost:43000', Origin: 'http://localhost:43000' } });
      const received = [];
      socket.on('message', data => received.push(JSON.parse(data)));
      const seen = type => vi.waitFor(async () => { await settle(); const found = received.find(message => message.type === type); if (!found) throw new Error(`no ${type} in ${JSON.stringify(received)}`); return found; });
      await seen('attachment_ready');
      socket.send(JSON.stringify({ type: 'claim_control', requestId: 'one', cols: 80, rows: 24 }));
      const { controlRevision } = await seen('control_state');
      socket.send(JSON.stringify({ type: 'input', data: 'Yes, go ahead\r', controlRevision }));
      await vi.waitFor(() => expect(typed).toEqual(['Yes, go ahead\r']));
      await deck.advance(3_000);
      expect(await activity()).toBe('waiting_for_agent');
      expect(deck.logged('driver.resumed')).toEqual([expect.objectContaining({ driverId: id, seq: 1, by: 'owner' })]);
      socket.terminate();
    });

    it('does not take a status from before the last Enter for the end of the work when the owner switches off', async () => {
      await deck.boot();
      await deck.send('get', '/api/sessions');
      deck.answers.push(prompt(FIRST));
      const { id } = (await start()).body;
      await deck.advance(4_900);
      await listed('demo-1');
      await settle();
      expect(await listed('demo-1')).toMatchObject({ executionReason: 'driver_active' });
      await deck.advance(300);
      expect(deck.terminals.get('demo-1').working).toBe(true);
      expect((await deck.send('put', `${LIST}/${id}`, { state: 'stopped' })).status).toBe(200);
      for (let second = 0; second < 8; second += 1) {
        expect((await listed('demo-1')).executionStatus).not.toBe('idle');
        await deck.advance(1_000);
      }
      expect(await listed('demo-1')).toMatchObject({ executionStatus: 'running', executionReason: 'agent_working', finished: false });
      expect(events()).toEqual([]);
    });

    it('fences a terminal that is deleted, and keeps its driver when that fails', async () => {
      await deck.boot();
      const { id } = (await start()).body;
      await deck.advance(5_000);
      expect(deck.packets).toHaveLength(1);
      deck.killing.fail.add('demo-1');
      expect((await deck.send('delete', '/api/terminal/demo-1')).status).toBe(500);
      expect(deck.record(id)).toEqual(['driving', null, []]);

      deck.killing.fail.clear();
      const gate = deferred();
      const killed = deferred();
      deck.killing.before = () => { killed.resolve(); return gate.promise; };
      const removal = deck.send('delete', '/api/terminal/demo-1').then(answer => answer);
      await killed.promise;
      expect((await start()).body.message).toBe('This terminal is already driven');
      await deck.advance(30_000);
      expect(deck.terminals.inputs).toEqual([]);
      expect(deck.record(id)[0]).toBe('driving');
      gate.resolve();
      expect((await removal).status).toBe(200);
      expect(deck.record(id)).toEqual(['stopped', 'session_ended', []]);
    });

    it('refuses a Start for a terminal that is being closed', async () => {
      await deck.boot();
      const gate = deferred();
      const killed = deferred();
      deck.killing.before = () => { killed.resolve(); return gate.promise; };
      const removal = deck.send('delete', '/api/terminal/demo-1').then(answer => answer);
      await killed.promise;
      const refused = await start();
      expect([refused.status, refused.body.message]).toEqual([409, 'This terminal is closing']);
      gate.resolve();
      await removal;
      expect(deck.store().active()).toEqual([]);
    });

    it('closes the drivers of a project that is deleted', async () => {
      await deck.boot();
      const { id } = (await start()).body;
      expect((await deck.send('delete', '/api/projects/demo')).status).toBe(200);
      expect(deck.record(id)).toEqual(['stopped', 'session_ended', []]);
    });

    it('on a signal lets the line settle, types no more, and leaves the rest to the next start', async () => {
      deck.terminals.add('demo-2');
      await deck.boot();
      const { id } = (await start()).body;
      const gate = deferred();
      deck.terminals.hooks.before = async name => { if (name === 'literal') await gate.promise; };
      deck.answers.push(prompt(FIRST));
      await deck.advance(5_000);
      const waiting = (await start('demo-2')).body.id;
      deck.signal('SIGTERM');
      deck.signal('SIGINT');
      await settle();
      expect(deck.exit).not.toHaveBeenCalled();
      expect((await start('demo-3')).status).not.toBe(201);
      gate.resolve();
      await settle();
      expect(deck.exit.mock.calls).toEqual([[0]]);
      await deck.advance(30_000);
      expect(deck.terminals.inputs).toEqual([['literal', 'demo-1', FIRST]]);
      expect(deck.record(id)).toEqual(['driving', null, [[1, 'prompt', 'pending']]]);
      await deck.end();

      deck.packets.length = 0;
      await deck.boot();
      // Settled before the first request can arrive, and never sent again.
      expect(deck.record(id)).toEqual(['driving', null, [[1, 'prompt', 'unconfirmed'], [2, 'ask_owner', 'applied']]]);
      expect(deck.record(waiting)).toEqual(['driving', null, []]);
      await deck.advance(6_000);
      expect(deck.packets).toHaveLength(1);
      expect(deck.packets[0].untrustedTerminalText).not.toContain('Private screen text');
      expect(deck.terminals.inputs).toHaveLength(1);
    });

    it('goes on serving terminals when the driver records cannot be read, and drives nothing', async () => {
      await deck.boot();
      const { id } = (await start()).body;
      await deck.end();
      deck.db.pragma('ignore_check_constraints = ON');
      deck.db.prepare("UPDATE terminal_drivers SET effort = 7, agent_name = '' WHERE id = ?").run(id);
      await deck.boot();
      expect(deck.logged('driver.storage_fault')).toHaveLength(1);
      expect(deck.logged('driver.not_started')).toHaveLength(1);
      expect((await deck.send('get', '/api/health')).status).toBe(200);
      await deck.send('get', '/api/sessions');
      await deck.advance(3_000);
      expect(await listed('demo-1')).toMatchObject({ executionStatus: 'idle' });
      deck.terminals.add('demo-2');
      expect((await start('demo-2')).status).toBe(503);
      await deck.advance(30_000);
      expect(deck.packets).toEqual([]);
      expect(deck.terminals.inputs).toEqual([]);
    });
  });

  describe('4.6 the rollback rehearsal', () => {
    it('lists every active driver, switches each off by its ID, and leaves a database without driver traces elsewhere', async () => {
      const others = () => deck.db.prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name NOT LIKE 'terminal_driver%' ORDER BY name").all();
      for (let number = 2; number <= 25; number += 1) deck.terminals.add(`demo-${number}`);
      await deck.boot();
      const before = others();
      // One in the middle of a line, one that asks its owner, and the rest waiting.
      deck.answers.push(prompt(FIRST), askDecision());
      for (let number = 1; number <= 25; number += 1) expect((await start(`demo-${number}`)).status).toBe(201);
      const gate = deferred();
      deck.terminals.hooks.before = async name => { if (name === 'enter') await gate.promise; };
      await deck.advance(5_200);

      const active = [];
      for (let page = 0, more = true; more; page += 1) {
        const { body } = await deck.send('get', `${LIST}?state=driving&page=${page}&size=10`);
        active.push(...body.data.map(driver => driver.id));
        more = body.page.hasNextPage;
      }
      expect(active).toHaveLength(25);
      gate.resolve();
      for (const id of active) expect((await deck.send('put', `${LIST}/${id}`, { state: 'stopped' })).body.state).toBe('stopped');
      expect((await deck.send('get', `${LIST}?state=driving`)).body.page.totalElements).toBe(0);
      expect(deck.store().active()).toEqual([]);
      const unconfirmed = [];
      for (const id of active) if ((await deck.send('get', `${LIST}/${id}/turns?status=unconfirmed`)).body.page.totalElements > 0) unconfirmed.push(id);
      expect(unconfirmed).toHaveLength(1);
      const typed = deck.terminals.inputs.length;
      await deck.advance(30_000);
      expect(deck.terminals.inputs).toHaveLength(typed);
      // What the previous build reads is as it was: it has no reason to look at the added tables.
      expect(others()).toEqual(before);
      expect(deck.db.pragma('foreign_key_check')).toEqual([]);
    });

    it('reconciles a restored database offline, so that the next start drives nothing', async () => {
      await deck.boot();
      const { id } = (await start()).body;
      await deck.end();
      const store = deck.store();
      for (const driver of store.active()) store.stop(driver.id, { reason: 'owner', message: null });
      await deck.boot();
      await deck.advance(30_000);
      expect(deck.record(id)).toEqual(['stopped', 'owner', []]);
      expect(deck.packets).toEqual([]);
    });
  });
});
