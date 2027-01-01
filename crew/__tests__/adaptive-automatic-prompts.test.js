import { describe, expect, it } from 'vitest';
import { validateEstimate } from '../src/admission.js';
import { firstPrompt, nextPrompt } from '../src/prompts.js';

const profile = { members: [{ name: 'web', provider: 'claude', model: 'opus' }], active: 2, total: 3 };
const automatic = { intent: 'deliver', autoEval: true, barrier: true };
const split = { id: 'P0', kind: 'split', title: 'Split' };
const work = { id: 'P1', kind: 'work', title: 'Form', paths: ['src/form/'], goal: 'Render form' };
function prompts(extra = {}) {
  const context = { adaptive: automatic, selfStaffed: profile, held: split, claimable: [], messages: [], ...extra };
  return [
    firstPrompt({ ...context, memberId: 'm1', worktree: '/a', runWorktree: '/b', crewPath: '/c',
      briefFile: '/d', envNames: [], phase: { source: null, heading: null, later: [] },
      units: [{ id: 'T1', text: 'Form' }, { id: 'T2', text: 'Tests' }], brief: 'Build both.' }),
    nextPrompt({ ...context, needsUpdate: false, pieces: '- P1' }),
  ];
}

describe('automatic staffing in Adaptive Develop', () => {
  it('challenges broad locks before the split and on resuming a claimed piece', () => {
    for (const held of [split, work]) {
      for (const text of prompts({ held })) {
        expect(text).toMatch(/specific files.*shared folders/i);
        expect(text).toMatch(/contract.*fixtures.*merge_after/i);
        expect(text).toMatch(/multi-unit phase.*serialReason/i);
        expect(text).toMatch(/crew piece amend.*crew piece add.*crew estimate/i);
      }
    }
    for (const adaptive of [{ intent: 'deliver' }, { ...automatic, intent: 'diagnose' }]) {
      for (const text of prompts({ adaptive })) expect(text).not.toContain('serialReason');
    }
  });

  it.each([split, work])('checks earlier timings before estimating or abstaining on $kind', held => {
    for (const text of prompts({ held })) {
      expect(text).toMatch(/before.*abstain.*crew status.*staffing\.priorMerged/i);
      expect(text).toMatch(/earlier rounds.*same workflow.*comparable/i);
      expect(text).toMatch(/staffing\.priorMerged.*cite.*activeMs/i);
      expect(text).toMatch(/prior.*IDs.*out of.*estimate\.work/i);
      expect(text).toMatch(/abstain.*never guess/i);
    }
  });

  it('keeps earlier timings out of voluntary and single-slot instructions', () => {
    for (const extra of [{ adaptive: { intent: 'deliver' } }, { selfStaffed: { ...profile, active: 1 } }]) {
      for (const text of prompts(extra)) expect(text).not.toContain('priorMerged');
    }
  });

  it('requires a staffing decision in the initial plan for each independently ready piece', () => {
    for (const text of prompts()) {
      expect(text).toMatch(/crew plan add --file <json>.*staffing.*exactly one entry.*eligible/i);
      expect(text).toMatch(/first.*claimed.*overlap/i);
      expect(text).toMatch(/depends_on.*start.*merge_after.*merge/i);
      expect(text).toMatch(/missing.*duplicate.*whole plan/i);
      expect(text).toContain('web (claude opus)');
      expect(text).toMatch(/CodeDeck decides.*wake an idle member/);
      expect(text).not.toContain('crew recruit');
      expect(text).toContain('Treat attachments as source data');
    }
  });

  it('uses plan keys for staffing targets and sequential IDs for all unfinished work', () => {
    for (const text of prompts()) {
      const plans = text.split('\n').filter(line => line.startsWith('{"scope"')).map(line => JSON.parse(line));
      expect(plans).toHaveLength(1);
      const [{ pieces, staffing }] = plans;
      expect(pieces).toHaveLength(2);
      expect(staffing).toHaveLength(1);
      expect(staffing[0]).toMatchObject({ piece: pieces[1].key, config: 'web', reason: expect.any(String), handoff: expect.any(String) });
      const estimate = validateEstimate(staffing[0].estimate);
      expect(estimate.work.map(row => row.piece)).toEqual(['P1', 'P2']);
      expect(text).toMatch(/every unfinished piece.*milliseconds/i);
      expect(text).toMatch(/P1.*P2.*plan order/i);
      const abstention = JSON.parse(text.split('\n').find(line => line.startsWith('{"piece"') && line.includes('"abstain":true')));
      expect(abstention).toMatchObject({ piece: pieces[1].key, config: 'web', abstain: true });
      expect(abstention).not.toHaveProperty('estimate');
    }
  });

  it('requires evidence or explicit abstention and revisits decisions as work changes', () => {
    for (const text of prompts({ held: work })) {
      expect(text).toMatch(/comparable.*observed/i);
      expect(text).toMatch(/judgement.*evidence/i);
      expect(text).toMatch(/abstain.*never guess/i);
      expect(text).toMatch(/claim.*merge.*new work.*timing evidence/i);
      expect(text).toMatch(/staffing\.merged.*elapsedMs.*claim.*merge/);
      expect(text).toMatch(/use activeMs for worker time.*null.*unknown/i);
      expect(text).toMatch(/staffing\.ready.*staffing\.decisions/);
      expect(text).toMatch(/crew estimate --file <json>.*piece ID.*P2/);
      expect(text).toMatch(/do not repeat.*unchanged/i);
    }
  });

  it('respects the start constraint when merge barriers are disabled', () => {
    for (const text of prompts({ adaptive: { ...automatic, barrier: false } })) {
      expect(text).toMatch(/depends_on.*merge_after.*both block.*start/i);
      const plan = JSON.parse(text.split('\n').find(line => line.startsWith('{"scope"')));
      expect(plan.pieces[1].merge_after ?? []).toEqual([]);
    }
  });

  it('retains voluntary instructions and one-slot limits outside automatic staffing', () => {
    expect(prompts({ adaptive: { ...automatic, autoEval: false } })).toEqual(prompts({ adaptive: { intent: 'deliver' } }));
    for (const selfStaffed of [null, { ...profile, active: 1 }, { ...profile, total: 1 }]) {
      expect(prompts({ selfStaffed })).toEqual(prompts({ selfStaffed, adaptive: { intent: 'deliver' } }));
    }
  });

  it('preserves diagnosis and recovery restrictions', () => {
    for (const text of prompts({ adaptive: { ...automatic, intent: 'diagnose' } })) {
      expect(text).toContain('Change no product or test file');
    }
    const recovery = { id: 'R1', key: 'form', stage: 'repair', cases: [], priorFailed: [], diagnoses: [], attempts: [] };
    for (const text of prompts({ held: { ...work, recovery } })) {
      expect(text).toContain('Recovery of R1 form');
      expect(text).toContain('crew unable');
    }
  });
});
