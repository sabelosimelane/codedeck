import { describe, expect, it } from 'vitest';
import { createProgramStatusRecords } from '../program-status/records.js';

const report = (fields = {}) => ({ state: 'working', id: null, kind: null, progress: null, app: 'opencode', title: null, msg: null, ...fields });

describe('program status records', () => {
  it('keeps the latest root report of a pane, replacing the one before it whole', () => {
    const records = createProgramStatusRecords();
    records.apply('%3', report({ state: 'blocked', kind: 'permission', msg: 'Allow?' }), 1000);
    records.apply('%3', report({ state: 'working' }), 2000);
    expect(records.root('%3')).toEqual({ state: 'working', kind: null, progress: null, app: 'opencode', title: null, msg: null, at: 2000 });
    expect(records.root('%4')).toBeNull();
  });

  it('leaves the root alone for a child report and a child clear', () => {
    const records = createProgramStatusRecords();
    records.apply('%3', report({ state: 'idle' }), 1000);
    expect(records.apply('%3', report({ state: 'working', id: 'build' }), 2000)).toBe('ignored_child');
    expect(records.apply('%3', report({ state: 'clear', id: 'build' }), 2000)).toBe('ignored_child');
    expect(records.root('%3')).toMatchObject({ state: 'idle' });
  });

  it('removes the root on a clear without an id', () => {
    const records = createProgramStatusRecords();
    records.apply('%3', report(), 1000);
    expect(records.apply('%3', report({ state: 'clear' }), 2000)).toBe('cleared');
    expect(records.root('%3')).toBeNull();
  });

  it('ends working and blocked records when the program is gone, and keeps done, error and idle', () => {
    const records = createProgramStatusRecords();
    records.apply('%1', report({ state: 'working' }), 1);
    records.apply('%2', report({ state: 'blocked', kind: 'question' }), 1);
    records.apply('%3', report({ state: 'done' }), 1);
    records.apply('%4', report({ state: 'error' }), 1);
    records.apply('%5', report({ state: 'idle' }), 1);
    for (const pane of ['%1', '%2', '%3', '%4', '%5']) records.endLive(pane);
    expect(['%1', '%2', '%3', '%4', '%5'].map(pane => records.root(pane)?.state ?? null)).toEqual([null, null, 'done', 'error', 'idle']);
  });

  it('forgets a pane', () => {
    const records = createProgramStatusRecords();
    records.apply('%3', report(), 1);
    records.forget('%3');
    expect(records.root('%3')).toBeNull();
  });

  it.each([
    ['a pane id that is not a tmux pane id', () => createProgramStatusRecords().apply('3', report(), 1), /pane id/],
    ['a report without a known state', () => createProgramStatusRecords().apply('%3', report({ state: 'sleeping' }), 1), /state/],
    ['a report whose id is not text or null', () => createProgramStatusRecords().apply('%3', report({ id: 3 }), 1), /id/],
    ['a report whose kind is unknown', () => createProgramStatusRecords().apply('%3', report({ state: 'blocked', kind: 'coffee' }), 1), /kind/],
    ['a report whose progress is out of range', () => createProgramStatusRecords().apply('%3', report({ progress: 101 }), 1), /progress/],
    ['a report whose app is not text or null', () => createProgramStatusRecords().apply('%3', report({ app: 7 }), 1), /app/],
    ['a report whose title is not text or null', () => createProgramStatusRecords().apply('%3', report({ title: 7 }), 1), /title/],
    ['a report whose msg is not text or null', () => createProgramStatusRecords().apply('%3', report({ msg: 7 }), 1), /msg/],
    ['a time that is not a nonnegative integer', () => createProgramStatusRecords().apply('%3', report(), -1), /time/],
    ['a read with an invalid pane id', () => createProgramStatusRecords().root('pane'), /pane id/],
  ])('refuses %s', (_, act, message) => {
    expect(act).toThrow(message);
  });
});
