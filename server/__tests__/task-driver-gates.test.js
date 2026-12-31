import { describe, expect, it } from 'vitest';
import { gateAction } from '../task-driver/gates.js';

const worker = (role, over = {}) => ({
  role, status: 'idle', sessionId: null, promptsSent: 0, ...over,
});
const driver = (over = {}) => ({
  reviewAccepted: false, promptCap: 15, promptsSent: 0,
  workers: [worker('investigator'), worker('fixer'), worker('reviewer')],
  ...over,
});

describe('Defect fix gates', () => {
  it('lets the investigator open first', () => {
    expect(gateAction(driver(), { action: 'open_worker', role: 'investigator' })).toBeNull();
  });

  it('refuses the fixer until investigation has settled after a prompt', () => {
    expect(gateAction(driver(), { action: 'open_worker', role: 'fixer' })).toMatch(/investigation/);
    const ready = driver({
      workers: [
        worker('investigator', { status: 'settled', sessionId: 'a-1', promptsSent: 1 }),
        worker('fixer'), worker('reviewer'),
      ],
    });
    expect(gateAction(ready, { action: 'open_worker', role: 'fixer' })).toBeNull();
  });

  it('refuses ship until the reviewer has accepted', () => {
    const current = driver({
      workers: [
        worker('investigator', { status: 'settled', sessionId: 'a-1', promptsSent: 2 }),
        worker('fixer', { status: 'settled', sessionId: 'a-2', promptsSent: 1 }),
        worker('reviewer', { status: 'settled', sessionId: 'a-3', promptsSent: 1 }),
      ],
    });
    expect(gateAction(current, { action: 'prompt', role: 'fixer', prompt: 'Commit and deploy the fix' })).toMatch(/reviewer/);
    expect(gateAction({ ...current, reviewAccepted: true }, { action: 'prompt', role: 'fixer', prompt: 'Commit and deploy the fix' })).toBeNull();
  });

  it('refuses done before review is accepted', () => {
    expect(gateAction(driver(), { action: 'done' })).toMatch(/reviewer/);
  });
});
