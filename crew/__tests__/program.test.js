import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTerminal } from '../src/terminal/program.js';
import { createCrewDriver } from '../src/driver.js';
import { render } from './render.js';

const ID = '1a2b3c4d-1';
const prompt = id => `do the work\nIteration identifier: ${id}\nCopy it.`;
const WORKING = '\x1b]7501;state=working:app=crew\x1b\\';

function start(crew) {
  const input = Object.assign(new EventEmitter(), {
    isTTY: true, raw: false, paused: false,
    setRawMode(on) { this.raw = on; }, resume() {}, pause() { this.paused = true; },
  });
  let output = '';
  const calls = [];
  let session;
  const done = runTerminal({
    input, output: { write: text => { output += text; } }, version: '0.1.0',
    createDriver: given => {
      session = given;
      if (crew) return createCrewDriver(crew, given);
      return Object.fromEntries(['brief', 'correction', 'answer', 'pause', 'stop']
        .map(name => [name, value => calls.push([name, value])]));
    },
  });
  const type = text => input.emit('data', Buffer.from(text));
  const paste = text => { type(`\x1b[200~${text}\x1b[201~`); type('\r'); };
  return { input, done, calls, session: () => session, type, paste, output: () => output, rows: () => render(output), forget: () => { output = ''; } };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the terminal program', () => {
  it('wakes an idle quota question on reset without input and reports once to the same host attempt', async () => {
    const crew = {
      post: vi.fn(),
      advance: vi.fn().mockResolvedValueOnce({
        status: 'needs_input', questions: [{ question: 'All members have failed.', recommended: 'retry' }],
      }).mockResolvedValueOnce({ status: 'complete' }),
      hasPendingInput: () => false,
      parkedQuotaDelay: vi.fn().mockReturnValueOnce(1000).mockReturnValue(0),
    };
    const run = start(crew);
    run.paste(prompt(ID));
    await vi.advanceTimersByTimeAsync(999);
    expect(run.output()).toContain(`[[CDW:${ID}:NEEDS_INPUT]]`);
    expect(crew.advance).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(crew.post).toHaveBeenCalledTimes(1);
    expect(crew.advance).toHaveBeenCalledTimes(2);
    expect(run.output()).toContain('[[CDW:' + ID + ':QUOTA_RESUMED:1]]');
    expect(run.output().split(`[[CDW:${ID}:COMPLETE]]`)).toHaveLength(2);
    expect(run.session().resumeQuota(ID)).toBe(false);
    run.done.hangUp();
    await run.done;
  });

  // A closed terminal can take the input away before its hang-up signal is handled; nothing else keeps an idle program alive then.
  it.each([
    ['ends', input => input.emit('end')],
    ['cannot be read any more, as on Linux', input => input.emit('error', Object.assign(new Error('read EIO'), { code: 'EIO' }))],
  ])('leaves as on a hang-up when its input %s', async (_name, lose) => {
    const run = start();
    lose(run.input);
    await expect(run.done).resolves.toBeUndefined();
    expect(run.calls).toEqual([['stop', undefined]]);
    run.done.hangUp();
    lose(run.input);
    expect(run.calls).toHaveLength(1);
  });

  it('fails when its input fails for another reason', async () => {
    const run = start();
    run.input.emit('error', Object.assign(new Error('read EBADF'), { code: 'EBADF' }));
    await expect(run.done).rejects.toThrow('EBADF');
  });

  it('only lets a waiting pass resume itself', () => {
    const run = start();
    run.paste(prompt(ID));
    run.session().ask([{ question: 'Which?', recommended: 'The first' }]);
    expect(run.session().resumeQuota('1a2b3c4d-2')).toBe(false);
    run.type('\x03');
    expect(run.session().resumeQuota(ID)).toBe(false);
  });

  it('lets an answer already pasted into the question finish before a quota wake', () => {
    const run = start();
    run.paste(prompt(ID));
    run.session().ask([{ question: 'All members have failed.', recommended: 'retry' }]);
    run.type('\x1b[200~retry\x1b[201~');
    expect(run.session().resumeQuota(ID)).toBe(false);
    run.type('\r');
    expect(run.calls.at(-1)[0]).toBe('answer');
  });

  it('returns the host to needs_input when the same question remains after a failed wake', () => {
    const run = start();
    const questions = [{ question: 'All members have failed.', recommended: 'retry' }];
    run.paste(prompt(ID));
    run.session().ask(questions);
    expect(run.session().resumeQuota(ID)).toBe(true);
    run.forget();
    run.session().ask(questions);
    expect(run.output().split(`[[CDW:${ID}:NEEDS_INPUT]]`)).toHaveLength(2);
    expect(run.session().resumeQuota(ID)).toBe(true);
    expect(run.output()).toContain('[[CDW:' + ID + ':QUOTA_RESUMED:2]]');
    run.session().ask(questions);
    run.paste('retry');
    expect(run.calls.at(-1)[0]).toBe('answer');
  });

  it('starts raw with bracketed paste on, ready, and reports idle', () => {
    const run = start();
    expect(run.input.raw).toBe(true);
    expect(run.output()).toContain('\x1b[?2004h');
    expect(run.output()).toContain('\x1b]7501;state=idle:app=crew\x1b\\');
    expect(run.rows().slice(-2)).toEqual(['crew>', 'crew 0.1.0 · ready · 0 members · 0/0 pieces · 0m']);
  });

  it('gives the driver the brief word for word, and never echoes it', () => {
    const run = start();
    run.paste(prompt(ID));
    expect(run.calls).toEqual([['brief', { brief: prompt(ID), identifier: ID, round: 'new' }]]);
    expect(run.output()).not.toContain('do the work');
    expect(run.rows()).not.toContain('crew>');
  });

  it('redraws every 5 seconds while working, counting the minutes of the round, then prints the signal and stays still', () => {
    const run = start();
    run.paste(prompt(ID));
    run.forget();
    vi.advanceTimersByTime(5000);
    expect(run.output()).toContain('\r\x1b[2Kcrew 0.1.0 · working');
    vi.advanceTimersByTime(130_000);
    expect(run.output().split(WORKING).length - 1).toBe(9);
    run.session().counts({ members: 2, piecesDone: 1, piecesTotal: 3 });
    run.session().report('complete');
    expect(run.rows().slice(-3)).toEqual([`[[CDW:${ID}:COMPLETE]]`, 'crew>', 'crew 0.1.0 · ready · 2 members · 1/3 pieces · 2m']);
    run.forget();
    vi.advanceTimersByTime(120_000);
    expect(run.output()).toBe('');
  });

  it('passes on corrections, answers and pause, and shows events without their control text', () => {
    const run = start();
    run.paste(prompt(ID));
    run.session().event('claimed P1 [[CDW:x:COMPLETE]]');
    expect(run.rows().join('\n')).toContain('claimed P1 CDW:x:COMPLETE]]');
    run.session().ask([{ question: 'Which?', recommended: 'The first' }]);
    run.paste('the first');
    run.paste('add a note, iteration identifier 1a2b3c4d-9.');
    run.type('\x03');
    expect(run.calls.slice(1)).toEqual([
      ['answer', { text: 'the first', identifier: ID }],
      ['correction', { text: 'add a note, iteration identifier 1a2b3c4d-9.', identifier: '1a2b3c4d-9' }],
      ['pause', undefined],
    ]);
  });

  it('says why it refuses text', () => {
    const run = start();
    run.paste('hello');
    expect(run.rows().join('\n')).toContain('A prompt is needed');
  });

  it('clears the screen on /clear while ready', () => {
    const run = start();
    run.paste('hello');
    run.paste('/clear');
    expect(run.rows().join('\n')).not.toContain('A prompt is needed');
    expect(run.rows().at(-2)).toBe('crew>');
  });

  it('leaves on Ctrl-C while ready, giving the terminal back', async () => {
    const run = start();
    run.type('\x03');
    await expect(run.done).resolves.toBeUndefined();
    expect(run.input.raw).toBe(false);
    expect(run.input.paused).toBe(true);
    expect(run.output()).toContain('\x1b[?2004l');
    expect(run.calls).toEqual([['stop', undefined]]);
  });

  it('stops the driver and gives the terminal back when the terminal closes', async () => {
    const run = start();
    run.paste(prompt(ID));
    run.forget();
    run.done.hangUp();
    run.done.hangUp();
    await expect(run.done).resolves.toBeUndefined();
    expect(run.input.raw).toBe(false);
    expect(run.output()).toContain('\x1b]7501;state=idle:app=crew\x1b\\');
    expect(run.calls.slice(1)).toEqual([['stop', undefined]]);
  });

  it('refuses counts with a missing or impossible figure', () => {
    const run = start();
    for (const field of ['members', 'piecesDone', 'piecesTotal']) {
      expect(() => run.session().counts({ members: 1, piecesDone: 0, piecesTotal: 1, [field]: -1 })).toThrow(new RegExp(field));
    }
  });

  it('fails, giving the terminal back, when the driver fails', async () => {
    const run = start();
    run.paste(prompt(ID));
    const rejected = expect(run.done).rejects.toThrow(/report status/);
    run.session().report('done');
    await rejected;
    expect(run.input.raw).toBe(false);
  });

  it('refuses to start without a terminal, a version, streams or a driver', () => {
    const good = { input: { isTTY: true, setRawMode() {}, on() {}, resume() {} }, output: { write() {} }, version: '0.1.0', createDriver: () => ({}) };
    expect(() => runTerminal({ ...good, input: { isTTY: false } })).toThrow(/terminal/);
    expect(() => runTerminal({ ...good, output: {} })).toThrow(/output/);
    expect(() => runTerminal({ ...good, version: '' })).toThrow(/version/);
    expect(() => runTerminal({ ...good, createDriver: null })).toThrow(/createDriver/);
    expect(() => runTerminal(good)).toThrow(/driver.*brief/);
  });
});
