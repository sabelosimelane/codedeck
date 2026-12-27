// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { agentReliabilityWords, parseAgentReliability } from '../agentReliability';

const ID = '11111111-1111-4111-8111-111111111111';
const row = (extra = {}) => ({
  agentId: ID, agentName: 'Builder', agentRevision: 2, windowDays: 14, passes: 96, lostPrompts: 12,
  lostPromptRate: 0.125, unsentDrafts: 0, restarts: 0, runs: 9, lastActiveAt: '2026-06-14T10:00:00.000Z',
  verdict: 'unreliable', ...extra,
});

describe('agentReliabilityWords', () => {
  it('names the share lost and warns for an unreliable agent', () => {
    expect(agentReliabilityWords(row())).toMatchObject({ text: 'Lost 13% of prompts (12 of 96) · 14d', warning: true });
  });

  it('says all were taken, or how many were lost, for a reliable agent', () => {
    expect(agentReliabilityWords(row({ passes: 118, lostPrompts: 0, lostPromptRate: 0, verdict: 'reliable' })))
      .toMatchObject({ text: 'Took all 118 prompts · 14d', warning: false });
    expect(agentReliabilityWords(row({ passes: 28, lostPrompts: 1, lostPromptRate: 0.036, verdict: 'reliable' })).text)
      .toBe('Lost 4% of prompts (1 of 28) · 14d');
  });

  it('counts prompts when there are too few, and says when there are none', () => {
    expect(agentReliabilityWords(row({ passes: 6, lostPrompts: 0, lostPromptRate: 0, verdict: 'too_few_prompts' })).text)
      .toBe('6 prompts · 14d');
    expect(agentReliabilityWords(row({ passes: 1, lostPrompts: 0, lostPromptRate: 0, verdict: 'too_few_prompts' })).text)
      .toBe('1 prompt · 14d');
    expect(agentReliabilityWords(row({ passes: 0, lostPrompts: 0, lostPromptRate: null, runs: 0, lastActiveAt: null, verdict: 'no_runs', windowDays: 30 })))
      .toMatchObject({ text: 'No runs · 30d', warning: false });
  });

  it('adds unsent prompts and restarts, singular for one', () => {
    expect(agentReliabilityWords(row({ unsentDrafts: 45, restarts: 1 })).text)
      .toBe('Lost 13% of prompts (12 of 96) · 14d · 45 left unsent · 1 restart');
    expect(agentReliabilityWords(row({ unsentDrafts: 1, restarts: 5 })).text)
      .toBe('Lost 13% of prompts (12 of 96) · 14d · 1 left unsent · 5 restarts');
  });

  it('explains what is counted in its title', () => {
    expect(agentReliabilityWords(row()).title).toBe(
      'Workflow passes in the last 14 days at this agent\'s current settings. A lost prompt needed a resend or a restart; an unsent one was sent by pressing Enter.');
  });
});

describe('parseAgentReliability', () => {
  it('accepts a whole row', () => {
    expect(parseAgentReliability(row(), 0)).toEqual(row());
  });

  it('names the row and the field it refuses', () => {
    for (const [field, value] of [['agentId', 'x'], ['agentName', ''], ['passes', -1], ['lostPrompts', 97],
      ['lostPromptRate', '0.1'], ['unsentDrafts', 1.5], ['restarts', null], ['verdict', 'great'],
      ['lastActiveAt', 'yesterday'], ['windowDays', 0], ['runs', undefined], ['agentRevision', 0]]) {
      expect(() => parseAgentReliability(row({ [field]: value }), 3), field).toThrow(`index 3 field ${field}`);
    }
    expect(() => parseAgentReliability(null, 0)).toThrow('index 0 field row');
  });
});
