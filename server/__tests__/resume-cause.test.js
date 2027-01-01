import { describe, expect, it } from 'vitest';
import { formatResumeCause, parseResumeCause, RESUME_CAUSE_KINDS } from '../../shared/resume-cause.mjs';

const cause = (overrides = {}) => ({
  kind: 'error', status: 'error', stopReason: null, step: 'Develop', detail: 'The prompt is too long.', ...overrides,
});

describe('resume cause record', () => {
  it('knows the five kinds of event a run is resumed from', () => {
    expect(RESUME_CAUSE_KINDS).toEqual(['error', 'limit_reached', 'needs_input', 'interrupted', 'stop']);
  });

  it('reads back what was written, for every kind', () => {
    for (const value of [
      cause(),
      cause({ kind: 'limit_reached', status: 'stopped', stopReason: 'user', detail: null }),
      cause({ kind: 'needs_input', status: 'stopped', stopReason: 'user', detail: null }),
      cause({ kind: 'interrupted', status: 'interrupted', detail: 'Controller could not reattach' }),
      cause({ kind: 'stop', status: 'stopped', stopReason: 'terminal', detail: 'terminal' }),
      cause({ kind: 'stop', status: 'stopped', stopReason: 'active_time_budget', detail: 'Verification and rework budget reached' }),
      cause({ kind: 'stop', status: 'stopped', stopReason: 'no_progress', detail: 'Two passes\nticked nothing' }),
    ]) expect(parseResumeCause(formatResumeCause(value))).toEqual(value);
  });

  it('shortens only the detail to stay within the 2000 characters of an audit row', () => {
    for (const detail of ['x'.repeat(2000), '"\n'.repeat(1000), '\u0001'.repeat(2000), '😀'.repeat(1000)]) {
      const text = formatResumeCause(cause({ detail }));
      expect(text.length).toBeLessThanOrEqual(2000);
      expect(text.length).toBeGreaterThan(1980);
      const read = parseResumeCause(text);
      expect(read).toEqual(cause({ detail: read.detail }));
      expect(read.detail.endsWith('…')).toBe(true);
      expect(detail.startsWith(read.detail.slice(0, -1))).toBe(true);
      // No half of a surrogate pair is left at the cut.
      expect(read.detail.isWellFormed()).toBe(true);
    }
  });

  it('refuses a step name that leaves no room for the record', () => {
    expect(() => formatResumeCause(cause({ step: 'x'.repeat(2000) }))).toThrow(/step/);
  });

  it('has nothing to say about a row written before causes were recorded', () => {
    expect(parseResumeCause(null)).toBeNull();
    // The one text such a build could write on a resume row instead of null.
    expect(parseResumeCause('Restored independent verification to the dedicated reviewer')).toBeNull();
  });

  const bad = [
    ['kind', 'approve'], ['kind', null], ['status', 'running'], ['status', undefined],
    ['step', ''], ['step', ' '], ['step', null], ['detail', 7], ['detail', undefined],
    ['stopReason', 'user'], ['stopReason', undefined],
  ];
  it.each(bad)('refuses %s %j, when writing and when reading', (field, value) => {
    expect(() => formatResumeCause(cause({ [field]: value }))).toThrow(new RegExp(`resume cause: ${field}`));
    expect(() => parseResumeCause(JSON.stringify(cause({ [field]: value })))).toThrow(new RegExp(`resume cause: ${field}`));
  });

  it('needs a stop reason for a stopped run', () => {
    for (const stopReason of [null, 'bored']) {
      expect(() => formatResumeCause(cause({ kind: 'stop', status: 'stopped', stopReason }))).toThrow(/resume cause: stopReason/);
    }
  });

  it('refuses text that is not such a record', () => {
    for (const text of ['Resumed by the owner', '[]', 'null', '7', '', undefined, {}]) {
      expect(() => parseResumeCause(text)).toThrow(/resume cause/);
    }
    expect(() => parseResumeCause(JSON.stringify({ ...cause(), extra: 1 }))).toThrow(/extra/);
    expect(() => formatResumeCause(null)).toThrow(/resume cause/);
  });
});
