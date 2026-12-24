import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkScript, createStandInDriver } from '../test-support/script.js';

let dir;
beforeEach(() => { vi.useFakeTimers(); dir = mkdtempSync(path.join(os.tmpdir(), 'stand-in-')); });
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

const script = (turns, more = {}) => ({ log: path.join(dir, 'log.jsonl'), turns, ...more });
function drive(given) {
  const calls = [];
  const session = Object.fromEntries(['report', 'ask', 'event', 'counts'].map(name => [name, value => calls.push([name, value])]));
  return { calls, driver: createStandInDriver(checkScript(given), session, dir) };
}
const logged = () => readFileSync(path.join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

describe('the stand-in crew', () => {
  it('reports each turn after its work time, writing its files first, and logs what it was given', () => {
    const { calls, driver } = drive(script([
      { workMs: 1000, report: 'continue' },
      { workMs: 0, report: 'complete', write: [{ path: 'notes/a.md', content: '# done' }] },
    ]));
    driver.brief({ brief: 'do it', identifier: '1a2b3c4d-1', round: 'new' });
    vi.advanceTimersByTime(999);
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual([['report', 'continue']]);
    driver.correction({ text: 'the note', identifier: '1a2b3c4d-2' });
    vi.advanceTimersByTime(0);
    expect(calls.at(-1)).toEqual(['report', 'complete']);
    expect(readFileSync(path.join(dir, 'notes/a.md'), 'utf8')).toBe('# done');
    expect(logged()).toEqual([
      { type: 'brief', identifier: '1a2b3c4d-1', round: 'new', text: 'do it' },
      { type: 'reported', status: 'continue' },
      { type: 'correction', identifier: '1a2b3c4d-2', text: 'the note' },
      { type: 'reported', status: 'complete' },
    ]);
  });

  it('asks its questions, and holds a turn until the file it waits for is there', () => {
    const flag = path.join(dir, 'go');
    const questions = [{ question: 'Which?', recommended: 'first' }];
    const { calls, driver } = drive(script([{ workMs: 0, ask: questions }, { workMs: 0, until: flag, report: 'complete' }]));
    driver.brief({ brief: 'do it', identifier: '1a2b3c4d-1', round: 'new' });
    vi.advanceTimersByTime(0);
    expect(calls).toEqual([['ask', questions]]);
    driver.answer({ text: 'first', identifier: '1a2b3c4d-2' });
    vi.advanceTimersByTime(5000);
    expect(calls).toHaveLength(1);
    writeFileSync(flag, '');
    vi.advanceTimersByTime(100);
    expect(calls.at(-1)).toEqual(['report', 'complete']);
  });

  it('keeps the turn it is on when more arrives, and drops it on pause and stop', () => {
    for (const end of ['pause', 'stop']) {
      const { calls, driver } = drive(script([{ workMs: 1000, report: 'complete' }, { workMs: 0, report: 'continue' }]));
      driver.brief({ brief: 'do it', identifier: '1a2b3c4d-1', round: 'new' });
      driver.correction({ text: 'also this', identifier: '1a2b3c4d-2' });
      driver[end]();
      vi.advanceTimersByTime(5000);
      expect(calls, end).toEqual([]);
    }
  });

  it('fails when it is given more work than its script holds', () => {
    const { driver } = drive(script([{ workMs: 0, report: 'complete' }]));
    driver.brief({ brief: 'a', identifier: '1a2b3c4d-1', round: 'new' });
    vi.advanceTimersByTime(0);
    expect(() => driver.brief({ brief: 'b', identifier: '1a2b3c4d-2', round: 'new' })).toThrow(/no turn left/);
    expect(existsSync(path.join(dir, 'log.jsonl'))).toBe(true);
  });

  it.each([
    [null, /script/],
    [{ turns: [] }, /log/],
    [{ log: 'relative', turns: [{ workMs: 0, report: 'complete' }] }, /log/],
    [{ log: '/tmp/l', turns: [] }, /turns/],
    [{ log: '/tmp/l', turns: [{ report: 'complete' }] }, /workMs/],
    [{ log: '/tmp/l', turns: [{ workMs: -1, report: 'complete' }] }, /workMs/],
    [{ log: '/tmp/l', turns: [{ workMs: 0 }] }, /report or ask/],
    [{ log: '/tmp/l', turns: [{ workMs: 0, report: 'done' }] }, /report/],
    [{ log: '/tmp/l', turns: [{ workMs: 0, report: 'complete', ask: [] }] }, /report or ask/],
    [{ log: '/tmp/l', turns: [{ workMs: 0, ask: [] }] }, /ask/],
    [{ log: '/tmp/l', turns: [{ workMs: 0, report: 'complete', until: 'x' }] }, /until/],
    [{ log: '/tmp/l', turns: [{ workMs: 0, report: 'complete', write: [{ path: '../x', content: '' }] }] }, /write/],
    [{ log: '/tmp/l', turns: [{ workMs: 0, report: 'complete', write: [{ path: 'x' }] }] }, /write/],
    [{ log: '/tmp/l', turns: [{ workMs: 0, report: 'complete', extra: 1 }] }, /extra/],
    [{ log: '/tmp/l', turns: [{ workMs: 0, report: 'complete' }], more: 1 }, /more/],
  ])('refuses the script %j', (given, message) => {
    expect(() => checkScript(given)).toThrow(message);
  });
});
