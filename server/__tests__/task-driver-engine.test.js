import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { DecisionCliError } from '../cli-naming-client.js';
import { createSessionAttention } from '../session-attention.js';
import { createAgentStore } from '../pipelines/agent-store.js';
import { createTaskDriverEngine } from '../task-driver/engine.js';
import { createTaskDriverStore } from '../task-driver/store.js';
import { TerminalUnavailableError, withinDeadline } from '../terminal-driver/targets.js';
import { DRIVER_LIMITS, DRIVER_TIMING } from '../../shared/terminal-driver.mjs';
import { agentScreen, observationOf, wrapWords } from './helpers/driver-screens.js';

const uuid = n => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

function view(sessionId, command, options) {
  return observationOf(agentScreen(command, { width: 188, height: 40, ...options }), {
    sessionId, command, paneId: '%1', incarnationId: 'inc-1',
  });
}

const ready = sessionId => view(sessionId, 'claude');

describe('task driver engine', () => {
  let db;
  let attention;
  let store;
  let engine;
  let panes;
  let started;
  let startSession;
  let decide;
  let logger;
  let typeLine;
  let deleteSession;
  let dependencies;
  let runStore;
  let isClosing;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    store = createTaskDriverStore(db);
    const agents = createAgentStore(db);
    const driver = agents.create({ name: 'Driver', launchCommand: 'command claude --model fable', resetCommand: '/clear' });
    const worker = agents.create({ name: 'Worker', launchCommand: 'command claude --model fable', resetCommand: '/clear' });
    started = [];
    panes = {
      observe: vi.fn(async sessionId => ready(sessionId)),
      typeLiteral: vi.fn(async (_pane, draft) => { panes.observe.mockResolvedValue(view('sess-1', 'claude', { draft })); }),
      pressEnter: vi.fn(async () => { panes.observe.mockResolvedValue(view('sess-1', 'claude', { working: true })); }),
    };
    vi.useFakeTimers();
    const clock = { now: () => performance.now(), setTimeout, clearTimeout };
    decide = vi.fn(async () => '{"action":"open_worker","role":"investigator","reason":"Start looking"}');
    logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
    runStore = { list: vi.fn(() => []) };
    isClosing = vi.fn(() => false);
    typeLine = vi.fn(async () => {});
    deleteSession = vi.fn(async () => {});
    startSession = vi.fn(async () => {
      const session = { id: `sess-${started.length + 1}` };
      started.push(session.id);
      return session;
    });
    attention = createSessionAttention({ db, now: Date.now, onLanded: vi.fn() });
    dependencies = {
      attention,
      store, panes, agentStore: agents, clock, logger, runStore, isClosing,
      client: { decide }, startSession, deleteSession, typeLine,
    };
    engine = createTaskDriverEngine(dependencies);
    const record = store.start({
      taskId: uuid(9), project: 'demo', worktreePath: '/srv/app/task', workflowId: 'defect-fix',
      objective: 'The save button stays disabled', outline: 'Investigate first',
      driver: { agentId: driver.id, agentName: driver.name, agentRevision: driver.revision, effort: 'high' },
      investigator: { agentId: worker.id, agentName: worker.name, agentRevision: worker.revision, effort: 'max', launchCommand: 'command claude --model fable --effort max' },
      fixer: { agentId: worker.id, agentName: worker.name, agentRevision: worker.revision, effort: 'medium', launchCommand: 'command claude --model fable --effort medium' },
      reviewer: { agentId: worker.id, agentName: worker.name, agentRevision: worker.revision, effort: 'high', launchCommand: 'command claude --model fable --effort high' },
      promptCap: 15,
    });
    engine.watch(record);
  });

  afterEach(async () => {
    await engine.close();
    db.close();
    vi.useRealTimers();
  });

  const prompt = JSON.stringify({ action: 'prompt', role: 'investigator', prompt: 'Check the save button', reason: 'Investigate' });
  const idle = (kind = 'unreadable') => ({ ...ready('sess-1'), input: { kind }, text: 'private screen' });

  describe('worker tab status', () => {
    const openFixer = JSON.stringify({ action: 'open_worker', role: 'fixer', reason: 'Apply the fix' });

    beforeEach(async () => {
      await vi.advanceTimersByTimeAsync(0);
      const { id } = store.listDriving()[0];
      store.markWorker(id, 'investigator', { promptsSent: 1 });
      decide.mockResolvedValue(openFixer);
    });

    it('mutes the previous tab without clearing finished work and restores it when prompted again', async () => {
      attention.observe({ sessionId: 'sess-1', status: 'running', activityHint: 1 });
      attention.observe({ sessionId: 'sess-1', status: 'idle' });
      const finished = attention.state('sess-1');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(started).toEqual(['sess-1', 'sess-2']);
      expect(attention.state('sess-1')).toEqual({ ...finished, muted: true });

      decide.mockResolvedValue(prompt);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(store.turns(store.listDriving()[0].id).at(-1)).toMatchObject({ action: 'prompt', role: 'investigator', status: 'sent' });
      expect(attention.state('sess-1').muted).toBe(false);
      expect(attention.state('sess-2').muted).toBe(true);
    });

    it('mutes the outgoing worker even before a client has polled its status', async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(attention.state('sess-1')).toMatchObject({ muted: true });
      const { id } = store.listDriving()[0];
      store.markWorker(id, 'fixer', { promptsSent: 1 });
      decide.mockResolvedValue(JSON.stringify({ action: 'open_worker', role: 'reviewer', reason: 'Check the fix' }));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(started).toEqual(['sess-1', 'sess-2', 'sess-3']);
      expect(attention.state('sess-1').muted).toBe(true);
      expect(attention.state('sess-2').muted).toBe(true);
      expect(attention.state('sess-3')?.muted).not.toBe(true);
    });

    it('keeps the current tab visible if a prompt to the previous worker is discarded', async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      decide.mockImplementation(async () => {
        panes.observe.mockResolvedValueOnce({ ...ready('sess-1'), text: 'changed during decision' });
        return prompt;
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(decide).toHaveBeenCalledTimes(3);
      expect(panes.typeLiteral).not.toHaveBeenCalled();
      expect(attention.state('sess-1').muted).toBe(true);
      expect(attention.state('sess-2').muted).toBe(false);
    });

    it('keeps the current tab visible when the new worker fails to launch', async () => {
      attention.observe({ sessionId: 'sess-1', status: 'idle', activityHint: 1 });
      panes.observe.mockImplementation(async id => {
        if (id === 'sess-2') throw new Error('Worker unavailable');
        return ready(id);
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(store.openQuestion(store.listDriving()[0].id)).not.toBeNull();
      expect(attention.state('sess-1').muted).toBe(false);
    });

    it('leaves a manual mute alone when prompting the same worker', async () => {
      attention.observe({ sessionId: 'sess-1', status: 'idle', activityHint: 1 });
      attention.setMuted('sess-1', true);
      decide.mockResolvedValue(prompt);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(panes.pressEnter).toHaveBeenCalledOnce();
      expect(attention.state('sess-1').muted).toBe(true);
    });
  });

  it.each(['knows', 'observe', 'setMuted'])('requires attention.%s', method => {
    expect(() => createTaskDriverEngine({ ...dependencies, attention: { ...attention, [method]: null } })).toThrow('attention.' + method);
  });

  it.each(['unreadable', 'draft'])('blocks once after 30 seconds of idle %s input and resumes on the same worker', async kind => {
    await vi.advanceTimersByTimeAsync(0);
    const { id } = store.listDriving()[0];
    panes.observe.mockResolvedValue(idle(kind));
    await vi.advanceTimersByTimeAsync(34_999); // first observation at 5 seconds
    expect(store.openQuestion(id)).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(id)).toMatchObject({ activity: 'blocked', promptsSent: 0 });
    const question = store.openQuestion(id);
    expect(question.message).toContain('investigator');
    expect(question.message).toContain('sess-1');
    expect(question.message).toContain(kind === 'draft' ? 'draft' : 'read');
    expect(question.message).not.toContain('private screen');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.turns(id).filter(turn => turn.action === 'ask_owner')).toHaveLength(1);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(panes.typeLiteral).not.toHaveBeenCalled();
    expect(panes.pressEnter).not.toHaveBeenCalled();

    engine.reply(id, 'Checked the editor');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.openQuestion(id)).toBeNull();
    panes.observe.mockResolvedValue(ready('sess-1'));
    decide.mockResolvedValue(prompt);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(started).toEqual(['sess-1']);
    expect(store.get(id).promptsSent).toBe(1);
    expect(panes.pressEnter).toHaveBeenCalledTimes(1);
  });

  it('restarts the idle interval after work and requires two fresh empty samples after a redraw', async () => {
    await vi.advanceTimersByTimeAsync(0);
    const { id } = store.listDriving()[0];
    panes.observe.mockResolvedValue(idle());
    await vi.advanceTimersByTimeAsync(30_000);
    panes.observe.mockResolvedValue({ ...idle(), executionStatus: 'running' });
    await vi.advanceTimersByTimeAsync(60_000);
    panes.observe.mockResolvedValue(idle());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.openQuestion(id)).toBeNull();
    decide.mockResolvedValue(prompt);
    panes.observe.mockResolvedValueOnce(ready('sess-1')).mockResolvedValueOnce(idle()).mockResolvedValue(ready('sess-1'));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(panes.typeLiteral).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(panes.typeLiteral).toHaveBeenCalledTimes(1);
  });

  it('tracks idle waits per worker and does not count time spent checking another worker', async () => {
    await vi.advanceTimersByTimeAsync(0);
    const { id } = store.listDriving()[0];
    store.markWorker(id, 'fixer', {
      sessionId: 'sess-2', paneId: '%2', incarnationId: 'inc-2', agentCli: 'grok', status: 'working',
    });
    const fixer = { ...ready('sess-2'), paneId: '%2', incarnationId: 'inc-2', agentCli: 'grok' };
    panes.observe.mockImplementation(async session => session === 'sess-1' ? idle() : fixer);
    await vi.advanceTimersByTimeAsync(30_000);
    panes.observe.mockImplementation(async session => session === 'sess-1' ? ready(session) : { ...fixer, input: { kind: 'unreadable' } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.openQuestion(id)).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.openQuestion(id)?.message).toMatch(/fixer.*sess-2/);
    expect(panes.typeLiteral).not.toHaveBeenCalled();
  });

  it('waits for the current observation before polling again', async () => {
    await vi.advanceTimersByTimeAsync(0);
    const { promise, resolve } = Promise.withResolvers();
    panes.observe.mockClear().mockReturnValueOnce(promise);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(panes.observe).toHaveBeenCalledTimes(1);
    resolve(ready('sess-1'));
    await vi.advanceTimersByTimeAsync(0);
  });

  it.each([
    ['unreadable input', { input: { kind: 'unreadable' } }], ['a draft', { input: { kind: 'draft' } }],
    ['a running agent', { executionStatus: 'running' }], ['a different CLI', { agentCli: 'grok' }],
    ['a dead terminal', { dead: true }], ['a replacement pane', { paneId: '%2' }],
    ['a different incarnation', { incarnationId: 'inc-2' }], ['a changed workspace', { text: 'different workspace' }],
  ])('does not write if the final observation shows %s', async (_name, changes) => {
    await vi.advanceTimersByTimeAsync(0);
    const storeId = store.listDriving()[0].id;
    decide.mockImplementation(async () => {
      panes.observe.mockResolvedValue({ ...ready('sess-1'), ...changes });
      return prompt;
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(panes.typeLiteral).not.toHaveBeenCalled();
    expect(panes.pressEnter).not.toHaveBeenCalled();
    expect(store.turns(storeId).some(turn => turn.action === 'prompt')).toBe(false);
  });

  describe('verified worker submission', () => {
    const line = 'Check each observation carefully. '.repeat(24) + 'Report the full result OK';
    const read = (draft = null, working = false) => view('sess-1', 'codex', { draft, working });
    const sent = id => store.turns(id).filter(turn => turn.action === 'prompt' && turn.status === 'sent');

    async function begin() {
      await vi.advanceTimersByTimeAsync(0);
      const { id } = store.listDriving()[0];
      store.markWorker(id, 'investigator', { agentCli: 'codex' });
      let text = '';
      panes.observe.mockResolvedValue(read());
      panes.typeLiteral.mockImplementation(async (_pane, piece) => {
        text += piece;
        panes.observe.mockResolvedValue(read(text));
      });
      panes.pressEnter.mockImplementation(async () => { panes.observe.mockResolvedValue(read(null, true)); });
      decide.mockResolvedValue(JSON.stringify({ ...JSON.parse(prompt), prompt: line }));
      await vi.advanceTimersByTimeAsync(2 * DRIVER_TIMING.observationMs);
      return id;
    }

    it('verifies a wrapped 841-character Codex paste twice and records it only after work begins', async () => {
      const id = await begin();
      expect(line).toHaveLength(841);
      expect(panes.pressEnter).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2 * DRIVER_TIMING.pieceMs + DRIVER_TIMING.echoMs);
      expect(panes.typeLiteral.mock.calls.map(([, piece]) => piece.length)).toEqual([400, 400, 41]);
      expect(panes.typeLiteral.mock.calls.map(([, piece]) => piece).join('')).toBe(line);
      expect(panes.pressEnter).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(DRIVER_TIMING.echoMs);
      expect(panes.pressEnter).toHaveBeenCalledExactlyOnceWith('%1');
      expect(store.get(id)).toMatchObject({ activity: 'sending', promptsSent: 0 });
      expect(sent(id)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(DRIVER_TIMING.acceptPollMs);
      expect(sent(id)).toHaveLength(1);
      expect(store.get(id)).toMatchObject({ activity: 'waiting_for_agent', promptsSent: 1 });
      expect(store.get(id).workers.find(w => w.role === 'investigator')).toMatchObject({ status: 'working', promptsSent: 1 });
    });

    it.each(['draft', 'empty'])('never repeats Enter or credits a still-idle %s after Enter', async kind => {
      const id = await begin();
      panes.pressEnter.mockImplementation(async () => {
        panes.observe.mockResolvedValue(kind === 'draft' ? read([...wrapWords(line, 182), '']) : read());
      });
      await vi.advanceTimersByTimeAsync(DRIVER_TIMING.acceptMs + 15_000);
      expect(store.get(id)).toMatchObject({ activity: 'blocked', promptsSent: 0 });
      expect(store.openQuestion(id).message).toContain('sess-1');
      expect(sent(id)).toHaveLength(0);
      expect(panes.pressEnter).toHaveBeenCalledTimes(1);
      expect(panes.typeLiteral).toHaveBeenCalledTimes(3);
    });

    it.each(['owner', 'edit', 'replaced', 'workflow', 'closed', 'stopped', 'unreadable'])('withholds Enter after %s during the settle interval', async cause => {
      const id = await begin();
      await vi.advanceTimersByTimeAsync(2 * DRIVER_TIMING.pieceMs + DRIVER_TIMING.echoMs);
      if (cause === 'owner') engine.ownerInput('sess-1', 'x');
      if (cause === 'edit') panes.observe.mockResolvedValue(read(line + '!'));
      if (cause === 'replaced') panes.observe.mockResolvedValue({ ...read(line), paneId: '%7' });
      if (cause === 'workflow') runStore.list.mockReturnValue([{ status: 'running', worktreeState: 'present', steps: [{ sessionId: 'sess-1', priorSessionIds: [] }] }]);
      if (cause === 'closed') isClosing.mockReturnValue(true);
      if (cause === 'stopped') engine.stop(id, { reason: 'owner' });
      if (cause === 'unreadable') panes.observe.mockRejectedValue(new TerminalUnavailableError());
      await vi.advanceTimersByTimeAsync(15_000);
      expect(panes.pressEnter).not.toHaveBeenCalled();
      expect(store.get(id).promptsSent).toBe(0);
      expect(sent(id)).toHaveLength(0);
      if (['workflow', 'replaced', 'stopped'].includes(cause)) expect(store.get(id).state).toBe('stopped');
      else expect(store.get(id).activity).toBe('blocked');
    });

    it('recovers missed echo and acceptance reads without replaying a write or treating focus reports as typing', async () => {
      const id = await begin();
      engine.ownerInput('sess-1', '\x1b[I');
      engine.ownerInput('sess-2', 'a');
      panes.observe.mockRejectedValueOnce(new TerminalUnavailableError());
      await vi.advanceTimersByTimeAsync(600);
      expect(panes.pressEnter).toHaveBeenCalledTimes(1);
      panes.observe.mockRejectedValueOnce(new TerminalUnavailableError());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(store.get(id).promptsSent).toBe(1);
      expect(sent(id)).toHaveLength(1);
      expect(panes.typeLiteral).toHaveBeenCalledTimes(3);
      expect(panes.pressEnter).toHaveBeenCalledTimes(1);
    });

    // A 120x32 Grok worktree shows nine rows of a long prompt. The right
    // scroll thumb moves to the bottom and the ❯ remains on the first visible row.
    const grokPrompt = Array.from({ length: 100 }, (_, i) => 'Inspect result ' + (100 + i)).join(' ').slice(0, 1827) + '.';
    function grok(text, { thumb = '    ▄████', branch = 'save', version = '2.0.31' } = {}) {
      const lines = wrapWords(text, 108);
      const visible = lines.slice(-9);
      const rows = [
        '', '  ⎇ task/save worktree ~/demo', '', '  Hooks',
        ...Array(21 - visible.length).fill(''), '  Tip', '', '  ╭' + '─'.repeat(114) + '╮',
        ...visible.map((line, i) => (i ? '  │   ' : '  │ ❯ ') + line.padEnd(109)
          + (lines.length > 9 ? thumb[i] : ' ') + ' │'),
        '  ╰' + ' Grok 4.7 (xhigh) · always-approve ─'.padStart(114, '─') + '╯', '',
        ('  demo ▾  task/' + branch + ' ▾  Worktree ▾').padEnd(90) + 'Grok Build  ' + version + ' [unified]', '',
      ];
      return observationOf({ width: 120, rows, cursorColumn: 6 + visible.at(-1).length, cursorRow: rows.length - 5 },
        { command: 'agent-host-2.0.', sessionId: 'sess-1', paneId: '%1', incarnationId: 'inc-1' });
    }

    it('reads the visible Grok suffix, excluding only a bottom-aligned scrollbar in a complete worktree box', () => {
      expect(grok('').input.kind).toBe('empty');
      expect(grok('Verify').input).toMatchObject({ kind: 'draft', text: 'Verify', cursorAtEnd: true });
      const torn = grok(grokPrompt);
      expect(torn.screenRows).toBe(32);
      expect(torn.input).toMatchObject({ kind: 'scrolled', cursorAtEnd: true, text: wrapWords(grokPrompt, 108).slice(-9).join('\n') });
      for (const thumb of ['    ████ ', '  █   ███', '█████████', '    ?████']) {
        expect(grok(grokPrompt, { thumb }).input.kind).toBe('unreadable');
      }
      expect(grok('', { version: 'alert' }).input.kind).toBe('unreadable');
    });

    it.each(['complete', 'partial redraw', 'early edit', 'final edit', 'workspace', 'version', 'gap'])('reads back the 1828-character Grok worktree prompt as it scrolls (%s)', async scenario => {
      await vi.advanceTimersByTimeAsync(0);
      const { id } = store.listDriving()[0];
      store.markWorker(id, 'investigator', { agentCli: 'grok' });
      expect(grokPrompt).toHaveLength(1828);
      let typed = '';
      const proved = [];
      const partial = new Set();
      panes.observe.mockImplementation(async () => {
        if (scenario === 'partial redraw' && typed.length > 1_100 && !partial.has(typed.length)) {
          partial.add(typed.length);
          return grok(typed.slice(0, -27).trimEnd());
        }
        if (typed) proved.push(typed.length);
        if (scenario === 'early edit' && typed && typed.length <= 400) return grok('X' + typed.slice(1));
        if (scenario === 'workspace' && typed) return grok(typed, { branch: 'other' });
        if (scenario === 'version' && typed) return grok(typed, { version: '2.0.32' });
        if (scenario === 'gap' && typed) return grok(grokPrompt);
        if (scenario === 'final edit' && typed === grokPrompt) return grok(typed.slice(0, -1) + '!');
        return grok(typed);
      });
      panes.typeLiteral.mockImplementation(async (_pane, piece) => { typed += piece; });
      panes.pressEnter.mockImplementation(async () => {
        panes.observe.mockResolvedValue({ ...grok(''), executionStatus: 'running', executionReason: 'agent_working' });
      });
      decide.mockResolvedValue(JSON.stringify({ ...JSON.parse(prompt), prompt: grokPrompt }));
      await vi.advanceTimersByTimeAsync(14_000);
      if (scenario === 'complete' || scenario === 'partial redraw') {
        if (scenario === 'partial redraw') expect(partial.size).toBe(3);
        expect(typed).toBe(grokPrompt);
        expect(panes.pressEnter).toHaveBeenCalledTimes(1);
        let end = 0;
        for (const [, piece] of panes.typeLiteral.mock.calls) {
          end += piece.length;
          expect(proved).toContain(end);
        }
        expect(store.get(id).promptsSent).toBe(1);
      } else {
        expect(panes.typeLiteral).toHaveBeenCalledTimes(scenario === 'final edit' ? 5 : 1);
        expect(panes.pressEnter).not.toHaveBeenCalled();
        expect(store.get(id)).toMatchObject({ activity: 'blocked', promptsSent: 0 });
      }
    });

    it('rolls back the worker counter if the sent turn cannot be recorded', async () => {
      db.exec(`CREATE TRIGGER reject_prompt BEFORE INSERT ON task_driver_turns WHEN NEW.action = 'prompt'
        BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
      const id = await begin();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(panes.pressEnter).toHaveBeenCalledTimes(1);
      expect(store.get(id)).toMatchObject({ activity: 'blocked', promptsSent: 0 });
      expect(store.get(id).workers.find(w => w.role === 'investigator').promptsSent).toBe(0);
      expect(sent(id)).toHaveLength(0);
    });

    it('checks owner input during the final terminal read before typing anything', async () => {
      await vi.advanceTimersByTimeAsync(0);
      const { id } = store.listDriving()[0];
      decide.mockImplementation(async () => {
        panes.observe.mockImplementationOnce(async sid => {
          engine.ownerInput(sid, 'z');
          return ready(sid);
        });
        return prompt;
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(panes.typeLiteral).not.toHaveBeenCalled();
      expect(store.get(id)).toMatchObject({ activity: 'blocked', promptsSent: 0 });
    });

    it.each([
      ['stop', 'typeLiteral'], ['stop', 'pressEnter'], ['close', 'typeLiteral'], ['close', 'pressEnter'],
    ])('waits for an outstanding write on %s during %s and sends no more keys', async (action, operation) => {
      await vi.advanceTimersByTimeAsync(0);
      const { id } = store.listDriving()[0];
      const write = Promise.withResolvers();
      panes[operation].mockReturnValueOnce(write.promise);
      decide.mockResolvedValue(prompt);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(panes[operation]).toHaveBeenCalledTimes(1);
      const done = vi.fn();
      const stopped = Promise.resolve(action === 'stop' ? engine.stop(id, { reason: 'owner' }) : engine.close()).then(done);
      await vi.advanceTimersByTimeAsync(100);
      expect(done).not.toHaveBeenCalled();
      write.resolve();
      await stopped;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(done).toHaveBeenCalledTimes(1);
      expect(panes.typeLiteral).toHaveBeenCalledTimes(1);
      expect(panes.pressEnter).toHaveBeenCalledTimes(operation === 'pressEnter' ? 1 : 0);
      expect(store.get(id).promptsSent).toBe(0);
      if (action === 'stop') expect(store.get(id).state).toBe('stopped');
    });

    it('pauses an interrupted submission on restart without sending it again', async () => {
      const id = await begin();
      await vi.advanceTimersByTimeAsync(500);
      await engine.close();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(store.get(id).activity).toBe('sending');
      engine = createTaskDriverEngine(dependencies);
      engine.start();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(store.get(id)).toMatchObject({ activity: 'blocked', promptsSent: 0 });
      expect(store.openQuestion(id).message).toMatch(/interrupt/i);
      expect(panes.pressEnter).toHaveBeenCalledTimes(1);
    });

    it.each(['runStore', 'isClosing'])('rejects an invalid %s dependency', name => {
      expect(() => createTaskDriverEngine({ ...dependencies, [name]: null })).toThrow(name);
    });
  });

  describe('terminal read failures', () => {
    const miss = () => new TerminalUnavailableError();
    const nextPoll = (count = 1) => vi.advanceTimersByTimeAsync(count * DRIVER_TIMING.observationMs);
    const missPolls = count => {
      for (let i = 0; i < count; i += 1) panes.observe.mockRejectedValueOnce(miss());
    };

    it('keeps the same worker after a transport timeout and requires two fresh samples', async () => {
      await nextPoll();
      const { id } = store.listDriving()[0];
      decide.mockResolvedValue(prompt);
      panes.observe.mockImplementationOnce(() => withinDeadline(() => new Promise(() => {}), DRIVER_TIMING.runtimeMs));
      await nextPoll(2);
      expect(store.get(id)).toMatchObject({ state: 'driving', activity: 'waiting_for_agent', stopReason: null, promptsSent: 0 });
      expect(store.openQuestion(id)).toBeNull();
      expect(decide).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith('task_driver.read_unavailable', {
        id, role: 'investigator', phase: 'poll', fault: 'TerminalUnavailableError', time: expect.any(String),
      });
      await nextPoll();
      expect(started).toEqual(['sess-1']);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(panes.typeLiteral).toHaveBeenCalledExactlyOnceWith('%1', 'Check the save button');
      expect(panes.pressEnter).toHaveBeenCalledTimes(1);
      expect(store.get(id).promptsSent).toBe(1);
    });

    it('does not trust a partial worker snapshot or count misses across workers or successful reads', async () => {
      await nextPoll(0);
      const { id } = store.listDriving()[0];
      store.markWorker(id, 'fixer', {
        sessionId: 'sess-2', paneId: '%2', incarnationId: 'inc-2', agentCli: 'grok', status: 'settled',
      });
      let missing = 'sess-1';
      panes.observe.mockImplementation(async session => {
        if (session === missing) throw miss();
        return session === 'sess-1' ? ready(session) : { ...ready(session), paneId: '%2', incarnationId: 'inc-2', agentCli: 'grok' };
      });
      for (const session of ['sess-1', 'sess-2', 'sess-1']) {
        missing = session;
        await nextPoll(DRIVER_LIMITS.unansweredReadings - 1);
        expect(store.get(id)).toMatchObject({ state: 'driving', activity: 'waiting_for_agent' });
      }
      missing = null;
      decide.mockResolvedValue(prompt);
      await nextPoll();
      expect(decide).toHaveBeenCalledTimes(1);
      await nextPoll();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(panes.pressEnter).toHaveBeenCalledTimes(1);
    });

    it('asks once at six consecutive misses, pauses, then resumes on the original worker', async () => {
      await nextPoll(0);
      const { id } = store.listDriving()[0];
      missPolls(6);
      await nextPoll(5);
      expect(store.get(id)).toMatchObject({ state: 'driving', activity: 'waiting_for_agent' });
      await nextPoll();
      expect(store.get(id)).toMatchObject({ state: 'driving', activity: 'blocked', promptsSent: 0 });
      expect(store.openQuestion(id)?.message).toMatch(/investigator.*sess-1/);
      const reads = panes.observe.mock.calls.length;
      await nextPoll(8);
      expect(panes.observe).toHaveBeenCalledTimes(reads);
      expect(store.turns(id).filter(t => t.action === 'ask_owner')).toHaveLength(1);
      expect(panes.typeLiteral).not.toHaveBeenCalled();
      expect(engine.reply(id, 'The terminal is back').state).toBe('driving');
      missPolls(1);
      decide.mockResolvedValue(prompt);
      await nextPoll(3);
      expect(store.openQuestion(id)).toBeNull();
      expect(started).toEqual(['sess-1']);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(panes.pressEnter).toHaveBeenCalledTimes(1);
    });

    it('interrupts the idle timer when there was no reading', async () => {
      await nextPoll(0);
      const { id } = store.listDriving()[0];
      panes.observe.mockResolvedValue(idle());
      await nextPoll(6);
      missPolls(1);
      await nextPoll(7);
      expect(store.get(id)).toMatchObject({ state: 'driving', activity: 'waiting_for_agent' });
      await nextPoll();
      expect(store.openQuestion(id)?.message).toContain('input box');
    });

    it('does not launch a command if stopped while creating the worker terminal', async () => {
      await nextPoll(0);
      const { id } = store.listDriving()[0];
      store.markWorker(id, 'investigator', { promptsSent: 1 });
      decide.mockResolvedValueOnce(JSON.stringify({ action: 'open_worker', role: 'fixer', reason: 'Start fixing' }));
      const session = Promise.withResolvers();
      startSession.mockReturnValueOnce(session.promise);
      await nextPoll(2);
      expect(startSession).toHaveBeenCalledTimes(2);
      engine.stop(id, { reason: 'owner' });
      session.resolve({ id: 'sess-2' });
      await nextPoll(0);
      expect(typeLine).toHaveBeenCalledTimes(1);
      expect(deleteSession).not.toHaveBeenCalled();
    });

    it('leaves the worker alone if stopped during the last launch read retry', async () => {
      await nextPoll(0);
      const { id } = store.listDriving()[0];
      store.markWorker(id, 'investigator', { promptsSent: 1 });
      decide.mockImplementationOnce(async () => {
        panes.observe.mockRejectedValue(miss());
        return JSON.stringify({ action: 'open_worker', role: 'fixer', reason: 'Start fixing' });
      });
      await nextPoll(2);
      await vi.advanceTimersByTimeAsync(59_900);
      expect(store.get(id).activity).toBe('launching');
      engine.stop(id, { reason: 'owner' });
      await nextPoll();
      expect(deleteSession).not.toHaveBeenCalled();
      expect(store.openQuestion(id)).toBeNull();
    });

    it('does not submit text if stopped while typing after a read recovers', async () => {
      await nextPoll(0);
      const { id } = store.listDriving()[0];
      missPolls(1);
      decide.mockResolvedValue(prompt);
      panes.typeLiteral.mockImplementationOnce(async () => { engine.stop(id, { reason: 'owner' }); });
      await nextPoll(3);
      expect(panes.typeLiteral).toHaveBeenCalledTimes(1);
      expect(panes.pressEnter).not.toHaveBeenCalled();
      expect(store.get(id).promptsSent).toBe(0);
    });

    it('keeps a launched terminal through missed reads without reissuing its launch command', async () => {
      await nextPoll(0);
      const { id } = store.listDriving()[0];
      store.markWorker(id, 'investigator', { promptsSent: 1 });
      decide.mockImplementationOnce(async () => {
        missPolls(2);
        panes.observe.mockResolvedValueOnce({ ...ready('sess-2'), paneId: '%2', incarnationId: 'inc-2' });
        return JSON.stringify({ action: 'open_worker', role: 'fixer', reason: 'Start fixing' });
      });
      await nextPoll(2);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(started).toEqual(['sess-1', 'sess-2']);
      expect(typeLine).toHaveBeenCalledTimes(2);
      expect(deleteSession).not.toHaveBeenCalled();
      expect(store.ownsSession('sess-2')).toBe(true);
      expect(store.turns(id).map(t => t.role)).toEqual(['investigator', 'fixer']);
    });

    it('clears prior misses when an owner reply restarts sampling after an unrelated idle block', async () => {
      await nextPoll(0);
      const { id } = store.listDriving()[0];
      store.markWorker(id, 'fixer', {
        sessionId: 'sess-2', paneId: '%2', incarnationId: 'inc-2', agentCli: 'grok', status: 'working',
      });
      const fixer = { ...ready('sess-2'), paneId: '%2', incarnationId: 'inc-2', agentCli: 'grok' };
      panes.observe.mockImplementation(async s => s === 'sess-1' ? idle() : fixer);
      await nextPoll(2);
      panes.observe.mockImplementation(async s => {
        if (s === 'sess-2') throw miss();
        return idle();
      });
      await nextPoll(5);
      expect(store.openQuestion(id)?.message).toContain('investigator');
      engine.reply(id, 'Checked the editor');
      await nextPoll(2);
      expect(store.get(id).activity).toBe('waiting_for_agent');
      expect(store.openQuestion(id)).toBeNull();
    });

    it('drops a decision on a missed final check and reconsiders only on two new samples', async () => {
      await nextPoll(0);
      const { id } = store.listDriving()[0];
      decide.mockImplementationOnce(async () => {
        missPolls(1);
        return prompt;
      }).mockResolvedValue(JSON.stringify({ action: 'prompt', role: 'investigator', prompt: 'Fresh decision', reason: 'Inspect' }));
      await nextPoll(3);
      expect(store.get(id)).toMatchObject({ state: 'driving', activity: 'waiting_for_agent', promptsSent: 0 });
      expect(store.openQuestion(id)).toBeNull();
      expect(panes.typeLiteral).not.toHaveBeenCalled();
      await nextPoll();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(panes.typeLiteral).toHaveBeenCalledExactlyOnceWith('%1', 'Fresh decision');
      expect(panes.pressEnter).toHaveBeenCalledTimes(1);
    });

    it('bounds misses that only happen at the final check instead of requesting decisions forever', async () => {
      await nextPoll(0);
      const { id } = store.listDriving()[0];
      decide.mockImplementation(async () => {
        missPolls(1);
        return prompt;
      });
      await nextPoll(2 * DRIVER_LIMITS.discards);
      expect(decide).toHaveBeenCalledTimes(1 + DRIVER_LIMITS.discards);
      expect(store.get(id)).toMatchObject({ state: 'driving', activity: 'blocked', promptsSent: 0 });
      expect(store.openQuestion(id)?.message).toMatch(/investigator.*sess-1/);
      expect(panes.typeLiteral).not.toHaveBeenCalled();
    });

    it.each(['typeLiteral', 'pressEnter'])('never retries an ambiguous %s write as a read', async operation => {
      await nextPoll(0);
      const { id } = store.listDriving()[0];
      decide.mockResolvedValue(prompt);
      panes[operation].mockRejectedValueOnce(miss());
      await nextPoll(10);
      expect(store.get(id)).toMatchObject({ state: 'driving', activity: 'blocked' });
      expect(panes.typeLiteral).toHaveBeenCalledTimes(1);
      expect(panes.pressEnter).toHaveBeenCalledTimes(operation === 'pressEnter' ? 1 : 0);
    });

    it.each([
      ['gone', null], ['dead', { ...ready('sess-1'), dead: true }], ['replaced', { ...ready('sess-1'), paneId: '%9' }],
    ])('still stops on a confirmed %s worker following a missed read', async (_label, observation) => {
      await nextPoll(0);
      const { id } = store.listDriving()[0];
      missPolls(1);
      panes.observe.mockResolvedValueOnce(observation);
      await nextPoll(2);
      expect(store.get(id)).toMatchObject({ state: 'stopped', stopReason: 'session_ended' });
      expect(panes.typeLiteral).not.toHaveBeenCalled();
    });

    it('does not mask a different fault with the same name', async () => {
      await nextPoll(0);
      const { id } = store.listDriving()[0];
      panes.observe.mockRejectedValueOnce(Object.assign(new Error('invalid observation'), { name: 'TerminalUnavailableError' }));
      await nextPoll();
      expect(store.get(id)).toMatchObject({ state: 'stopped', stopReason: 'driver_failed' });
    });
  });

  describe('a refused answer', () => {
    const tooLong = JSON.stringify({ action: 'prompt', role: 'investigator', prompt: 'private '.repeat(300), reason: 'Investigate' });
    const rule = 'prompt: Use 1–2000 characters (it has 2399)';
    let id;
    beforeEach(async () => {
      await vi.advanceTimersByTimeAsync(0);
      id = store.listDriving()[0].id;
      decide.mockClear();
    });
    const logged = event => dependencies.logger.error.mock.calls.filter(([name]) => name === event).map(([, fields]) => fields);

    it('goes back to the driver once with the rule it broke, and the corrected one is carried out', async () => {
      decide.mockResolvedValueOnce(tooLong).mockResolvedValueOnce(prompt);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(decide).toHaveBeenCalledTimes(2);
      expect(decide.mock.calls[0][1]).not.toContain(rule);
      expect(decide.mock.calls[1][1]).toContain(rule);
      expect(decide.mock.calls[1][0]).toEqual(decide.mock.calls[0][0]);
      expect(panes.typeLiteral).toHaveBeenCalledExactlyOnceWith('%1', 'Check the save button');
      expect(store.openQuestion(id)).toBeNull();
      expect(logged('task_driver.decision_rejected')).toEqual([{ id, attempt: 1, rule, time: expect.any(String) }]);
      expect(logged('task_driver.decision_failed')).toEqual([]);
    });

    it('asks the owner with the rule after a second refusal, and logs no word of the answer', async () => {
      decide.mockResolvedValue(tooLong);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(decide).toHaveBeenCalledTimes(2);
      expect(panes.typeLiteral).not.toHaveBeenCalled();
      expect(store.openQuestion(id).message).toContain(rule);
      expect(store.openQuestion(id).message).not.toContain('private');
      expect(logged('task_driver.decision_rejected').map(({ attempt }) => attempt)).toEqual([1, 2]);
      expect(JSON.stringify(dependencies.logger.error.mock.calls)).not.toContain('private');

      engine.reply(id, 'Keep it short');
      decide.mockClear().mockResolvedValueOnce(tooLong).mockResolvedValueOnce(prompt);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(decide).toHaveBeenCalledTimes(2);
      expect(panes.typeLiteral).toHaveBeenCalledOnce();
    });

    it('is not repeated when the agent itself failed, and the log says how', async () => {
      decide.mockRejectedValue(new DecisionCliError('claude', 'timeout'));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(decide).toHaveBeenCalledOnce();
      expect(store.openQuestion(id)).not.toBeNull();
      expect(logged('task_driver.decision_failed')).toEqual([{ id, fault: 'DecisionCliError', cause: 'timeout', time: expect.any(String) }]);
    });

    it('is not corrected after the driver was switched off', async () => {
      decide.mockImplementationOnce(async () => {
        engine.stop(id, { reason: 'owner', message: null });
        return tooLong;
      });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(decide).toHaveBeenCalledOnce();
      expect(store.get(id).state).toBe('stopped');
    });

    it('does nothing with a correction that came after the driver was switched off', async () => {
      decide.mockResolvedValueOnce(tooLong).mockImplementationOnce(async () => {
        engine.stop(id, { reason: 'owner', message: null });
        return prompt;
      });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(decide).toHaveBeenCalledTimes(2);
      expect(panes.typeLiteral).not.toHaveBeenCalled();
      expect(store.openQuestion(id)).toBeNull();
    });
  });

  it('opens the investigator in a terminal it owns and records the action', async () => {
    await vi.waitFor(() => expect(store.turns(store.listDriving()[0].id).some(turn => turn.action === 'open_worker')).toBe(true));
    const current = store.listDriving()[0];
    const investigator = current.workers.find(worker => worker.role === 'investigator');
    expect(investigator.sessionId).toBe('sess-1');
    expect(store.ownsSession('sess-1')).toBe(true);
    expect(store.turns(current.id)[0]).toMatchObject({ action: 'open_worker', role: 'investigator', status: 'applied' });
  });
});
