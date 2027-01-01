import { describe, expect, it } from 'vitest';
import { parseTaskDecision } from '../task-driver/decision.js';
import { buildTaskDriverPacket, TASK_DRIVER_BRIEF } from '../task-driver/brief.js';

describe('task driver decisions', () => {
  it('reads an open_worker decision', () => {
    expect(parseTaskDecision('{"action":"open_worker","role":"investigator","reason":"Start the investigation"}')).toEqual({
      action: 'open_worker', role: 'investigator', reason: 'Start the investigation',
    });
  });

  it('refuses a prompt that starts with a CLI prefix', () => {
    expect(() => parseTaskDecision('{"action":"prompt","role":"fixer","prompt":"/deploy","reason":"Ship"}')).toThrow(/prompt/);
  });

  it('says which rule a refused answer broke and how long the text was, without quoting it', () => {
    const answer = prompt => JSON.stringify({ action: 'prompt', role: 'fixer', prompt, reason: 'Fix it' });
    const detail = raw => {
      try { parseTaskDecision(raw); } catch (error) { return error.detail; }
      throw new Error('the answer was accepted');
    };
    expect(detail(answer('private '.repeat(300)))).toBe('prompt: Use 1–2000 characters (it has 2399)');
    expect(detail(answer('private\nplan'))).toBe('prompt: Use one line without control characters');
    expect(detail('private words')).toBe('one JSON object is required');
    expect(detail('{"action":"private"}')).toBe('action must be a known task driver action');
  });

  it('tells the driver every limit its answer is checked against', () => {
    expect(TASK_DRIVER_BRIEF).toMatch(/reason has at most 1000 characters/);
    expect(TASK_DRIVER_BRIEF).toMatch(/ask_owner.*each one line of at most 1000 characters/);
  });

  it('puts a correction before the packet and leaves the packet alone', () => {
    const driver = {
      workflowId: 'defect-fix', outline: 'Investigate first', objective: 'The save button stays disabled',
      reviewAccepted: false, promptCap: 15, promptsSent: 0, workers: [], turns: [],
    };
    const plain = buildTaskDriverPacket(driver, {});
    const corrected = buildTaskDriverPacket(driver, {}, 'prompt: Use 1–2000 characters (it has 2399)');
    expect(plain).not.toMatch(/refused/);
    expect(corrected).toMatch(/refused.*prompt: Use 1–2000 characters \(it has 2399\)/);
    expect(corrected.slice(corrected.lastIndexOf('\n'))).toBe(plain.slice(plain.lastIndexOf('\n')));
  });

  it('puts the outline and the bug in the packet, not in the brief', () => {
    const packet = buildTaskDriverPacket({
      workflowId: 'defect-fix', outline: 'Investigate first', objective: 'The save button stays disabled',
      reviewAccepted: false, promptCap: 15, promptsSent: 0,
      workers: [{ role: 'investigator', agentName: 'Scout', effort: 'max', status: 'idle', promptsSent: 0 }],
      turns: [],
    }, {});
    expect(TASK_DRIVER_BRIEF).not.toMatch(/save button/);
    expect(packet).toMatch(/Investigate first/);
    expect(packet).toMatch(/save button stays disabled/);
  });

  it('masks a secret in a worker screen before the driver sees it', () => {
    const packet = buildTaskDriverPacket({
      workflowId: 'defect-fix', outline: 'Investigate first', objective: 'The save button stays disabled',
      reviewAccepted: false, promptCap: 15, promptsSent: 0,
      workers: [{ role: 'investigator', agentName: 'Scout', effort: 'max', status: 'settled', promptsSent: 1 }],
      turns: [],
    }, { investigator: 'password: hunter2\nready' });
    expect(packet).not.toMatch(/hunter2/);
    expect(packet).toMatch(/\[redacted\]/);
  });
});
