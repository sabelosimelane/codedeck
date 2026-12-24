import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReporter } from '../src/terminal/reports.js';

const WORKING = '\x1b]7501;state=working:app=crew\x1b\\';
const IDLE = '\x1b]7501;state=idle:app=crew\x1b\\';
let written;
let reporter;
beforeEach(() => {
  vi.useFakeTimers();
  written = [];
  reporter = createReporter({ write: text => written.push(text) });
});
afterEach(() => vi.useRealTimers());

describe('the status reports', () => {
  it('says idle once when ready', () => {
    reporter.set('ready');
    reporter.set('ready');
    vi.advanceTimersByTime(60_000);
    expect(written).toEqual([IDLE]);
  });

  it('says working at once and every 15 seconds, then idle on leaving', () => {
    reporter.set('working');
    vi.advanceTimersByTime(14_999);
    expect(written).toEqual([WORKING]);
    vi.advanceTimersByTime(15_001);
    expect(written).toEqual([WORKING, WORKING, WORKING]);
    reporter.set('working');
    reporter.set('ready');
    vi.advanceTimersByTime(60_000);
    expect(written).toEqual([WORKING, WORKING, WORKING, IDLE]);
  });

  it('says idle once when asking, never blocked', () => {
    reporter.set('working');
    reporter.set('asking');
    reporter.set('ready');
    vi.advanceTimersByTime(60_000);
    expect(written).toEqual([WORKING, IDLE]);
  });

  it('sends idle when it is closed while working, and stops repeating', () => {
    reporter.set('working');
    reporter.close();
    vi.advanceTimersByTime(60_000);
    expect(written).toEqual([WORKING, IDLE]);
  });

  it('refuses a mode it does not know and a writer that is not a function', () => {
    expect(() => reporter.set('blocked')).toThrow(/mode/);
    expect(() => createReporter({})).toThrow(/write/);
  });
});
