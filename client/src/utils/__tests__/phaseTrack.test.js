// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { describePhaseTrack } from '../phaseTrack';

const phase = (position, tasksDone, tasksTotal) => ({ number: position, position, title: `Part ${position}`, tasksDone, tasksTotal, rounds: null });
const running = (phases, position) => ({ file: 'plan.md', status: 'in_progress', phaseCount: phases.length, phase: phases[position - 1], phases });

describe('describePhaseTrack', () => {
  it.each([null, undefined])('has no track without progress (%s)', progress => {
    expect(describePhaseTrack(progress)).toBeNull();
  });

  it.each(['no_phases', 'missing', 'unreadable'])('has no track when the plan is %s', status => {
    expect(describePhaseTrack({ file: 'plan.md', status, phaseCount: null, phase: null })).toBeNull();
  });

  it('fills each phase by its ticked tasks and marks the one being built', () => {
    const track = describePhaseTrack(running([phase(1, 4, 4), phase(2, 1, 4), phase(3, 1, 2), phase(4, 0, 3)], 2));
    expect(track.segments.map(s => [s.state, s.fraction, s.current])).toEqual([
      ['done', 1, false], ['active', 0.25, true], ['active', 0.5, false], ['pending', 0, false],
    ]);
  });

  it('keeps the phase being built apart from a later one when neither has a tick', () => {
    const track = describePhaseTrack(running([phase(1, 2, 2), phase(2, 0, 7)], 2));
    expect(track.segments[1]).toEqual({ position: 2, state: 'active', fraction: 0, current: true });
  });

  it('counts ticked tasks over the whole plan', () => {
    const track = describePhaseTrack(running([phase(1, 4, 4), phase(2, 1, 4)], 2));
    expect(track.words).toBe('5 of 8 tasks done, phase 2 of 2');
  });

  it('fills every phase when all are ticked', () => {
    const phases = [phase(1, 2, 2), phase(2, 1, 1)];
    const track = describePhaseTrack({ file: 'plan.md', status: 'all_done', phaseCount: 2, phase: null, phases });
    expect(track.segments.map(s => [s.state, s.fraction, s.current])).toEqual([['done', 1, false], ['done', 1, false]]);
    expect(track.words).toBe('3 of 3 tasks done, all 2 phases');
  });

  it('gives a phase with no tasks an empty segment, never NaN', () => {
    const track = describePhaseTrack(running([phase(1, 0, 2), phase(2, 0, 0)], 1));
    expect(track.segments[1]).toMatchObject({ state: 'pending', fraction: 0 });
  });

  it('draws the phases from the position when the backend sends no list', () => {
    const track = describePhaseTrack({ file: 'plan.md', status: 'in_progress', phaseCount: 3, phase: { number: 2, position: 2, title: '', tasksDone: 1, tasksTotal: 4 } });
    expect(track.segments.map(s => [s.state, s.fraction, s.current])).toEqual([['done', 1, false], ['active', 0.25, true], ['pending', 0, false]]);
    expect(track.words).toBe('phase 2 of 3');
  });
});
