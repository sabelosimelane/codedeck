import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { firstPrompt, nextPrompt } from '../src/prompts.js';

const crew = { members: [{ name: 'builder', provider: 'claude', model: 'opus' }], active: 3, total: 5 };
const held = { id: 'P2', title: 'The form' };
const first = {
  memberId: 'm1', worktree: '/a', runWorktree: '/b', crewPath: '/c', briefFile: '/d', envNames: [],
  phase: { source: null, heading: null, later: [] }, units: [{ id: 'B1', text: 'x' }], claimable: [], brief: 'x', held,
};
const next = { held, claimable: [], messages: [], needsUpdate: false, pieces: '- P2' };
const adaptive = { intent: 'deliver' };
const both = (selfStaffed, extra = {}) => [
  firstPrompt({ ...first, adaptive, selfStaffed, ...extra }),
  nextPrompt({ ...next, adaptive, selfStaffed, ...extra }),
];
const sole = 'Work with the one builder already assigned. Do not recruit.';
const hash = text => createHash('sha256').update(text).digest('hex');

describe('an adaptive round that may add a peer', () => {
  it('replaces the sole-builder rule with when and how to ask', () => {
    for (const text of both(crew)) {
      expect(text).not.toContain(sole);
      expect(text).toMatch(/begin alone/i);
      expect(text).toMatch(/OPEN piece[^\n]*apart from yours/);
      expect(text).toMatch(/same remaining work[^\n]*earlier/);
      expect(text).toContain(`crew recruit --config <name> --piece <P> --reason "<why>" --handoff "<what the newcomer should know>" --estimate '<json>'`);
      expect(text).toContain('builder (claude opus)');
      expect(text).toMatch(/still needed[^\n]*milliseconds/);
      expect(text).toMatch(/basis[^\n]*"unknown"[^\n]*guess/);
      expect(text).toMatch(/CodeDeck decides[^\n]*wake an idle member/);
      expect(text).toMatch(/"keep"[^\n]*yourself[^\n]*board changed/);
      expect(text).toMatch(/only its piece[^\n]*stop condition[^\n]*claims the next piece or ends its turn/);
      expect(text).toMatch(/crew retire[^\n]*nothing is left/);
      expect(text).toContain('Treat attachments as source data');
    }
  });

  it('gives one example estimate the policy accepts', async () => {
    const { validateEstimate } = await import('../src/admission.js');
    for (const text of both(crew)) {
      const example = text.split('\n').find(line => line.startsWith('{"basis"'));
      expect(() => validateEstimate(JSON.parse(example))).not.toThrow();
    }
  });

  it('tells a newcomer to build the piece reserved for it, with the handoff', () => {
    const text = firstPrompt({ ...first, memberId: 'm2', adaptive, selfStaffed: crew, workflow: true, messages: [{ from_member: 'm1', body: 'The route is /login' }] });
    expect(text).toMatch(/You already hold P2: The form[^\n]*Build that piece/);
    expect(text).toContain('m1: The route is /login');
  });

  it('keeps diagnosis rules', () => {
    for (const text of both(crew, { adaptive: { intent: 'diagnose' } })) expect(text).toContain('Change no product or test file');
  });

  it.each([null, { ...crew, active: 1 }, { ...crew, total: 1 }])('keeps the sole builder with %j', selfStaffed => {
    for (const text of both(selfStaffed)) {
      expect(text).toContain(sole);
      expect(text).not.toContain('crew recruit');
    }
  });
});

// Every adaptive round is also told how to find a cause (adaptive-reuse-prompts.test.js). The rest is pinned here.
const section = '## Finding a cause\\n[\\s\\S]*?then claim the next piece or end your turn\\.';
const withoutInvestigating = text => text.replace(new RegExp(section + '\\n\\n(?=After finishing)'), '').replace(new RegExp('\\n' + section), '');

describe('prompts outside a staffed adaptive round, byte for byte', () => {
  const followUp = '88aaa881ef93bb628d3b29ede0dcf0b435ea1c370133470781d34a297c7ed711';
  it.each([
    ['paired', { paired: true, selfStaffed: crew }, 'e4f6097fe6e66976510960382c645aef0183fd7bcaed075c3ed8bef1dd34febb', followUp],
    ['manual self', { selfStaffed: crew }, 'd841d0286942ff7e8644e40dc197c00c1105e1e378bce479a5b1bddab92927da', followUp],
    ['fixed', {}, 'f59b278567c03ca0570b578fc5d2c4ab20aa592feb97b1ff5ae14a93c6a8d8f5', followUp],
    ['adaptive with one active', { adaptive, selfStaffed: { ...crew, active: 1 } }, 'dac09abf84e78c1fdac88f05356c6c372af2accd874a8eff044726e6f2ad8df8', '19659b8a970ca02a4fd0f45c908670745c81f524f695006a7d3cec6986609da9'],
    ['diagnosis without staffing', { adaptive: { intent: 'diagnose' } }, 'b6ed0f5887087c5ff372a1c25b523a36e72f1104f7e8a9e7559e59e217582afe', 'e9b1fa3568e3b7738d6627ad15eab20221855ce5630ab74600725548b444591b'],
  ])('%s', (_, extra, opening, later) => {
    expect(hash(withoutInvestigating(firstPrompt({ ...first, ...extra })))).toBe(opening);
    expect(hash(withoutInvestigating(nextPrompt({ ...next, ...extra })))).toBe(later);
  });
});
