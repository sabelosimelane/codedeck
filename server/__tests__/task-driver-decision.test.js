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
