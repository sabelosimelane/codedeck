import { describe, expect, it } from 'vitest';
import { driverAttention, formatDriverQuestion, readDriverQuestion } from '../../shared/driver-attention.mjs';
import { askAboutChanges, askAboutInput, askAboutReading, beforeDecision, confirmSent } from '../terminal-driver/turn.js';
import { DriverDecisionError } from '../terminal-driver/model.js';

const fields = { message: 'Do you approve this deployment?', reason: 'It changes live traffic.', recommendation: 'Wait for the canary results.' };
const classify = message => driverAttention({ activity: 'blocked', message, promptCap: 15, agentName: 'Reviewer' });

describe('driver attention', () => {
  it('keeps the question and advice readable in history and distinct in the alert', () => {
    const message = formatDriverQuestion(fields);
    expect(message).toBe('Do you approve this deployment?\n\nWhy it matters\nIt changes live traffic.\n\nRecommendation\nWait for the canary results.');
    expect(readDriverQuestion(message)).toEqual(fields);
    expect(classify(message)).toBe('decision');
  });
  it('keeps earlier questions readable without manufacturing advice', () => {
    expect(readDriverQuestion('Do you approve?')).toBeNull();
    expect(classify('Do you approve?')).toBe('decision');
    expect(driverAttention({ activity: 'waiting_for_agent', message: null })).toBeNull();
  });
  it('distinguishes both delivery failures from operational pauses and questions', () => {
    for (const problem of [askAboutInput(), confirmSent.late]) expect(classify(problem.message)).toBe('delivery');
    for (const problem of [askAboutChanges(), askAboutReading(), beforeDecision({ promptsSent: 15, promptCap: 15 }),
      new DriverDecisionError('no_decision', 'Reviewer'), new DriverDecisionError('agent_unavailable', 'Reviewer')]) {
      expect(classify(problem.message)).toBe('paused');
    }
    expect(classify('The next prompt repeated the last one.')).toBe('paused');
  });
});
