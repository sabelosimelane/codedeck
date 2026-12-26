import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTerminalWorkflow } from '../terminal-workflow.js';

const request = n => ({ requestId: 'request-' + n, command: 'do work', resetCommand: '/clear' });
function terminal() {
  const write = vi.fn();
  const workflow = createTerminalWorkflow({ write, notify: vi.fn(), resetTimeoutMs: 15000, handoffIdleMs: 24000 });
  return { workflow, write };
}
const finish = flow => flow.output('[[CDW:' + flow.signalIdentifier() + ':COMPLETE]]');
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('the current request alone owns terminal effects', () => {
  it.each(['CONTINUE', 'COMPLETE'])('a premature %s during an owner question cannot block verification after the answer', async signal => {
    const { workflow } = terminal();
    const confirmSignal = vi.fn(async () => ({ ok: true }));
    workflow.start(request(1), { confirmSignal });
    const id = workflow.signalIdentifier();
    workflow.output('[[CDW:' + id + ':NEEDS_INPUT]]');
    workflow.output('[[CDW:' + id + ':' + signal + ']]');
    await vi.advanceTimersByTimeAsync(0);
    expect(workflow.snapshot().status).toBe('needs_input');
    expect(confirmSignal).not.toHaveBeenCalled();
    workflow.input(workflow.answerText('Proceed'));
    finish(workflow);
    await vi.advanceTimersByTimeAsync(0);
    expect(confirmSignal).toHaveBeenCalledTimes(1);
    expect(workflow.snapshot().status).toBe('complete');
  });

  it.each(['resolve', 'reject'])('stale %s cannot unlock a newer pending verification', async settle => {
    const { workflow } = terminal();
    const old = Promise.withResolvers();
    const current = Promise.withResolvers();
    const confirm = vi.fn(() => current.promise);
    workflow.start(request(1), { confirmSignal: () => old.promise });
    finish(workflow);
    await vi.advanceTimersByTimeAsync(0);
    workflow.stop();
    workflow.start(request(2), { confirmSignal: confirm });
    finish(workflow);
    await vi.advanceTimersByTimeAsync(0);
    old[settle](settle === 'resolve' ? { ok: true } : new Error('old attempt'));
    await vi.advanceTimersByTimeAsync(0);
    finish(workflow);
    await vi.advanceTimersByTimeAsync(0);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(workflow.snapshot()).toMatchObject({ status: 'running', requestId: 'request-2' });
    current.resolve({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(workflow.snapshot().status).toBe('complete');
  });

  it.each(['confirmSignal', 'beforePass'])('Stop before the deferred %s check prevents it reaching either request', async hook => {
    const { workflow } = terminal();
    const obsolete = vi.fn(async () => ({ ok: true }));
    const replacement = vi.fn(async () => ({ ok: true }));
    workflow.start(request(1), { [hook]: obsolete });
    workflow.output('[[CDW:' + workflow.signalIdentifier() + ':' + (hook === 'beforePass' ? 'CONTINUE' : 'COMPLETE') + ']]');
    workflow.stop();
    workflow.start(request(2), { [hook]: replacement });
    await vi.advanceTimersByTimeAsync(0);
    expect(obsolete).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
    expect(workflow.snapshot()).toMatchObject({ status: 'running', requestId: 'request-2' });
  });
});

describe('recovery is atomic', () => {
  it.each([
    ['askedForInput', 1], ['workObserved', 'yes'], ['handoffDeadline', -1], ['promptSubmitted', false],
    ['acceptedSignal', { id: 'old', signal: 'COMPLETE' }], ['issuedIdentifiers', []],
    ['passIdentifiers', ['old']], ['identifier', 'old'],
  ])('rejects invalid %s before reserving the request or arming a timer', (field, bad) => {
    const first = terminal().workflow;
    first.start(request(1));
    const saved = first.exportState();
    first.stop();
    const { workflow, write } = terminal();
    const before = workflow.snapshot();
    expect(() => workflow.reattach({ ...saved, [field]: bad })).toThrow();
    expect(workflow.snapshot()).toEqual(before);
    expect(workflow.exportState()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    workflow.start(request(1));
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each([1, 2, 3])('survives %i restarts without resubmission or accepting a prior signal', restarts => {
    let flow = terminal().workflow;
    flow.start(request(1));
    const old = flow.signalIdentifier();
    flow.stop();
    flow.start(request(2));
    const live = flow.signalIdentifier();
    for (let n = 0; n < restarts; n++) {
      const saved = flow.exportState();
      flow.stop();
      const { workflow, write } = terminal();
      workflow.reattach(saved);
      workflow.start(request(2));
      expect(workflow.replayScreen('[[CDW:' + old + ':COMPLETE]]')).toBe(false);
      expect(workflow.signalIdentifier()).toBe(live);
      expect(write).not.toHaveBeenCalled();
      flow = workflow;
    }
    finish(flow);
    expect(flow.snapshot().status).toBe('complete');
  });
});

it('keeps every pre-submit signal in a single redraw out of the new pass', () => {
  const { workflow, write } = terminal();
  workflow.start(request(1));
  const history = '[[CDW:123abcde-3:CONTINUE]]\n[[CDW:456abcde-4:NEEDS_INPUT]]';
  workflow.output(history);
  vi.advanceTimersByTime(150);
  workflow.output(history);
  vi.advanceTimersByTime(150);
  expect(write).toHaveBeenCalledTimes(2);
  finish(workflow);
  expect(workflow.snapshot().status).toBe('complete');
});

it.each([null, 'text', [null], [1]])('refuses an invalid initial screen before sending the prompt %#', initialScreen => {
  const { workflow, write } = terminal();
  expect(() => workflow.start(request(1), { initialScreen })).toThrow(/initialScreen/);
  expect(write).not.toHaveBeenCalled();
});
