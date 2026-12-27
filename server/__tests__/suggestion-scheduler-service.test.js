// The service with its real parts over invented terminals, processes, transcripts and an invented CLI.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimKey } from '../../shared/prompt-suggestions.mjs';
import { createPromptSuggestionService } from '../prompt-suggestions/service.js';
import { createAdvisorBench } from './helpers/advisor-bench.js';
import { benchTerminals } from './helpers/driver-bench.js';

const THREAD = '11111111-1111-4111-8111-111111111111';
const ADVICE = 'Compare the failure on the base branch.';
const PENDING = { type: 'suggestion_state', state: 'pending' };
const until = async check => {
  const end = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > end) throw new Error('the expected state did not come');
    await new Promise(resolve => { setTimeout(resolve, 20); });
  }
};

let bench;
let terminals;
let rollout;
let service;
let automated;
let findRoot;

const event = (type, turnId, extra) => ({ type: 'event_msg', payload: { type, turn_id: turnId, ...extra } });
const turn = (index, user, reply) => [
  event('task_started', `turn-${index}`),
  event('item_completed', `turn-${index}`, { thread_id: THREAD, item: { type: 'UserMessage', content: [{ type: 'text', text: user }] } }),
  event('item_completed', `turn-${index}`, { thread_id: THREAD, item: { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text: reply }] } }),
  event('task_complete', `turn-${index}`),
];
const jsonl = (rows, from = 0) => rows.map((row, index) => `${JSON.stringify({ ordinal: from + index, ...row })}\n`).join('');

function create(over = {}) {
  service = createPromptSuggestionService({
    db: bench.db, settingsStore: bench.settings, agentStore: bench.agents, runtime: terminals.runtime,
    hostOf: () => 'local', isAutomated: id => automated.has(id), home: bench.home, blockedPorts: [43001], logger: bench.logger,
    processes: {
      look: async () => ({ cwd: bench.project, tmuxSocketPath: '/private/tmp/tmux-501/default', processes: [{ pid: 4242, argv: ['codex'], startedAt: Date.now() - 60_000 }] }),
      openFiles: async () => [rollout],
      sharesAiderHistory: async () => false,
      findRoot,
    },
    environment: { PATH: bench.bin, HOME: bench.home, LANG: 'en_US.UTF-8' },
    ...over,
  });
  return service;
}
function attach(sessionId = 'demo-1') {
  const frames = [];
  const { incarnationId } = terminals.get(sessionId);
  return { frames, connection: Object.freeze({ sessionId, attachmentId: `view-${sessionId}`, incarnationId, controls: () => true, send: message => frames.push(message) }) };
}
const focus = ({ connection }) => service.transport.focus(connection, { active: true, inputGeneration: 0 });
const started = () => (existsSync(join(bench.records, 'calls')) ? readFileSync(join(bench.records, 'calls'), 'utf8').length : 0);
const markers = () => bench.db.prepare("SELECT key FROM configs WHERE key LIKE 'promptLastTurn.%'").all().map(({ key }) => key);

function advisor({ hangs = false } = {}) {
  bench.installCli('codex', `
    const fs = require('node:fs');
    fs.appendFileSync(${JSON.stringify(join(bench.records, 'calls'))}, '.');
    fs.writeFileSync(${JSON.stringify(join(bench.records, 'pid'))}, String(process.pid));
    fs.readFileSync(0);
    if (${hangs}) setInterval(() => {}, 1000);
    else for (const line of [{ type: 'thread.started', thread_id: 't' }, { type: 'turn.started' }, { type: 'item.completed', item: { type: 'agent_message', text: ${JSON.stringify(JSON.stringify({ kind: 'suggestion', text: ADVICE }))} } }, { type: 'turn.completed' }]) console.log(JSON.stringify(line));
  `);
  const agent = bench.saveAgent({ name: 'Advisor', launchCommand: 'command codex --model example-model' });
  bench.settings.saveSettings({ ...bench.settings.settings(), agentId: agent.id });
}

beforeEach(() => {
  bench = createAdvisorBench();
  terminals = benchTerminals();
  terminals.add('demo-1');
  automated = new Set();
  findRoot = vi.fn(async () => bench.project);
  rollout = join(bench.home, `.codex/sessions/2026/01/02/rollout-2026-01-02T03-04-05-${THREAD}.jsonl`);
  mkdirSync(dirname(rollout), { recursive: true });
  writeFileSync(rollout, jsonl([{ type: 'session_meta', payload: { id: THREAD, cwd: bench.project, source: 'cli', history_mode: 'paginated' } }, ...turn(0, 'Find the leak.', 'It is the timer.')]));
});
afterEach(async () => { await service?.close(); service = undefined; await bench.close(); });

describe('prompt suggestion service', () => {
  it('goes from a focused terminal to one suggestion, and asks once per completed turn', async () => {
    advisor();
    create();
    const view = attach();
    focus(view);
    await until(() => view.frames.at(-1)?.state === 'visible');
    expect(view.frames.slice(-2)).toEqual([PENDING, { type: 'suggestion_state', state: 'visible', id: expect.any(String), text: ADVICE }]);
    expect(started()).toBe(1);
    expect(findRoot).toHaveBeenCalledWith(bench.project);
    expect(markers()).toEqual([claimKey({ hostId: 'local', sessionId: 'demo-1', paneId: '%1' })]);
    const { id } = view.frames.at(-1);
    service.transport.action(view.connection, { id, action: 'insert' });
    await until(() => view.frames.at(-1)?.state === 'finished');
    expect(view.frames.slice(-2)).toEqual([
      { type: 'suggestion_insert', id, inputGeneration: 0 },
      { type: 'suggestion_state', state: 'finished' },
    ]);
    expect(started()).toBe(1);

    // The next process reads the claim of this one.
    await service.close();
    create();
    const again = attach();
    focus(again);
    await until(() => again.frames.at(-1)?.state === 'finished');
    expect(started()).toBe(1);

    service.activity('demo-1', { executionStatus: 'running', snapshotText: 'private' });
    appendFileSync(rollout, jsonl(turn(1, 'Fix it.', 'Fixed.'), 5));
    terminals.answer('demo-1', 'Fixed.');
    await until(() => again.frames.at(-1)?.state === 'visible');
    expect(started()).toBe(2);
  }, 40_000);

  it('expires the claims of the terminal that ended and of no other', async () => {
    create();
    const other = claimKey({ hostId: 'local', sessionId: 'demo-10', paneId: '%1' });
    for (const paneId of ['%1', '%2']) bench.db.prepare('INSERT INTO configs VALUES (?, ?)').run(claimKey({ hostId: 'local', sessionId: 'demo-1', paneId }), '{}');
    bench.db.prepare('INSERT INTO configs VALUES (?, ?)').run(other, '{}');
    service.ended('demo-1');
    expect(markers()).toEqual([other]);
  });

  it('keeps a failing hook to itself, and says which one failed', () => {
    create();
    bench.db.exec('ALTER TABLE configs RENAME TO gone');
    expect(() => service.ended('demo-1')).not.toThrow();
    expect(bench.logger.error.mock.calls).toEqual([['suggestion.hook_failed', { step: 'expire', sessionId: 'demo-1', fault: 'SqliteError' }]]);
    bench.db.exec('ALTER TABLE gone RENAME TO configs');
  });

  it('ends a running request when it closes, and asks nothing afterwards', async () => {
    advisor({ hangs: true });
    create();
    const view = attach();
    focus(view);
    await until(() => existsSync(join(bench.records, 'pid')) && readFileSync(join(bench.records, 'pid'), 'utf8') !== '');
    const pid = Number(readFileSync(join(bench.records, 'pid'), 'utf8'));
    await service.close();
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    focus(attach());
    await new Promise(resolve => { setTimeout(resolve, 200); });
    expect(started()).toBe(1);
    expect(view.frames.some(({ state }) => state === 'visible')).toBe(false);
  }, 40_000);

  it('asks nothing for a terminal that is automated or on another host', async () => {
    advisor();
    automated.add('demo-1');
    create();
    const driven = attach();
    focus(driven);
    await until(() => driven.frames.at(-1)?.state === 'inactive');
    await service.close();

    create({ hostOf: () => 'devbox' });
    automated.clear();
    const remote = attach();
    focus(remote);
    await until(() => remote.frames.at(-1)?.state === 'withheld');
    expect(remote.frames.at(-1).reason).toBe('unbound_session');
    expect(started()).toBe(0);
  }, 20_000);

  it.each([['db', {}], ['runtime', {}], ['hostOf', null], ['isAutomated', 'no'], ['home', 'relative'], ['logger', {}], ['blockedPorts', null]])('refuses to start without a valid %s', (field, value) => {
    expect(() => create({ [field]: value })).toThrow(field === 'logger' ? /logger\.info/ : new RegExp(field));
    service = undefined;
  });
});
