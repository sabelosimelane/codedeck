/** What members of an adaptive round are told about investigating, proving and sharing checks (Phase 4, P4-1, P4-2, P4-6 to P4-8). */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { validateCheck } from '../src/check-identity.js';
import { qualifies, validateEvidence, validateHypothesis } from '../src/investigation.js';
import { firstPrompt, nextPrompt, reporterAgainPrompt, reporterPrompt } from '../src/prompts.js';

const crew = { members: [{ name: 'builder', provider: 'claude', model: 'opus' }], active: 3, total: 5 };
const lone = { ...crew, active: 1, total: 1 };
const held = { id: 'P2', title: 'The form' };
const first = {
  memberId: 'm1', worktree: '/a', runWorktree: '/b', crewPath: '/c', briefFile: '/d', envNames: [],
  phase: { source: null, heading: null, later: [] }, units: [{ id: 'T1', text: 'x' }], claimable: [], brief: 'x', held,
};
const next = { held, claimable: [], messages: [], needsUpdate: false, pieces: '- P2' };
const adaptive = { intent: 'deliver' };
const both = (extra = {}) => [firstPrompt({ ...first, adaptive, selfStaffed: crew, ...extra }), nextPrompt({ ...next, adaptive, selfStaffed: crew, ...extra })];
const everyRound = [['first turn, with peers', 0, crew], ['later turn, with peers', 1, crew], ['first turn, alone', 0, lone], ['later turn, alone', 1, lone], ['later turn, no staffing', 1, null]]
  .map(([name, turn, selfStaffed]) => [name, both({ selfStaffed })[turn]]);
const example = (text, start) => {
  const found = text.split('\n').filter(line => line.startsWith(start));
  expect(found).toHaveLength(1);
  return JSON.parse(found[0]);
};
const hash = text => createHash('sha256').update(text).digest('hex');

describe.each(everyRound)('adaptive-reuse prompts: %s', (_, text) => {
  it('asks for no investigation when the cause is plain, and for one per competing explanation', () => {
    expect(text).toMatch(/cause is plain[^\n]*without/i);
    expect(text).toMatch(/explanations compete[^\n]*crew investigate --file <json>/);
    expect(text).toMatch(/never two[^\n]*same explanation/i);
    expect(text).toMatch(/already[^\n]*investigat/i);
  });

  it('gives examples the validators accept, that together prove a cause', () => {
    const hypothesis = validateHypothesis(example(text, '{"cause"'));
    const check = validateCheck(example(text, '{"runner"'));
    const evidence = validateEvidence(example(text, '{"hypothesis"'));
    expect(hypothesis.purpose).toBe('cause');
    expect({ file: check.file, name: check.name }).toEqual(hypothesis.probe);
    expect(check.purpose).toBe('focused');
    expect(evidence.basis.kind).toBe('contrast');
    const receipt = (id, { file, name }, result) => [id, { id, file, name, result, stable: true, material: 'same', purpose: 'focused' }];
    const receipts = new Map([receipt(evidence.basis.failing, hypothesis.probe, 'fail'), receipt(evidence.basis.control, hypothesis.control, 'pass')]);
    const known = { ...hypothesis, id: evidence.hypothesis };
    expect(qualifies({ evidence, hypothesis: known, live: [known], receipts })).toEqual({ ok: true, reason: 'contrast' });
  });

  it('keeps an investigation out of the product', () => {
    expect(text).toMatch(/investigat[^\n]*changes no product file/i);
    expect(text).toMatch(/probes[^\n]*never merged/i);
    expect(text).toMatch(/investigation[^\n]*not[^\n]*crew finish/i);
  });

  it('shares a check another member may need, and leaves the verifier its own', () => {
    expect(text).toMatch(/crew test --file <json>[^\n]*another member/);
    expect(text).toMatch(/credited[^\n]*true/);
    expect(text).toMatch(/"repeat"[^\n]*reason/);
    expect(text).toMatch(/verifier[^\n]*runs its own/i);
  });

  it('says what settles a cause and what does not', () => {
    expect(text).toContain('crew evidence --file <json>');
    expect(text).toMatch(/same files/);
    expect(text).toMatch(/correlation[^\n]*opinion[^\n]*settles nothing/i);
    expect(text).toContain('crew conclude --result refuted|inconclusive --reason "<why>"');
    expect(text).toMatch(/crew piece add[^\n]*--assumes H2/);
  });

  it('says what to do when work was cancelled', () => {
    expect(text).toMatch(/cancelled[^\n]*stop[^\n]*do not[^\n]*(commit|finish)[^\n]*crew note add[^\n]*end your turn/i);
  });

  it('stays short', () => {
    const start = text.indexOf('## Finding a cause');
    expect(start).toBeGreaterThan(-1);
    expect(text.slice(start, text.indexOf('end your turn.', text.indexOf('cancelled', start))).length).toBeLessThan(3000);
  });
});

describe('adaptive-reuse prompts: holding an investigation', () => {
  const investigating = { ...held, title: 'Why the total is stale', investigation: 'H2', merge_after: [] };
  it.each([[true], [false]])('sends its holder to evidence and never to crew finish (workflow %s)', workflow => {
    for (const text of both({ held: investigating, workflow })) {
      expect(text).toMatch(/P2: Why the total is stale[^\n]*investigation of H2[^\n]*crew evidence[^\n]*crew conclude/);
      expect(text).not.toMatch(/P2: Why the total is stale[^\n]*run `crew finish/);
    }
    expect(nextPrompt({ ...next, adaptive, selfStaffed: crew, held: investigating, workflow })).not.toContain('commit your work and run `crew finish');
  });
  it('leaves an ordinary piece of the round as it was told before', () => {
    for (const text of both({ held: { ...held, investigation: null } })) expect(text).toMatch(/P2: The form\.[^\n]*crew finish/);
  });
});

describe('adaptive-reuse prompts: other rounds, byte for byte', () => {
  const followUp = '88aaa881ef93bb628d3b29ede0dcf0b435ea1c370133470781d34a297c7ed711';
  it.each([
    ['paired', { paired: true, selfStaffed: crew }, 'e4f6097fe6e66976510960382c645aef0183fd7bcaed075c3ed8bef1dd34febb'],
    ['manual self', { selfStaffed: crew }, 'd841d0286942ff7e8644e40dc197c00c1105e1e378bce479a5b1bddab92927da'],
    ['fixed', {}, 'f59b278567c03ca0570b578fc5d2c4ab20aa592feb97b1ff5ae14a93c6a8d8f5'],
  ])('%s', (_, extra, opening) => {
    // The first unit of these pinned texts is B1.
    expect(hash(firstPrompt({ ...first, units: [{ id: 'B1', text: 'x' }], ...extra }))).toBe(opening);
    expect(hash(nextPrompt({ ...next, ...extra }))).toBe(followUp);
  });
  it('tells the reporter nothing of it', () => {
    const report = { adaptive, runId: '2aa63ca9-3d6e-44c8-a3a1-6382360a1641', internalRepairs: 0, brief: 'x', crewPath: '/c', runWorktree: '/b', planFile: null, scope: null, units: [], summaries: [], checks: [], notes: [], messages: [], missing: true };
    for (const text of [reporterPrompt(report), reporterAgainPrompt(report)]) expect(text).not.toMatch(/crew (investigate|evidence|conclude|test) /);
  });
});

it('guides new and returning Adaptive members to automatic evidence on finish', () => {
  for (const text of both({ workflow: true })) {
    expect(text).toMatch(/crew finish.*captures.*crew test.*--tested/);
  }
});

it('keeps automatic claim references distinct from manual evidence for both reporter turns', () => {
  const report = { ...first, adaptive, workflow: true, runId: '2aa63ca9-3d6e-44c8-a3a1-6382360a1641', internalRepairs: 0,
    planFile: null, scope: null, summaries: [], checks: [], notes: [], messages: [], missing: true };
  for (const text of [reporterPrompt(report), reporterAgainPrompt(report)]) {
    expect(text).toContain('Crew-verified');
    expect(text).toContain('claim reference and pass count');
  }
});

it('sends builders and reporters to the full repair file without echoing its records in prompts', () => {
  const repair = { ...first, workflow: true, brief: 'REPAIR_ISSUE ' + 'a'.repeat(64) + ' gap\nREPAIR_PLAN ' + 'x'.repeat(20000) };
  for (const text of [firstPrompt(repair), reporterPrompt({ ...repair, runId: '2aa63ca9-3d6e-44c8-a3a1-6382360a1641', internalRepairs: 0,
    planFile: null, scope: null, summaries: [], checks: [], notes: [], messages: [] })]) {
    expect(text).toContain('Read /d in full');
    expect(text.includes('x'.repeat(100))).toBe(false);
  }
});
