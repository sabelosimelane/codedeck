// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../task-view.css'), 'utf8');

function ruleBody(selector) {
  const start = css.indexOf(`${selector} {`);
  if (start === -1) return '';
  return css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
}

describe('task view layout', () => {
  it('caps and scrolls expanded phases', () => {
    const rule = ruleBody('.task-phase-list');
    expect(rule).toMatch(/max-height:/);
    expect(rule).toMatch(/overflow-y:\s*auto;/);
  });
  // The panel sits in the header above the terminals. A long list of blockers and deferrable
  // checks once grew it until the terminals below were one row high, and an agent CLI cannot
  // be read in one row, so the run's next step failed as "agent did not become ready".
  it('caps the open requirements panel and scrolls it, so it cannot squeeze the terminals', () => {
    const rule = ruleBody('.task-quality-panel');
    expect(rule).toMatch(/max-height:\s*40vh;/);
    expect(rule).toMatch(/overflow-y:\s*auto;/);
  });
});
