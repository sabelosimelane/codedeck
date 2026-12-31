import { describe, expect, it } from 'vitest';
import { DEFECT_FIX, getDriverWorkflow, listDriverWorkflows, taskDriverStartErrors } from '../../shared/driver-workflows.mjs';

const uuid = n => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const choice = (over = {}) => ({ agentId: uuid(1), effort: 'max', agentRevision: 1, ...over });
const body = (over = {}) => ({
  taskId: uuid(9), workflowId: 'defect-fix', objective: 'The save button stays disabled',
  driver: choice({ effort: 'high' }), investigator: choice(), fixer: choice({ effort: 'medium' }), reviewer: choice({ effort: 'high' }),
  ...over,
});

describe('driver workflows', () => {
  it('ships Defect fix as the only driver workflow, with four roles', () => {
    expect(listDriverWorkflows()).toHaveLength(1);
    expect(getDriverWorkflow('defect-fix')).toMatchObject({ id: 'defect-fix', name: 'Defect fix' });
    expect(DEFECT_FIX.roles.map(role => role.id)).toEqual(['driver', 'investigator', 'fixer', 'reviewer']);
    expect(DEFECT_FIX.outline).toMatch(/never happen again/);
  });

  it('accepts a complete Defect fix start', () => {
    expect(taskDriverStartErrors(body())).toEqual([]);
  });

  it('names every missing role', () => {
    const errors = taskDriverStartErrors({ taskId: uuid(9), workflowId: 'defect-fix', objective: 'A bug' });
    expect(errors.map(error => error.field).sort()).toEqual(['driver', 'fixer', 'investigator', 'reviewer']);
  });

  it('accepts a worker effort that only some CLIs take', () => {
    expect(taskDriverStartErrors(body({ investigator: choice({ effort: 'minimal' }) }))).toEqual([]);
  });
});
