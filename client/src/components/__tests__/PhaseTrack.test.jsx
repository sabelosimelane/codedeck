// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import PhaseTrack from '../PhaseTrack';

afterEach(cleanup);
const phases = [{ number: 1, position: 1, title: 'One', tasksDone: 2, tasksTotal: 2, rounds: null }, { number: 2, position: 2, title: 'Two', tasksDone: 1, tasksTotal: 4, rounds: null }];
const progress = { file: 'plan.md', status: 'in_progress', phaseCount: 2, phase: phases[1], phases };

describe('PhaseTrack', () => {
  it('draws one segment per phase with its fill, and says the totals', () => {
    render(<PhaseTrack progress={progress} tone="active" />);
    const bar = screen.getByRole('img', { name: '3 of 6 tasks done, phase 2 of 2' });
    expect(bar.getAttribute('data-tone')).toBe('active');
    expect([...bar.children].map(s => [s.dataset.state, s.dataset.current ?? null, s.firstChild.style.width])).toEqual([
      ['done', null, '100%'], ['active', 'true', '25%'],
    ]);
  });

  it('draws nothing without phases', () => {
    const view = render(<PhaseTrack progress={null} tone="active" />);
    expect(view.container.innerHTML).toBe('');
  });

  it('pulses only while the run works, and not for people who ask for less motion', () => {
    const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../phase-track.css'), 'utf8');
    expect(css).toMatch(/\.phase-track\[data-tone="active"\] \.phase-track-segment\[data-current\][^{]*\{[^}]*animation:/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[^@]*animation: none/);
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
