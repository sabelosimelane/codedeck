/** What a member and the reporter are told while a rule is in recovery, and the words of the crew's own questions. */
import { describe, expect, it } from 'vitest';
import { firstPrompt, nextPrompt, reporterAgainPrompt, reporterPrompt } from '../src/prompts.js';
import { asksFor, grants, isBareAcceptance, LIMIT_REACHED, placesQuestion, RECOVERY } from '../src/service-questions.js';

const chain = (stage, over = {}) => ({
  id: 'R1', key: 'session.fresh', risk: 'A stale session may publish', stage,
  cases: [{ name: 'expired while reading', outcome: 'fail' }, { name: 'unchanged session', outcome: 'pass' }],
  priorFailed: [{ stage: 'repair', approach: 'check before the read' }],
  attempts: [{ n: 1, stage: 'repair', assignee: 'm2', result: 'failed', evidence: 'verify:run-1:2:1' }],
  diagnoses: [{ missed: 'the write wait', approach: 'check inside the lock', why: 'it covers the wait', regressions: [{ case: 'expired while reading', test: 'src/session.test.js' }] }],
  hold: null, ...over,
});
const piece = (recovery, over = {}) => ({ id: 'P2', title: 'Refuse stale sessions', kind: 'work', status: 'claimed', paths: ['src/session.js'], goal: 'Refuse them', covers: ['T1'], recovery, ...over });
const next = (held, adaptive = { intent: 'deliver' }) => nextPrompt({
  adaptive, held, claimable: [], messages: [], needsUpdate: false, pieces: '- P2 claimed', workflow: true,
  selfStaffed: adaptive ? { members: [{ name: 'builder', provider: 'claude', model: 'opus' }], active: 1, total: 1 } : null,
});
const first = held => firstPrompt({
  adaptive: { intent: 'deliver' }, workflow: true, memberId: 'm3', worktree: '/w/m3', runWorktree: '/w/run', crewPath: '/w/crew', briefFile: '/w/brief.md', envNames: [],
  phase: { source: null, heading: null, later: [] }, units: [{ id: 'T1', text: 'Refuse stale sessions' }], claimable: [], brief: 'Build it.', held,
  selfStaffed: { members: [{ name: 'builder', provider: 'claude', model: 'opus' }], active: 1, total: 1 },
});

describe('adaptive-recovery prompts', () => {
  it('tells the original owner to repair against every example, a neighbour and a control', () => {
    const told = next(piece(chain('repair', { diagnoses: [], priorFailed: [], attempts: [] })));
    expect(told).toContain('R1 session.fresh');
    expect(told).toContain('A stale session may publish');
    expect(told).toContain('expired while reading (fails now)');
    expect(told).toContain('unchanged session (passes now)');
    expect(told).toContain('a neighbouring path or input');
    expect(told).toContain('a valid control');
    expect(told).toContain('crew unable');
    expect(told).not.toContain('crew diagnose');
  });

  it('asks for a diagnosis before editing at redesign, with a regression for every case', () => {
    const told = next(piece(chain('redesign')));
    expect(told).toContain('crew diagnose --file');
    expect(told).toContain('Before you edit');
    expect(told).toContain('what the earlier approach missed');
    expect(told).toContain('why the new one works');
    expect(told).toContain('a regression for every recorded case');
    expect(told).toContain('check before the read');
    expect(told).toContain('check inside the lock');
    expect(told).toContain('the write wait');
  });

  it('gives a fresh specialist the whole record and one attempt', () => {
    for (const told of [next(piece(chain('specialist'))), first(piece(chain('specialist')))]) {
      expect(told).toContain('new to this');
      expect(told).toContain('one attempt');
      expect(told).toContain('may not judge your own work');
      expect(told).toContain('Refuse stale sessions');
      expect(told).toContain('only inside its paths');
      expect(told).toContain('expired while reading (fails now)');
      expect(told).toContain('check before the read');
      expect(told).toContain('verify:run-1:2:1');
      expect(told).toContain('crew diagnose --file');
    }
  });

  it('gives the owner attempt the owner’s direction', () => {
    const told = next(piece(chain('owner'), { direction: 'Refuse expired sessions outright.' }));
    expect(told).toContain('The owner’s direction: Refuse expired sessions outright.');
    expect(told).toContain('crew diagnose --file');
  });

  it('leaves a non-adaptive prompt byte for byte the same', () => {
    expect(next(piece(chain('redesign')), null)).toBe(next(piece(undefined), null));
    expect(next(piece(null))).toBe(next(piece(undefined)));
  });

  it('tells builders to widen piece paths with crew piece amend instead of asking an expansion question', () => {
    const firstWithDecisions = firstPrompt({
      adaptive: { intent: 'deliver' }, ownerDecisions: true, workflow: true, memberId: 'm3', worktree: '/w/m3', runWorktree: '/w/run', crewPath: '/w/crew', briefFile: '/w/brief.md', envNames: [],
      phase: { source: null, heading: null, later: [] }, units: [{ id: 'T1', text: 'Refuse stale sessions' }], claimable: [], brief: 'Build it.', held: piece(chain('specialist')),
      selfStaffed: { members: [{ name: 'builder', provider: 'claude', model: 'opus' }], active: 1, total: 1 },
    });
    const nextWithDecisions = nextPrompt({
      adaptive: { intent: 'deliver' }, ownerDecisions: true, held: piece(chain('specialist')), claimable: [], messages: [], needsUpdate: false, pieces: '- P2 claimed', workflow: true,
      selfStaffed: { members: [{ name: 'builder', provider: 'claude', model: 'opus' }], active: 1, total: 1 },
    });
    for (const told of [firstWithDecisions, nextWithDecisions]) {
      expect(told).toContain('Use expansion only for work beyond the pinned units or brief');
      expect(told).toContain('crew piece amend <id> --paths <a,b>');
    }
  });

  it('gives the reporter the diagnoses for its REDESIGN lines, and nothing otherwise', () => {
    const given = {
      workflow: true, adaptive: { intent: 'deliver' }, runId: '11111111-1111-4111-8111-111111111111', internalRepairs: 0, brief: 'Build it.', crewPath: '/w/crew',
      runWorktree: '/w/run', planFile: null, scope: null, units: [{ id: 'T1', text: 'x' }], summaries: [], checks: [], notes: [], messages: [],
    };
    const diagnoses = [{ rule: 'R1', ...chain('redesign').diagnoses[0] }];
    for (const told of [reporterPrompt({ ...given, diagnoses }), reporterAgainPrompt({ ...given, diagnoses, missing: false })]) {
      expect(told).toContain('REDESIGN');
      expect(told).toContain('R1: missed the write wait; now check inside the lock, because it covers the wait');
      expect(told).toContain('expired while reading: src/session.test.js');
    }
    expect(reporterPrompt({ ...given, diagnoses: [] })).toBe(reporterPrompt(given));
  });
});

describe('the crew’s own recovery questions', () => {
  it.each([
    'yes', ' Yes. ', 'ok', '1. yes', '2. As you recommend: yes', 'Proceed with your recommendations.', 'as you recommend', '1. As you recommend: Leave it blocked.',
  ])('takes "%s" as a bare acceptance', answer => {
    expect(isBareAcceptance(answer, 'Leave it blocked.')).toBe(true);
  });

  it.each([
    'Yes, and refuse expired sessions outright.', 'Refuse expired sessions.', 'Proceed with your recommendations. But use the offline fixture.', 'No.',
    // What CodeDeck answers by itself when agents decide (AUTONOMOUS_REPAIR_HOLD_ANSWER): nothing here may import it.
    'Try once more with a different approach: re-read the failing cases, callers and earlier attempts from scratch, change the root-cause fix instead of repeating a failed approach, or revert to the earlier behaviour if the change cannot satisfy the rule.',
  ])('takes "%s" as an answer', answer => {
    expect(isBareAcceptance(answer, 'Leave it blocked.')).toBe(false);
  });

  it('asks for one more place in words that a yes grants', () => {
    const question = { asked_by: 'service', question: placesQuestion(3) };
    expect(asksFor(question, LIMIT_REACHED)).toBe(true);
    expect(question.question).toContain('3 members ');
    expect(grants('yes')).toBe(true);
    expect(() => placesQuestion(0)).toThrow(/total/);
    expect(RECOVERY).toBe('Repair blocked');
  });
});
