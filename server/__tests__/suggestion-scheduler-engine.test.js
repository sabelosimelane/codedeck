import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';
import { createSuggestionContext } from '../prompt-suggestions/context.js';
import { createSuggestionScheduler } from '../prompt-suggestions/scheduler.js';
import { SuggestionRecordError } from '../prompt-suggestions/settings-store.js';

const revisions = {
  agentId: '11111111-1111-4111-8111-111111111111', agentRevision: 1, backgroundRevision: 1, settingsRevision: 1,
};
const enabled = {
  ...revisions, enabled: Object.fromEntries(SUGGESTION_PROVIDERS.map(provider => [provider, provider === 'codex'])),
};
const suggestion = { status: 'suggestion', text: 'Review this result', revisions };
const state = (value, fields) => ({ type: 'suggestion_state', state: value, ...fields });
const inactive = state('inactive');
const finished = state('finished');
const declined = state('declined');
const pending = state('pending');
const visible = state('visible', { id: 'suggestion-id', text: suggestion.text });
const empty = {
  text: 'prompt', executionStatus: 'idle', executionReason: 'agent_prompt_idle',
  agentCli: 'codex', foregroundCommand: 'codex', input: { kind: 'empty' },
  inMode: false, inputDisabled: false, needsInput: false, dead: false,
  backgroundAgents: 0, backgroundShells: 0,
};
const draft = { ...empty, input: { kind: 'draft' } };
const instanceOf = sessionId => `22222222-2222-4222-8222-22222222222${sessionId}`;

function fixture() {
  const a = connection('a');
  const b = connection('b');
  const contender = connection('a');
  const bound = Object.fromEntries([a, b].map(c => [c.sessionId, {
    hostId: 'local', sessionId: c.sessionId, paneId: '%1', incarnationId: c.incarnationId,
    provider: 'codex', conversationId: 'first', origin: 'start',
  }]));
  const turns = { a: 1, b: 1 };
  let currentConfig = enabled;
  let screen = empty;
  let automated = false;
  let resolution;
  const seen = new Set();
  const observe = vi.fn(async sessionId => ({
    ...screen, sessionId, paneId: '%1', incarnationId: instanceOf(sessionId),
  }));
  const read = vi.fn(async sessionId => {
    const { origin, ...identity } = bound[sessionId];
    return { state: 'ready', identity: { ...identity, turnId: String(turns[sessionId]) }, ordinal: turns[sessionId], packet: { sessionId } };
  });
  const confirms = vi.fn(() => true);
  const claim = vi.fn(({ identity }) => {
    const key = JSON.stringify(identity);
    if (seen.has(key)) return 'duplicate';
    seen.add(key);
    return 'claimed';
  });
  const bind = vi.fn(async ({ sessionId }) => ({ status: 'bound', binding: bound[sessionId], agentStartedAt: 0 }));
  const current = vi.fn(async sessionId => bound[sessionId]);
  const suggest = vi.fn(() => new Promise(resolve => { resolution = resolve; }));
  const newId = vi.fn().mockReturnValueOnce(visible.id).mockReturnValue('next-suggestion-id');
  const logger = { info: vi.fn(), warn: vi.fn() };
  const scheduler = createSuggestionScheduler({
    configuration: { current: () => currentConfig },
    panes: { observe },
    binder: { bind },
    sessions: { current },
    context: { read, confirms }, claims: { claim }, advisor: { suggest },
    isAutomated: () => automated, hostOf: () => 'local',
    clock: { now: Date.now, setTimeout, clearTimeout }, wallClock: Date.now,
    newId, logger,
  });
  return {
    a, b, contender, bound, turns, scheduler, observe, bind, current, read, confirms, claim, suggest, logger,
    screen: value => { screen = value; },
    config: value => { currentConfig = value; },
    automatic: () => { automated = true; },
    resolve: (value = suggestion) => resolution(value),
    focus: (c = a, active = true, inputGeneration = 0) => scheduler.focus(c, { active, inputGeneration }),
    signal: () => suggest.mock.calls[0][1].signal,
  };
}

function connection(sessionId) {
  return {
    sessionId, incarnationId: instanceOf(sessionId), attachmentId: sessionId,
    controls: vi.fn(() => true), send: vi.fn(),
  };
}

const frames = c => c.send.mock.calls.map(([message]) => message);
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100);
});
afterEach(() => vi.useRealTimers());

describe('scheduler engine', () => {
  it('lets the latest focus win and only asks for the latest of several background completions', async () => {
    const f = fixture();
    f.focus();
    f.focus(f.b);
    f.focus(f.a, false);
    f.turns.b = 4;
    f.scheduler.activity('b', { executionStatus: 'running' });
    f.turns.b = 5;
    await advance();
    expect(frames(f.a)).toEqual([inactive]);
    expect(frames(f.b)).toEqual([pending]);
    expect(f.claim).toHaveBeenCalledExactlyOnceWith(
      { identity: expect.objectContaining({ sessionId: 'b', turnId: '5' }), ordinal: 5 },
      { binding: f.bound.b },
    );
    f.resolve();
    await advance();
    expect(frames(f.b)).toEqual([pending, visible]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    expect(f.signal().aborted).toBe(false);
  });

  it.each([
    ['blur', f => f.focus(f.a, false), [pending, inactive]],
    ['takeover', f => { f.a.controls.mockReturnValue(false); f.scheduler.released(f.a); f.focus(f.contender); }, [pending, inactive]],
    ['typing', f => f.scheduler.input('a', 'x'), [pending, finished]],
    ['draft', f => f.screen(draft), [pending, finished]],
    ['conversation', f => { f.bound.a = { ...f.bound.a, conversationId: 'second' }; }, [pending, finished]],
    ['disabled', f => f.config(null), [pending, finished]],
    ['settings edit', f => f.config({ ...enabled, settingsRevision: 2 }), [pending, finished]],
    ['agent edit', f => f.config({ ...enabled, agentRevision: 2 }), [pending, finished]],
    ['background edit', f => f.config({ ...enabled, backgroundRevision: 2 }), [pending, finished]],
    ['driver start', f => f.automatic(), [pending, finished]],
    ['session end', f => f.scheduler.ended('a'), [pending, inactive]],
    ['close', f => { void f.scheduler.close(); }, [pending, inactive]],
  ])('aborts and drops a late reply after %s', async (_label, change, expected) => {
    const f = fixture();
    f.focus();
    await advance();
    expect(frames(f.a)).toEqual([pending]);
    change(f);
    await advance(1000);
    expect(frames(f.a)).toEqual(expected);
    expect(f.signal().aborted).toBe(true);
    f.resolve();
    await advance();
    expect(frames(f.a)).toEqual(expected);
    expect(f.suggest).toHaveBeenCalledTimes(1);
  });

  it('does not replay an interrupted turn after focus away and back', async () => {
    const f = fixture();
    f.focus();
    await advance();
    f.focus(f.a, false);
    f.focus();
    await advance();
    f.resolve();
    await advance();
    expect(frames(f.a)).toEqual([pending, inactive, finished]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    expect(f.signal().aborted).toBe(true);
  });

  it('does not consume a claim when a draft appears during an asynchronous context read', async () => {
    const f = fixture();
    const read = f.read.getMockImplementation();
    let finishRead;
    f.read.mockImplementationOnce(sessionId => new Promise(resolve => {
      finishRead = () => resolve(read(sessionId));
    }));
    f.focus();
    await advance();
    f.screen(draft);
    finishRead();
    await advance();
    expect(frames(f.a)).toEqual([state('waiting')]);
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.suggest).not.toHaveBeenCalled();
  });

  it('does not ask for a reopened turn until actual work is seen', async () => {
    const f = fixture();
    f.bound.a = { ...f.bound.a, origin: 'resume' };
    f.focus();
    await advance();
    expect(frames(f.a)).toEqual([finished]);
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.suggest).not.toHaveBeenCalled();
    await advance(200);
    f.scheduler.activity('a', { executionStatus: 'running' });
    f.turns.a = 2;
    await advance(800);
    f.resolve();
    await advance();
    expect(frames(f.a)).toEqual([finished, pending, visible]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    expect(f.signal().aborted).toBe(false);
  });

  it('asks for a later resumed turn that finished between polls', async () => {
    const f = fixture();
    f.bound.a = { ...f.bound.a, origin: 'resume' };
    f.focus();
    await advance();
    expect(frames(f.a)).toEqual([finished]);
    f.turns.a = 2;
    f.screen({ ...empty, text: 'reply then prompt' });
    await advance(1000);
    expect(f.claim).toHaveBeenCalledTimes(1);
    f.resolve();
    await advance();
    expect(frames(f.a)).toEqual([finished, pending, visible]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
  });

  it('clears a visible result on the next draft observation', async () => {
    const f = fixture();
    f.focus();
    await advance();
    f.resolve();
    await advance();
    f.screen(draft);
    await advance(1000);
    expect(frames(f.a)).toEqual([pending, visible, finished]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    expect(f.signal().aborted).toBe(true);
  });

  it('still delivers when the empty prompt redraws during the binding check', async () => {
    const f = fixture();
    f.focus();
    await advance();
    const bind = f.bind.getMockImplementation();
    let finishBind;
    f.bind.mockImplementationOnce(scope => new Promise(resolve => {
      finishBind = () => resolve(bind(scope));
    }));
    f.resolve();
    await advance();
    f.screen({ ...empty, text: 'prompt redrawn after a clock tick' });
    finishBind();
    await advance();
    expect(frames(f.a)).toEqual([pending, visible]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
  });

  it('drops a result if a draft appears during the binding check at delivery', async () => {
    const f = fixture();
    f.focus();
    await advance();
    const bind = f.bind.getMockImplementation();
    let finishBind;
    f.bind.mockImplementationOnce(scope => new Promise(resolve => {
      finishBind = () => resolve(bind(scope));
    }));
    f.resolve();
    await advance();
    f.screen(draft);
    finishBind();
    await advance();
    expect(frames(f.a)).toEqual([pending, finished]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    expect(f.signal().aborted).toBe(true);
  });

  it('waits for new evidence and reads unchanged withheld screens only every ten seconds', async () => {
    const f = fixture();
    f.read.mockResolvedValueOnce({ state: 'withheld', reason: 'missing_reply' });
    f.focus();
    await advance(9000);
    expect(frames(f.a)).toEqual([state('withheld', { reason: 'missing_reply' })]);
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.suggest).not.toHaveBeenCalled();
    await advance(1000);
    f.resolve();
    await advance();
    expect(frames(f.a)).toEqual([state('withheld', { reason: 'missing_reply' }), pending, visible]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    expect(f.signal().aborted).toBe(false);
  });

  it.each(['duplicate', 'stale', 'corrupt', 'rejected read'])('keeps %s from invoking the advisor', async mode => {
    const f = fixture();
    if (mode === 'corrupt') f.claim.mockImplementation(() => { throw new SuggestionRecordError('marker', ['ordinal']); });
    else if (mode === 'rejected read') f.read.mockRejectedValue(new Error('private data'));
    else f.claim.mockReturnValue(mode);
    f.focus();
    await advance();
    const expected = {
      corrupt: state('failed', { reason: 'invalid_data' }),
      'rejected read': state('failed', { reason: 'execution_failed' }),
    };
    expect(frames(f.a)).toEqual([expected[mode] ?? finished]);
    expect(f.suggest).not.toHaveBeenCalled();
    expect(JSON.stringify(f.logger.warn.mock.calls)).not.toContain('private data');
  });

  it.each([
    [{ status: 'none', revisions }, declined],
    [{ status: 'failed', reason: 'timeout' }, state('failed', { reason: 'timeout' })],
  ])('delivers %j once and never pays again on refocus', async (result, expected) => {
    const f = fixture();
    f.focus();
    await advance();
    f.resolve(result);
    await advance(3000);
    f.focus(f.a, false);
    f.focus();
    await advance();
    expect(frames(f.a)).toEqual([pending, expected]);
    expect(f.claim).toHaveBeenCalledTimes(1);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    expect(f.signal().aborted).toBe(false);
  });
});

const insertAction = { id: visible.id, action: 'insert' };
const authorization = { type: 'suggestion_insert', id: visible.id, inputGeneration: 7 };

async function withVisibleSuggestion() {
  const f = fixture();
  f.focus(f.a, true, 7);
  await advance();
  f.resolve();
  await advance();
  expect(frames(f.a)).toEqual([pending, visible]);
  return f;
}

function pauseObservation(f) {
  const observe = f.observe.getMockImplementation();
  let resume;
  f.observe.mockImplementationOnce(sessionId => new Promise(resolve => {
    resume = () => resolve(observe(sessionId));
  }));
  return () => resume();
}

describe('a completed result while the pane is unfocused', () => {
  it('retains an insertable suggestion across a mouse press and release while regaining focus', async () => {
    const f = await withVisibleSuggestion();
    f.focus(f.a, false, 7);
    f.scheduler.input('a', '\x1b[<0;55;8M');
    f.focus(f.a, true, 7);
    f.scheduler.input('a', '\x1b[<0;55;8m');
    await advance();
    f.scheduler.action(f.a, insertAction);
    await advance();
    expect(frames(f.a)).toEqual([pending, visible, authorization, finished]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
  });

  it('pauses polling and keeps one offer through blur and return, checking evidence again before insertion', async () => {
    const f = await withVisibleSuggestion();
    f.observe.mockClear();
    f.read.mockClear();
    f.focus(f.a, false, 7);
    f.focus(f.a, false, 7);
    await advance(30000);
    expect(f.observe).not.toHaveBeenCalled();
    expect(frames(f.a)).toEqual([pending, visible]);
    f.focus(f.a, true, 7);
    await advance();
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(frames(f.a)).toEqual([pending, visible]);
    f.scheduler.action(f.a, insertAction);
    await advance();
    expect(frames(f.a)).toEqual([pending, visible, authorization, finished]);
    expect(f.claim).toHaveBeenCalledTimes(1);
    expect(f.suggest).toHaveBeenCalledTimes(1);
  });

  it('does not replay a withheld reason, even when its retry comes due while blurred', async () => {
    const f = fixture();
    const missing = { state: 'withheld', reason: 'missing_reply' };
    f.read.mockResolvedValue(missing);
    f.focus();
    await advance();
    f.focus(f.a, false);
    await advance(30000);
    expect(f.read).toHaveBeenCalledTimes(1);
    f.focus();
    await advance();
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(frames(f.a)).toEqual([state('withheld', { reason: missing.reason })]);
    expect(f.suggest).not.toHaveBeenCalled();
  });

  it('ignores a stale pane read even if focus returned before it finished', async () => {
    const f = await withVisibleSuggestion();
    const resume = pauseObservation(f);
    await advance(1000);
    f.focus(f.a, false, 7);
    f.focus(f.a, true, 7);
    f.screen(draft);
    resume();
    f.screen(empty);
    await advance();
    expect(frames(f.a)).toEqual([pending, visible]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['input', f => f.scheduler.input('a', 'x')],
    ['the next turn', f => f.scheduler.activity('a', { executionStatus: 'running' })],
    ['a disconnect', f => f.scheduler.released(f.a)],
    ['session end', f => f.scheduler.ended('a')],
    ['a takeover', f => f.focus(f.contender)],
    ['a new input generation', f => f.focus(f.a, true, 8)],
    ['dismissal', f => f.scheduler.action(f.a, { ...insertAction, action: 'dismiss' })],
  ])('discards a paused offer after %s', async (_name, change) => {
    const f = await withVisibleSuggestion();
    f.focus(f.a, false, 7);
    expect(f.signal().aborted).toBe(false);
    change(f);
    expect(f.signal().aborted).toBe(true);
    f.focus(f.a, true, 8);
    f.scheduler.action(f.a, insertAction);
    await advance();
    expect(frames(f.a)).not.toContainEqual(expect.objectContaining({ type: 'suggestion_insert' }));
    expect(f.suggest).toHaveBeenCalledTimes(1);
  });

  it('does not queue insertion while blurred', async () => {
    const f = await withVisibleSuggestion();
    f.focus(f.a, false, 7);
    f.scheduler.action(f.a, insertAction);
    f.focus(f.a, true, 7);
    await advance();
    expect(frames(f.a)).not.toContainEqual(authorization);
    expect(f.suggest).toHaveBeenCalledTimes(1);
  });

  it('invalidates the offer on return when the turn changed behind an identical screen', async () => {
    const f = await withVisibleSuggestion();
    f.focus(f.a, false, 7);
    f.turns.a += 1;
    f.focus(f.a, true, 7);
    await advance();
    expect(frames(f.a)).toEqual([pending, visible, finished, pending]);
    f.scheduler.action(f.a, insertAction);
    f.resolve();
    await advance();
    expect(frames(f.a).at(-1)).toMatchObject({ state: 'visible', id: 'next-suggestion-id' });
    expect(frames(f.a)).not.toContainEqual(authorization);
  });
});

function recordedTurn(number) {
  const turnId = `t${number}`;
  const seq = number * 3;
  return [
    { kind: 'prompt', seq, turnId, text: `Review change ${number}`, source: 'typed' },
    { kind: 'reply', seq: seq + 1, turnId, text: `Reviewed change ${number}` },
    { kind: 'completed', seq: seq + 2, turnId },
  ];
}

function recordedEvidence(f) {
  const cwd = '/repo/web';
  Object.assign(f.bound.a, { cwd, worktreeRoot: '/repo' });
  let record = { cwd, conversationId: f.bound.a.conversationId, fromStart: true, events: recordedTurn(1) };
  const context = createSuggestionContext({
    sessions: { current: f.current },
    readersFor: () => ({ codex: { conversation: () => record } }),
    report: vi.fn(),
  });
  f.read.mockImplementation(context.read);
  f.confirms.mockImplementation(context.confirms);
  return {
    'new turn': () => record.events.push(...recordedTurn(2)),
    'missing thread': () => { record = null; },
    gap: () => record.events.push({ kind: 'gap', seq: 9, turnId: 't2' }),
    'revised reply': () => { record.events[1].text = 'Reviewed a different change'; },
    'revised ordinal': () => f.read.mockImplementation(async (...args) => {
      const candidate = await context.read(...args);
      return { ...candidate, ordinal: candidate.ordinal + 1 };
    }),
    'unchanged turn': () => {},
  };
}

const evidenceChanges = [
  'new turn', 'missing thread', 'gap',
  'revised reply', 'revised ordinal', 'unchanged turn',
];

async function startEvidenceCheck(f, stage) {
  f.focus(f.a, true, 7);
  await advance();
  expect(frames(f.a)).toEqual([pending]);
  if (stage === 'insert') {
    f.resolve();
    await advance();
    expect(frames(f.a)).toEqual([pending, visible]);
  }
  return () => {
    if (stage === 'insert') f.scheduler.action(f.a, insertAction);
    else f.resolve();
  };
}

function pauseCall(mock, callNumber = 2) {
  let resume;
  for (let call = 1; call < callNumber; call += 1) {
    mock.mockImplementationOnce(mock.getMockImplementation());
  }
  mock.mockImplementationOnce(async (...args) => {
    await new Promise(resolve => { resume = resolve; });
    return mock.getMockImplementation()(...args);
  });
  return () => {
    expect(resume).toBeTypeOf('function');
    resume();
  };
}

describe('evidence before the first claim', () => {
  describe.each([
    ['last pane capture', 'observe', 2],
    // The context read itself looks up the binding twice before the final lookup.
    ['final binding lookup', 'current', 3],
  ])('during %s', (_point, port, callNumber) => {
    it.each([
      ['new turn', 't2', 'Reviewed change 2'],
      ['missing thread', null, null],
      ['gap', null, null],
      ['revised reply', 't1', 'Reviewed a different change'],
      ['unchanged turn', 't1', 'Reviewed change 1'],
    ])('checks %s before consuming the turn', async (change, turnId, latestReply) => {
      const f = fixture();
      const changes = recordedEvidence(f);
      const resume = pauseCall(f[port], callNumber);
      f.focus();
      await advance();
      expect(f.read).toHaveBeenCalledTimes(1);
      expect(f.claim).not.toHaveBeenCalled();
      changes[change]();
      resume();
      await advance();

      if (change === 'unchanged turn') {
        expect(frames(f.a)).toEqual([pending]);
      } else {
        expect(frames(f.a)).toEqual([state('waiting')]);
        expect(f.claim).not.toHaveBeenCalled();
        expect(f.suggest).not.toHaveBeenCalled();
      }
      await advance(12000);
      if (turnId === null) {
        expect(f.claim).not.toHaveBeenCalled();
        expect(f.suggest).not.toHaveBeenCalled();
        expect(frames(f.a).at(-1)).toEqual(state('withheld', {
          reason: change === 'gap' ? 'incomplete_history' : 'missing_objective',
        }));
      } else {
        expect(f.claim).toHaveBeenCalledTimes(1);
        expect(f.claim.mock.calls[0][0].identity.turnId).toBe(turnId);
        expect(f.suggest.mock.calls[0][0]).not.toHaveProperty('instructions');
        expect(f.suggest).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ latestReply }),
          { signal: f.signal() },
        );
        f.resolve();
        await advance();
      }
      await f.scheduler.close();
    });
  });

  it('waits for an external draft typed during the final binding lookup to clear', async () => {
    const f = fixture();
    recordedEvidence(f);
    const resume = pauseCall(f.current, 3);
    f.focus();
    await advance();
    f.screen(draft);
    resume();
    await advance(1000);
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.suggest).not.toHaveBeenCalled();
    expect(frames(f.a)).toEqual([state('waiting')]);

    f.screen(empty);
    await advance(1000);
    expect(f.claim).toHaveBeenCalledTimes(1);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    f.resolve();
    await advance();
    expect(frames(f.a)).toEqual([state('waiting'), pending, visible]);
    await f.scheduler.close();
  });

  it('does not claim or suggest if confirmation throws', async () => {
    const f = fixture();
    f.confirms.mockImplementationOnce(() => { throw new Error('confirmation failed'); });
    f.focus();
    await advance();
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.suggest).not.toHaveBeenCalled();
    expect(frames(f.a)).toEqual([state('failed', { reason: 'execution_failed' })]);
    await f.scheduler.close();
  });

  it('does not claim or suggest if confirmation no longer matches', async () => {
    const f = fixture();
    f.confirms.mockReturnValue(false);
    f.focus();
    await advance();
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.suggest).not.toHaveBeenCalled();
    expect(frames(f.a)).toEqual([state('waiting')]);
    await f.scheduler.close();
  });
});

describe.each(['delivery', 'insert'])('evidence before %s', stage => {
  const initialFrames = stage === 'insert' ? [pending, visible] : [pending];

  it.each(evidenceChanges)('checks %s against the original claimed turn', async change => {
    const f = fixture();
    const changes = recordedEvidence(f);
    const check = await startEvidenceCheck(f, stage);
    changes[change]();
    check();
    await advance();

    if (change === 'unchanged turn') {
      if (stage === 'delivery') {
        f.scheduler.action(f.a, insertAction);
        await advance();
      }
      expect(frames(f.a)).toEqual([pending, visible, authorization, finished]);
      expect(f.read).toHaveBeenCalledTimes(5);
    } else {
      const sent = frames(f.a);
      expect(sent.slice(0, initialFrames.length + 1)).toEqual([...initialFrames, finished]);
      expect(sent.slice(initialFrames.length).some(frame =>
        frame.state === 'visible' || frame.type === 'suggestion_insert')).toBe(false);
      expect(f.signal().aborted).toBe(true);
    }

    if (change === 'new turn') {
      expect(f.suggest).toHaveBeenCalledTimes(2);
      expect(f.claim.mock.calls.map(([claim]) => claim.identity.turnId)).toEqual(['t1', 't2']);
      f.resolve({ ...suggestion, text: 'Advice for turn two' });
      await advance(3000);
      const id = stage === 'delivery' ? visible.id : 'next-suggestion-id';
      expect(frames(f.a).slice(initialFrames.length)).toEqual([
        finished, pending, state('visible', { id, text: 'Advice for turn two' }),
      ]);
      expect(f.suggest).toHaveBeenCalledTimes(2);
      expect(f.claim).toHaveBeenCalledTimes(2);
    } else {
      expect(f.suggest).toHaveBeenCalledTimes(1);
      expect(f.claim.mock.calls.map(([claim]) => claim.identity.turnId)).toEqual(['t1']);
    }
    await f.scheduler.close();
  });

  it('clears the offer when reading the evidence throws', async () => {
    const f = fixture();
    const check = await startEvidenceCheck(f, stage);
    f.read.mockRejectedValueOnce(new Error('private transcript'));
    check();
    await advance();
    expect(frames(f.a)).toEqual([...initialFrames, state('failed', { reason: 'execution_failed' })]);
    expect(f.signal().aborted).toBe(true);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    expect(f.logger.warn.mock.calls).toEqual([['suggestion.scheduler', { name: 'Error' }]]);
    await f.scheduler.close();
  });

  const interrupts = [
    ['input', f => f.scheduler.input('a'), finished],
    ['blur', f => f.focus(f.a, false, 7), inactive],
    ['advisor change', f => f.config({ ...enabled, agentRevision: 2 }), finished],
    ['draft', f => f.screen(draft), finished],
  ];
  if (stage === 'insert') interrupts.push([
    'dismiss', f => f.scheduler.action(f.a, { ...insertAction, action: 'dismiss' }), finished,
  ]);

  it.each(interrupts)('lets %s win while the evidence read is in flight', async (_name, interrupt, outcome) => {
    const f = fixture();
    const check = await startEvidenceCheck(f, stage);
    const read = f.read.getMockImplementation();
    let resume;
    f.read.mockImplementationOnce((...args) => new Promise(resolve => {
      resume = () => resolve(read(...args));
    }));
    check();
    await advance();
    expect(resume).toBeTypeOf('function');
    interrupt(f);
    resume();
    await advance();
    expect(frames(f.a)).toEqual([...initialFrames, outcome]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    await f.scheduler.close();
  });

  describe.each([
    ['capture two', 'observe', 2, true],
    ['second read', 'read', 2, true],
    ['capture three', 'observe', 3, false],
  ])('during %s', (_point, port, callNumber, checksAsyncOrdinal) => {
    it.each([
      ['new turn', pending],
      ['missing thread', state('withheld', { reason: 'missing_objective' })],
      ['gap', state('withheld', { reason: 'incomplete_history' })],
      ['revised reply', finished],
      ['unchanged turn', visible],
      ...(checksAsyncOrdinal ? [['revised ordinal', finished]] : []),
    ])('checks %s before sending', async (change, outcome) => {
      const f = fixture();
      const changes = recordedEvidence(f);
      const check = await startEvidenceCheck(f, stage);
      const capturesBefore = f.observe.mock.calls.length;
      const resume = pauseCall(f[port], callNumber);

      check();
      await advance();
      expect(frames(f.a)).toEqual(initialFrames);
      if (port === 'observe') {
        expect(f.observe.mock.calls.slice(capturesBefore)).toEqual(Array.from({ length: callNumber }, () => ['a']));
      }
      changes[change]();
      resume();
      await advance();

      if (change === 'unchanged turn') {
        expect(f.observe.mock.calls.slice(capturesBefore)).toEqual([['a'], ['a'], ['a']]);
        expect(frames(f.a)).toEqual(stage === 'insert'
          ? [pending, visible, authorization, finished]
          : [pending, visible]);
      } else {
        const afterCheck = outcome === finished ? [finished] : [finished, outcome];
        expect(frames(f.a)).toEqual([...initialFrames, ...afterCheck]);
        expect(f.signal().aborted).toBe(true);
      }

      const requestedTurns = change === 'new turn' ? ['t1', 't2'] : ['t1'];
      if (change === 'new turn') {
        f.resolve({ ...suggestion, text: 'Advice for turn two' });
        await advance();
      }
      await advance(3000);
      if (change === 'new turn') {
        const id = stage === 'delivery' ? visible.id : 'next-suggestion-id';
        expect(frames(f.a)).toEqual([
          ...initialFrames, finished, pending, state('visible', { id, text: 'Advice for turn two' }),
        ]);
      } else if (change !== 'unchanged turn') {
        expect(frames(f.a)).toEqual(outcome === finished
          ? [...initialFrames, finished]
          : [...initialFrames, finished, outcome]);
      }
      expect(f.claim.mock.calls.map(([claim]) => claim.identity.turnId)).toEqual(requestedTurns);
      expect(f.suggest).toHaveBeenCalledTimes(requestedTurns.length);
      await f.scheduler.close();
    });
  });

  it.each([
    ...interrupts.filter(([name]) => name !== 'draft'),
    ['draft', f => {
      f.screen(draft);
      f.scheduler.input('a');
    }, finished],
    ['control loss', f => f.a.controls.mockReturnValue(false), inactive],
    ['running activity', f => {
      f.screen({ ...empty, executionStatus: 'running' });
      f.scheduler.activity('a', { executionStatus: 'running' });
    }, finished],
  ])('lets %s win while the second read is in flight', async (_name, interrupt, outcome) => {
    const f = fixture();
    const check = await startEvidenceCheck(f, stage);
    const resume = pauseCall(f.read);
    check();
    await advance();
    expect(frames(f.a)).toEqual(initialFrames);
    interrupt(f);
    resume();
    await advance();
    expect(frames(f.a).slice(0, initialFrames.length + 1)).toEqual([...initialFrames, outcome]);
    expect(frames(f.a).slice(initialFrames.length).some(frame =>
      frame.state === 'visible' || frame.type === 'suggestion_insert')).toBe(false);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    await f.scheduler.close();
  });

  // These change only the terminal, as another tmux client does: the scheduler gets no input or activity call.
  const observeOnly = (f, change) => {
    const observe = f.observe.getMockImplementation();
    f.observe.mockImplementation(async sessionId => ({ ...await observe(sessionId), ...change }));
  };
  const paneChanges = [
    ['a draft', f => f.screen(draft)],
    ['a dialog', f => f.screen({ ...empty, needsInput: true })],
    ['running work', f => f.screen({ ...empty, executionStatus: 'running' })],
    ['another pane', f => observeOnly(f, { paneId: '%2' })],
    ['another terminal instance', f => observeOnly(f, { incarnationId: instanceOf('b') })],
    ['another enabled provider', f => f.screen({ ...empty, agentCli: 'claude', foregroundCommand: 'claude' }),
      { ...enabled, enabled: { ...enabled.enabled, claude: true } }],
    ['an unreadable pane', f => f.observe.mockRejectedValue(new Error('private pane'))],
  ];

  describe.each(['first', 'second'])('while only the pane changes during the %s read', which => {
    it.each(paneChanges)('neither shows nor authorizes over %s', async (_name, change, config = enabled) => {
      const f = fixture();
      f.config(config);
      const check = await startEvidenceCheck(f, stage);
      let resume;
      if (which === 'second') resume = pauseCall(f.read);
      else {
        const read = f.read.getMockImplementation();
        f.read.mockImplementationOnce(async (...args) => {
          await new Promise(resolve => { resume = resolve; });
          return read(...args);
        });
      }
      check();
      await advance();
      expect(frames(f.a)).toEqual(initialFrames);
      change(f);
      resume();
      await advance(3000);

      const sent = frames(f.a);
      expect(sent.slice(0, initialFrames.length + 1)).toEqual([...initialFrames, finished]);
      expect(sent.slice(initialFrames.length).some(frame =>
        frame.state === 'visible' || frame.type === 'suggestion_insert')).toBe(false);
      expect(f.signal().aborted).toBe(true);
      expect(f.suggest).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(f.logger.warn.mock.calls)).not.toContain('private pane');
      await f.scheduler.close();
    });
  });

  describe.each(['first', 'second'])('while only the pane changes during the %s read', which => {
    it('still shows or authorizes over a redrawn empty prompt', async () => {
      const f = fixture();
      const check = await startEvidenceCheck(f, stage);
      let resume;
      if (which === 'second') resume = pauseCall(f.read);
      else {
        const read = f.read.getMockImplementation();
        f.read.mockImplementationOnce(async (...args) => {
          await new Promise(resolve => { resume = resolve; });
          return read(...args);
        });
      }
      check();
      await advance();
      expect(frames(f.a)).toEqual(initialFrames);
      f.screen({ ...empty, text: 'another prompt' });
      resume();
      await advance(3000);

      const sent = frames(f.a);
      if (stage === 'insert') {
        expect(sent).toEqual([pending, visible, authorization, finished]);
      } else {
        expect(sent).toEqual([pending, visible]);
      }
      expect(f.suggest).toHaveBeenCalledTimes(1);
      await f.scheduler.close();
    });
  });

  it.each([
    ['a draft appears', f => f.screen(draft)],
    ['the binding changes', f => { f.bound.a = { ...f.bound.a, conversationId: 'second' }; }],
  ])('sends nothing when %s during the last binding check', async (_name, change) => {
    const f = fixture();
    const check = await startEvidenceCheck(f, stage);
    const resume = pauseCall(f.current);
    check();
    await advance();
    expect(f.read).toHaveBeenCalledTimes(stage === 'insert' ? 5 : 3);
    expect(frames(f.a)).toEqual(initialFrames);
    change(f);
    resume();
    await advance();
    expect(frames(f.a)).toEqual([...initialFrames, finished]);
    expect(f.signal().aborted).toBe(true);
    await f.scheduler.close();
  });

  it('lets browser input win during the last capture', async () => {
    const f = fixture();
    const check = await startEvidenceCheck(f, stage);
    const observe = f.observe.getMockImplementation();
    let resume;
    f.observe.mockImplementationOnce(observe).mockImplementationOnce(observe).mockImplementationOnce(async (...args) => {
      const seen = await observe(...args);
      await new Promise(resolve => { resume = resolve; });
      return seen;
    });
    check();
    await advance();
    expect(resume).toBeTypeOf('function');
    expect(frames(f.a)).toEqual(initialFrames);
    f.scheduler.input('a');
    resume();
    await advance();
    expect(frames(f.a)).toEqual([...initialFrames, finished]);
    await f.scheduler.close();
  });

  it('clears the offer when confirmation no longer matches', async () => {
    const f = fixture();
    const check = await startEvidenceCheck(f, stage);
    f.confirms.mockReturnValue(false);
    check();
    await advance();
    expect(frames(f.a)).toEqual([...initialFrames, finished]);
    expect(f.signal().aborted).toBe(true);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    await f.scheduler.close();
  });

  it('clears the offer when the second read throws', async () => {
    const f = fixture();
    const check = await startEvidenceCheck(f, stage);
    f.read.mockImplementationOnce(f.read.getMockImplementation())
      .mockRejectedValueOnce(new Error('private transcript'));
    check();
    await advance();
    expect(frames(f.a)).toEqual([...initialFrames, state('failed', { reason: 'execution_failed' })]);
    expect(f.signal().aborted).toBe(true);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    expect(f.logger.warn.mock.calls).toEqual([['suggestion.scheduler', { name: 'Error' }]]);
    await f.scheduler.close();
  });
});

describe.each(['pending', 'visible'])('external turn while advice is %s', stage => {
  it('keeps advice on a redraw and replaces it when another turn finishes between polls', async () => {
    const f = fixture();
    const changes = recordedEvidence(f);
    let finishFirst;
    f.suggest.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
    f.focus();
    await advance();
    if (stage === 'visible') {
      finishFirst(suggestion);
      await advance();
    }
    const initial = stage === 'visible' ? [pending, visible] : [pending];
    f.screen({ ...empty, text: 'same answer after a resize' });
    await advance(1000);
    expect(frames(f.a)).toEqual(initial);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    expect(f.signal().aborted).toBe(false);

    // A request made through another tmux client can finish before we see it running.
    changes['new turn']();
    f.screen({ ...empty, text: 'a new answer and an empty prompt' });
    await advance(1000);
    expect(frames(f.a)).toEqual([...initial, finished, pending]);
    expect(f.signal().aborted).toBe(true);
    expect(f.claim.mock.calls.map(([claim]) => claim.identity.turnId)).toEqual(['t1', 't2']);
    expect(f.suggest.mock.calls.map(([packet]) => packet.latestReply)).toEqual(['Reviewed change 1', 'Reviewed change 2']);
    if (stage === 'pending') finishFirst(suggestion);
    f.resolve({ ...suggestion, text: 'Advice for turn two' });
    await advance(2000);
    const id = stage === 'visible' ? 'next-suggestion-id' : visible.id;
    expect(frames(f.a)).toEqual([...initial, finished, pending, state('visible', { id, text: 'Advice for turn two' })]);
    expect(f.suggest).toHaveBeenCalledTimes(2);
    await f.scheduler.close();
  });
});

it('does not reread transcripts on idle ticks for pending or visible offers', async () => {
  const f = fixture();
  const deliver = await startEvidenceCheck(f, 'delivery');
  await advance(5000);
  expect(f.read).toHaveBeenCalledTimes(1);
  deliver();
  await advance();
  expect(f.read).toHaveBeenCalledTimes(3);
  await advance(5000);
  expect(frames(f.a)).toEqual([pending, visible]);
  expect(f.read).toHaveBeenCalledTimes(3);
  await f.scheduler.close();
});

describe('single-use suggestion insertion', () => {
  it('keeps Insert available through pointer movement and terminal colour reports', async () => {
    const f = await withVisibleSuggestion();
    f.scheduler.input('a', '\x1b[<35;55;8M');
    f.scheduler.input('a', '\x1b]11;rgb:ffff/eeee/aaaa\x1b\\');
    f.scheduler.action(f.a, insertAction);
    await advance();
    expect(frames(f.a)).toEqual([pending, visible, authorization, finished]);
  });

  it.each(['\x1b[<64;55;8M', '\x1b[<2;55;8M', '\x1b[I', '\x1b[<64;55;8M\x1b[<65;55;8M'])(
    'keeps Insert available through terminal report %j',
    async data => {
      const f = await withVisibleSuggestion();
      f.scheduler.input('a', data);
      f.scheduler.action(f.a, insertAction);
      await advance();
      expect(frames(f.a)).toEqual([pending, visible, authorization, finished]);
    },
  );

  it('ignores unknown IDs and authorizes concurrent and repeated actions only once after a new check', async () => {
    const f = await withVisibleSuggestion();
    f.scheduler.action(f.a, { ...insertAction, id: 'stale-or-unknown' });
    await advance();
    expect(frames(f.a)).toEqual([pending, visible]);

    f.screen({ ...empty, text: 'prompt redrawn after the bar appeared' });
    const observeCount = f.observe.mock.calls.length;
    f.scheduler.action(f.a, insertAction);
    f.scheduler.action(f.a, insertAction);
    expect(frames(f.a)).toEqual([pending, visible]);
    await advance();
    const observedAfterClick = f.observe.mock.calls.slice(observeCount);
    f.scheduler.action(f.a, insertAction);
    await advance();
    expect(observedAfterClick).toEqual([['a'], ['a'], ['a']]);
    expect(frames(f.a)).toEqual([pending, visible, authorization, finished]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    expect(f.claim).toHaveBeenCalledTimes(1);
  });

  it('finishes for a connection that was never active and leaves the current offer intact', async () => {
    const f = await withVisibleSuggestion();
    f.scheduler.action(f.contender, insertAction);
    expect(frames(f.contender)).toEqual([finished]);
    expect(frames(f.a)).toEqual([pending, visible]);
  });

  it('consumes a dismissal, including across focus loss and return', async () => {
    const f = await withVisibleSuggestion();
    f.scheduler.action(f.a, { ...insertAction, action: 'dismiss' });
    f.scheduler.action(f.a, insertAction);
    await advance();
    expect(frames(f.a)).toEqual([pending, visible, finished]);
    f.focus(f.a, false, 7);
    f.focus(f.a, true, 7);
    await advance();
    f.scheduler.action(f.a, insertAction);
    await advance();
    expect(frames(f.a)).toEqual([pending, visible, finished, inactive, finished]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
  });

  it('leaves a newer offer visible when the dismissed ID is replayed', async () => {
    const f = await withVisibleSuggestion();
    f.scheduler.action(f.a, { ...insertAction, action: 'dismiss' });
    f.turns.a = 2;
    f.scheduler.activity('a', { executionStatus: 'running' });
    await advance(1000);
    f.resolve();
    await advance();
    const next = state('visible', { ...visible, id: 'next-suggestion-id' });
    f.scheduler.action(f.a, insertAction);
    await advance();
    expect(frames(f.a)).toEqual([pending, visible, finished, pending, next]);
  });

  it('detects a draft that appears while checking the live binding', async () => {
    const f = await withVisibleSuggestion();
    let resume;
    f.current.mockImplementationOnce(async sessionId => {
      await new Promise(resolve => { resume = resolve; });
      return f.bound[sessionId];
    });
    f.scheduler.action(f.a, insertAction);
    await advance();
    expect(resume).toBeTypeOf('function');
    f.screen(draft);
    resume();
    await advance();
    expect(frames(f.a)).toEqual([pending, visible, finished]);
  });

  it('still authorizes after an empty prompt redraws during the final check', async () => {
    const f = await withVisibleSuggestion();
    const observe = f.observe.getMockImplementation();
    let resume;
    f.observe.mockImplementationOnce(async sessionId => {
      const first = await observe(sessionId);
      await new Promise(resolve => { resume = resolve; });
      return first;
    });
    f.scheduler.action(f.a, insertAction);
    await advance();
    expect(resume).toBeTypeOf('function');
    f.screen({ ...empty, text: 'changed prompt' });
    resume();
    await advance();
    expect(frames(f.a)).toEqual([pending, visible, authorization, finished]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['draft', f => f.screen(draft), finished],
    ['control takeover', f => f.a.controls.mockReturnValue(false), inactive],
    ['workflow or driver takeover', f => f.automatic(), finished],
    ['disconnect', f => f.scheduler.released(f.a), inactive],
    ['blur', f => f.focus(f.a, false, 7), inactive],
    ['changed settings', f => f.config({ ...enabled, settingsRevision: 2 }), finished],
    ['failed pane read', f => f.observe.mockRejectedValueOnce(new Error('private pane text')), finished],
    ['new generation', f => f.focus(f.a, true, 8), finished],
    ['raw typing or paste', f => f.scheduler.input('a'), finished],
    ['new running evidence', f => f.scheduler.activity('a', { executionStatus: 'running' }), finished],
    ['new conversation binding', f => { f.bound.a = { ...f.bound.a, conversationId: 'second' }; }, finished],
  ])('refuses authorization after %s arrives during the final check', async (_name, change, terminalState) => {
    const f = await withVisibleSuggestion();
    const observe = f.observe.getMockImplementation();
    let resume;
    f.observe.mockImplementationOnce(async sessionId => {
      const first = await observe(sessionId);
      await new Promise(resolve => { resume = resolve; });
      return first;
    });
    f.scheduler.action(f.a, insertAction);
    await advance();
    expect(resume).toBeTypeOf('function');
    change(f);
    resume();
    await advance();
    expect(frames(f.a)).toEqual([pending, visible, terminalState]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.logger.warn.mock.calls)).not.toContain('private pane text');
  });

  it('starts fresh when a periodic observation was already in progress when the action arrived', async () => {
    const f = await withVisibleSuggestion();
    const resume = pauseObservation(f);
    await advance(1000);
    const beforeClick = f.observe.mock.calls.length;
    f.scheduler.action(f.a, insertAction);
    resume();
    await advance();
    expect(f.observe.mock.calls.slice(beforeClick)).toEqual([['a'], ['a'], ['a']]);
    expect(frames(f.a)).toEqual([pending, visible, authorization, finished]);
  });
});

describe('the reason of a failed request', () => {
  it.each([
    ['a refused answer', f => f.resolve({ status: 'failed', reason: 'invalid_reply' }), 'invalid_reply'],
    ['a request that threw', f => f.suggest.mockRejectedValueOnce(new Error('private')), 'execution_failed'],
  ])('stays after %s while the terminal only draws itself again, until the next turn', async (_name, fail, reason) => {
    const f = fixture();
    if (reason === 'execution_failed') fail(f);
    f.focus();
    await advance();
    if (reason !== 'execution_failed') fail(f);
    await advance();
    const failed = state('failed', { reason });
    expect(frames(f.a)).toEqual([pending, failed]);

    f.screen({ ...empty, text: 'prompt at another size' });
    await advance(3000);
    expect(frames(f.a)).toEqual([pending, failed]);
    expect(f.suggest).toHaveBeenCalledTimes(1);

    f.turns.a += 1;
    f.screen({ ...empty, text: 'next answer' });
    await advance(1000);
    expect(frames(f.a)).toEqual([pending, failed, pending]);
    f.resolve();
    await f.scheduler.close();
  });

  it('does not outlive a draft', async () => {
    const f = fixture();
    f.focus();
    await advance();
    f.resolve({ status: 'failed', reason: 'timeout' });
    await advance();
    f.screen(draft);
    await advance(1000);
    f.screen(empty);
    await advance(1000);
    expect(frames(f.a)).toEqual([pending, state('failed', { reason: 'timeout' }), state('waiting'), finished]);
    await f.scheduler.close();
  });

  it('is not kept for a reading that failed and works again', async () => {
    const f = fixture();
    f.focus();
    await advance();
    f.resolve({ status: 'none', revisions });
    await advance();
    f.read.mockRejectedValueOnce(new Error('private'));
    f.screen({ ...empty, text: 'again' });
    await advance(1000);
    f.screen({ ...empty, text: 'and again' });
    await advance(1000);
    expect(frames(f.a)).toEqual([pending, declined, state('failed', { reason: 'execution_failed' }), finished]);
    await f.scheduler.close();
  });
});

describe('an advisor that declined', () => {
  it('says so, and stays while the terminal only draws itself again, until the next turn', async () => {
    const f = fixture();
    f.focus();
    await advance();
    f.resolve({ status: 'none', revisions });
    await advance();
    expect(frames(f.a)).toEqual([pending, declined]);

    f.screen({ ...empty, text: 'prompt at another size' });
    await advance(3000);
    expect(frames(f.a)).toEqual([pending, declined]);
    expect(f.suggest).toHaveBeenCalledTimes(1);

    f.turns.a += 1;
    f.screen({ ...empty, text: 'next answer' });
    await advance(1000);
    expect(frames(f.a)).toEqual([pending, declined, pending]);
    f.resolve();
    await f.scheduler.close();
  });

  it('does not outlive a draft', async () => {
    const f = fixture();
    f.focus();
    await advance();
    f.resolve({ status: 'none', revisions });
    await advance();
    f.screen(draft);
    await advance(1000);
    f.screen(empty);
    await advance(1000);
    expect(frames(f.a)).toEqual([pending, declined, state('waiting'), finished]);
    await f.scheduler.close();
  });
});

describe('a terminal that has not rendered a reply yet', () => {
  it('waits and asks nobody', async () => {
    const f = fixture();
    f.bind.mockResolvedValue({ status: 'pending' });
    f.focus();
    await advance(12000);
    expect(frames(f.a)).toEqual([state('waiting')]);
    expect(f.suggest).not.toHaveBeenCalled();
    await f.scheduler.close();
  });
});

describe('a terminal with nothing new since the reply that was asked about', () => {
  const unchanged = { status: 'unchanged' };

  it('keeps what the request ended with, and asks nobody', async () => {
    const f = fixture();
    f.focus();
    await advance();
    f.resolve({ status: 'none', revisions });
    await advance();
    f.bind.mockResolvedValue(unchanged);
    f.screen({ ...empty, text: 'the output of a command of the owner' });
    await advance(12000);
    expect(frames(f.a)).toEqual([pending, declined]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    await f.scheduler.close();
  });

  it('shows nothing where nothing was shown, and never that the conversation is not identified', async () => {
    const f = fixture();
    f.bind.mockResolvedValue(unchanged);
    f.focus();
    await advance(12000);
    expect(frames(f.a)).toEqual([finished]);
    expect(f.read).not.toHaveBeenCalled();
    expect(f.claim).not.toHaveBeenCalled();
    await f.scheduler.close();
  });

  it('keeps a suggestion that is on the screen', async () => {
    const f = fixture();
    f.focus();
    await advance();
    f.resolve();
    await advance();
    f.bind.mockResolvedValue(unchanged);
    f.screen({ ...empty, text: 'the output of a command of the owner' });
    await advance(1000);
    expect(frames(f.a)).toEqual([pending, visible]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    await f.scheduler.close();
  });

  it('delivers a pending suggestion while the asked reply is no longer on the screen', async () => {
    const f = fixture();
    f.focus();
    await advance();
    f.bind.mockResolvedValue(unchanged);
    f.screen({ ...empty, text: 'an earlier part of the same reply' });
    f.resolve();
    await advance();
    expect(frames(f.a)).toEqual([pending, visible]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    await f.scheduler.close();
  });

  it('inserts a suggestion while the asked reply is no longer on the screen', async () => {
    const f = fixture();
    f.focus();
    await advance();
    f.resolve();
    await advance();
    f.bind.mockResolvedValue(unchanged);
    f.screen({ ...empty, text: 'an earlier part of the same reply' });
    await advance();
    f.scheduler.action(f.a, insertAction);
    await advance();
    expect(frames(f.a)).toEqual([
      pending, visible,
      { type: 'suggestion_insert', id: visible.id, inputGeneration: 0 },
      finished,
    ]);
    expect(f.suggest).toHaveBeenCalledTimes(1);
    await f.scheduler.close();
  });
});

describe('the outcome of a request', () => {
  const outcomes = f => f.logger.info.mock.calls;
  const outcome = fields => ['suggestion.outcome', { sessionId: 'a', provider: 'codex', ...fields }];

  it.each([
    ['a suggestion', suggestion, { outcome: 'shown' }],
    ['no suggestion', { status: 'none', revisions }, { outcome: 'declined' }],
    ['a failure', { status: 'failed', reason: 'timeout' }, { outcome: 'failed', reason: 'timeout' }],
    ['an advisor that was switched off', { status: 'inactive' }, { outcome: 'inactive' }],
    ['an answer for other settings', { ...suggestion, revisions: { ...revisions, settingsRevision: 2 } }, { outcome: 'discarded', cause: 'changed' }],
  ])('is logged once for %s, without its text', async (_name, result, fields) => {
    const f = fixture();
    f.focus();
    await advance();
    expect(outcomes(f)).toEqual([]);
    f.resolve(result);
    await advance(3000);
    expect(outcomes(f)).toEqual([outcome(fields)]);
    expect(JSON.stringify(outcomes(f))).not.toContain(suggestion.text);
    await f.scheduler.close();
    expect(outcomes(f)).toEqual([outcome(fields)]);
  });

  it('is logged as failed for a request that threw', async () => {
    const f = fixture();
    f.suggest.mockRejectedValueOnce(new Error('private'));
    f.focus();
    await advance();
    await advance();
    expect(outcomes(f)).toEqual([outcome({ outcome: 'failed', reason: 'execution_failed' })]);
    expect(JSON.stringify(outcomes(f))).not.toContain('private');
    await f.scheduler.close();
  });

  it.each([
    ['the owner looked away', f => f.focus(f.a, false), 'left'],
    ['the owner typed', f => f.scheduler.input('a', 'x'), 'input'],
    ['the terminal ended', f => f.scheduler.ended('a'), 'left'],
    ['the backend stopped', f => f.scheduler.close(), 'shutdown'],
  ])('is logged as cancelled when %s before the answer', async (_name, stop, cause) => {
    const f = fixture();
    f.focus();
    await advance();
    // Closing waits for the request, which the advisor ends when it is told to stop.
    const stopping = stop(f);
    expect(outcomes(f)).toEqual([outcome({ outcome: 'cancelled', cause })]);
    f.resolve();
    await advance(1000);
    await stopping;
    expect(outcomes(f)).toEqual([outcome({ outcome: 'cancelled', cause })]);
    await f.scheduler.close();
  });

  it('is logged as discarded when the terminal changed before the answer could be shown', async () => {
    const f = fixture();
    f.focus();
    await advance();
    f.turns.a += 1;
    f.screen({ ...empty, text: 'another answer' });
    f.resolve();
    await advance(1000);
    expect(outcomes(f)[0]).toEqual(outcome({ outcome: 'discarded', cause: 'changed' }));
    // The turn that replaced it is asked about in its place.
    f.resolve();
    await advance(1000);
    expect(outcomes(f)).toEqual([outcome({ outcome: 'discarded', cause: 'changed' }), outcome({ outcome: 'shown' })]);
    await f.scheduler.close();
  });
});
