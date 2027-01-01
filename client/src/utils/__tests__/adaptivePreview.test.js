/** The Adaptive part of the dependency preview, checked field by field (Phase 2, T2). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { previewDependencies } from '../pipelinesApi';

const DIGEST = 'b'.repeat(64);
const attachment = (over = {}) => ({ name: 'report.md', sizeBytes: 12, digest: DIGEST, ...over });
const limits = (over = {}) => ({ active: 2, total: 3, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null, ...over });
const adaptive = (over = {}) => ({
  policy: 'adaptive-v1', intent: 'deliver', progressFile: 'docs/todos/a.md', phase: { number: 2, heading: 'Phase 2: Next' },
  obligationCount: 1, obligations: [{ id: 'R1', text: 'Fix it', phase: 2 }], attachments: [attachment()],
  profile: { name: 'trial', limits: limits() }, verifier: { name: 'Checker' }, ...over,
});
const reply = extra => ({ digest: 'a'.repeat(64), ready: true, pendingCount: 0, data: [],
  page: { currentPage: 0, size: 20, totalElements: 0, totalPages: 0, hasNextPage: false }, ...extra });
const answer = body => { global.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => body })); };
const preview = (attachments = [attachment()]) => previewDependencies({ intent: {}, decisions: [], additions: [], attachments });
const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });

describe('the adaptive preview answer', () => {
  it('sends the attachment identities and returns the checked block', async () => {
    answer(reply({ adaptive: adaptive() }));
    expect((await preview()).adaptive).toEqual(adaptive());
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).attachments).toEqual([attachment()]);
  });

  it.each([
    adaptive({ policy: 'adaptive-v2' }),
    adaptive({ intent: 'diagnose', progressFile: null, phase: null, attachments: [], obligations: [{ id: 'R1', text: 'Why', phase: null }] }),
    adaptive({ obligationCount: 60, obligations: Array.from({ length: 50 }, (_, i) => ({ id: `R${i}`, text: 't', phase: null })) }),
    adaptive({ profile: { name: 'trial', limits: limits({ tokens: 200000 }) } }),
  ])('accepts the valid block %#', async block => {
    answer(reply({ adaptive: block }));
    expect((await preview(block.attachments)).adaptive).toEqual(block);
  });

  it('leaves an ordinary preview without the block', async () => {
    answer(reply());
    const result = await previewDependencies({ intent: {}, decisions: [], additions: [] });
    expect(result).toEqual({ digest: 'a'.repeat(64), ready: true, pendingCount: 0, data: [] });
  });

  it.each([
    ['missing block', undefined, 'adaptive'],
    ['policy', { policy: 'other' }, 'adaptive.policy'],
    ['intent', { intent: 'ship' }, 'adaptive.intent'],
    ['progressFile', { progressFile: '' }, 'adaptive.progressFile'],
    ['phase', { phase: 'two' }, 'adaptive.phase'],
    ['phase.number', { phase: { number: '2', heading: 'x' } }, 'adaptive.phase.number'],
    ['phase.heading', { phase: { number: 2, heading: ' ' } }, 'adaptive.phase.heading'],
    ['obligationCount', { obligationCount: -1 }, 'adaptive.obligationCount'],
    ['obligations', { obligations: [] }, 'adaptive.obligations'],
    ['obligation id', { obligations: [{ id: '', text: 't', phase: null }] }, 'adaptive.obligations[0].id'],
    ['obligation text', { obligations: [{ id: 'R1', phase: null }] }, 'adaptive.obligations[0].text'],
    ['obligation phase', { obligations: [{ id: 'R1', text: 't' }] }, 'adaptive.obligations[0].phase'],
    ['attachments', { attachments: null }, 'adaptive.attachments'],
    ['attachment digest', { attachments: [attachment({ digest: 'x' })] }, 'adaptive.attachments[0].digest'],
    ['other attachments', { attachments: [attachment({ digest: 'c'.repeat(64) })] }, 'adaptive.attachments'],
    ['profile', { profile: null }, 'adaptive.profile'],
    ['profile.name', { profile: { name: '', limits: limits() } }, 'adaptive.profile.name'],
    ['profile.limits', { profile: { name: 'trial' } }, 'adaptive.profile.limits'],
    ...['active', 'total', 'minutes', 'turnMinutes', 'turnsPerPiece', 'tokens'].map(field =>
      [`limit ${field}`, { profile: { name: 'trial', limits: limits({ [field]: 0 }) } }, `adaptive.profile.limits.${field}`]),
    ['verifier', { verifier: {} }, 'adaptive.verifier.name'],
  ])('refuses a bad %s', async (_title, over, field) => {
    answer(reply(over === undefined ? {} : { adaptive: adaptive(over) }));
    await expect(preview()).rejects.toThrow(`Invalid dependency preview field ${field}`);
  });

  it.each([
    [null, 'attachments'],
    [[null], 'attachments[0]'],
    [[attachment({ name: '' })], 'attachments[0].name'],
    [[attachment({ sizeBytes: -1 })], 'attachments[0].sizeBytes'],
    [[attachment({ digest: 'ABC' })], 'attachments[0].digest'],
  ])('refuses to send the attachments %#', async (attachments, field) => {
    answer(reply({ adaptive: adaptive() }));
    await expect(preview(attachments)).rejects.toThrow(`Invalid dependency preview field ${field}`);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
