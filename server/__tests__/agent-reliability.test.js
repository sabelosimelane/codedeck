import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createRunStore } from '../pipelines/run-store.js';
import { createAgentStore } from '../pipelines/agent-store.js';
import { createRunAudit } from '../pipelines/run-audit.js';
import { createTeamAttribution } from '../pipelines/team-attribution.js';
import { createAgentReliability } from '../pipelines/agent-reliability.js';
import {
  lostPromptRate,
  reliabilityVerdict,
  UNSENT_DRAFT_OBSERVATION,
} from '../../shared/agent-reliability.mjs';

const NOW = new Date('2026-06-15T12:00:00.000Z');
const AGENT_A = '11111111-1111-4111-8111-111111111111';
const AGENT_B = '22222222-2222-4222-8222-222222222222';
const AGENT_IDLE = '33333333-3333-4333-8333-333333333333';
const run = n => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const cleanup = [];
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); });

function setup() {
  const db = new Database(':memory:');
  cleanup.push(() => db.close());
  createRunStore(db, { interruptOnStart: false });
  createAgentStore(db);
  createRunAudit(db);
  createTeamAttribution(db);
  const addAgent = (id, name, revision) => db.prepare(`INSERT INTO pipeline_agents
    (id,name,launch_command,reset_command,revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
    .run(id, name, 'command demo-cli', '/clear', revision, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');
  const addRun = (id, purpose = 'work') => db.prepare(`INSERT INTO pipeline_runs
    (id,request_id,workflow_id,purpose,project,input,status,current_step_index,definition,steps,home_path,
     worktree_path,worktree_branch,worktree_state,created_at,updated_at)
    VALUES (?,?,?,?,'demo','x','complete',0,'{}','[]','/srv/app','/srv/app','feature/demo','external',?,?)`)
    .run(id, `req-${id}`, 'wf', purpose, '2026-06-10T00:00:00.000Z', '2026-06-10T00:00:00.000Z');
  const addAttempt = (runId, stepIndex, attempt, agentId, agentRevision) => db.prepare(
    'INSERT INTO team_run_attempts VALUES (?,?,?,?)').run(runId, stepIndex, attempt, JSON.stringify({
    stepIndex, stepName: 'Develop', role: '', agentRevision, source: 'workflow', teamId: null,
    teamRevision: null, agentId, provider: 'claude', model: 'demo', effort: '',
  }));
  const audit = (runId, { stepIndex = 0, attempt = 1, pass = 1, kind, detail = null, at = '2026-06-14T10:00:00.000Z' }) =>
    db.prepare(`INSERT INTO pipeline_run_audit(runId,stepIndex,attempt,pass,host,worktreePath,sessionId,agentName,model,effort,kind,detail,createdAt)
      VALUES (?,?,?,?, 'local','/srv/app',NULL,'Old name',NULL,NULL,?,?,?)`).run(runId, stepIndex, attempt, pass, kind, detail, at);
  const service = createAgentReliability(db, { now: () => NOW });
  return { db, addAgent, addRun, addAttempt, audit, service };
}

describe('reliability verdict', () => {
  it('has no runs at zero passes and too few below ten', () => {
    expect(reliabilityVerdict({ passes: 0, lostPrompts: 0 })).toBe('no_runs');
    expect(reliabilityVerdict({ passes: 9, lostPrompts: 9 })).toBe('too_few_prompts');
  });

  it('is unreliable from ten passes at a lost rate of 0.100, reliable at 0.099', () => {
    expect(reliabilityVerdict({ passes: 10, lostPrompts: 1 })).toBe('unreliable');
    expect(reliabilityVerdict({ passes: 10, lostPrompts: 0 })).toBe('reliable');
    expect(reliabilityVerdict({ passes: 1000, lostPrompts: 99 })).toBe('reliable');
    expect(reliabilityVerdict({ passes: 1000, lostPrompts: 100 })).toBe('unreliable');
  });

  it('refuses counts that cannot be true', () => {
    expect(() => reliabilityVerdict({ passes: -1, lostPrompts: 0 })).toThrow(/passes/);
    expect(() => reliabilityVerdict({ passes: 2, lostPrompts: 3 })).toThrow(/lostPrompts/);
    expect(() => reliabilityVerdict({ passes: 2.5, lostPrompts: 0 })).toThrow(/passes/);
  });

  it('rounds the rate to three places and has none without passes', () => {
    expect(lostPromptRate(0, 0)).toBeNull();
    expect(lostPromptRate(96, 12)).toBe(0.125);
    expect(lostPromptRate(3, 1)).toBe(0.333);
  });
});

describe('agent reliability service', () => {
  it('counts per pass: a resent pass is one pass and one lost prompt, an unsent draft is apart', () => {
    const { addAgent, addRun, addAttempt, audit, service } = setup();
    addAgent(AGENT_A, 'Builder', 2);
    addRun(run(1));
    addAttempt(run(1), 0, 1, AGENT_A, 2);
    // Pass 1: sent, not taken, resent, then the agent restarted — one lost prompt.
    audit(run(1), { pass: 1, kind: 'prompt_submitted' });
    audit(run(1), { pass: 1, kind: 'prompt_unclaimed', detail: 'Idle prompt unchanged for 30000 ms. Retrying prompt delivery.' });
    audit(run(1), { pass: 1, kind: 'prompt_submitted' });
    audit(run(1), { pass: 1, kind: 'prompt_unclaimed', detail: 'Idle prompt unchanged for 30000 ms. Restarting agent.' });
    audit(run(1), { pass: 1, kind: 'agent_restarted', at: '2026-06-14T10:05:00.000Z' });
    // Pass 2: left unsent, Enter pressed.
    audit(run(1), { pass: 2, kind: 'prompt_submitted' });
    audit(run(1), { pass: 2, kind: 'prompt_unclaimed', detail: `${UNSENT_DRAFT_OBSERVATION} unchanged for 4000 ms. Pressing Enter.` });
    // Pass 3: taken at once.
    audit(run(1), { pass: 3, kind: 'prompt_submitted', at: '2026-06-14T11:00:00.000Z' });

    expect(service.list({ days: 14 })).toEqual([{
      agentId: AGENT_A, agentName: 'Builder', agentRevision: 2, windowDays: 14,
      passes: 3, lostPrompts: 1, lostPromptRate: 0.333, unsentDrafts: 1, restarts: 1, runs: 1,
      lastActiveAt: '2026-06-14T11:00:00.000Z', verdict: 'too_few_prompts',
    }]);
  });

  it('lists every saved agent by its current name, one with no runs too', () => {
    const { addAgent, addRun, addAttempt, audit, service } = setup();
    addAgent(AGENT_A, 'Renamed builder', 1);
    addAgent(AGENT_IDLE, 'Idle', 1);
    addRun(run(1));
    addAttempt(run(1), 0, 1, AGENT_A, 1);
    audit(run(1), { kind: 'prompt_submitted' });
    const rows = service.list({ days: 14 });
    expect(rows.map(r => [r.agentName, r.passes, r.verdict])).toEqual(
      expect.arrayContaining([['Renamed builder', 1, 'too_few_prompts'], ['Idle', 0, 'no_runs']]));
    expect(rows.find(r => r.agentId === AGENT_IDLE)).toMatchObject({ lostPromptRate: null, lastActiveAt: null, runs: 0 });
  });

  it('counts only attempts at the agent current revision', () => {
    const { addAgent, addRun, addAttempt, audit, service } = setup();
    addAgent(AGENT_A, 'Builder', 3);
    addRun(run(1));
    addAttempt(run(1), 0, 1, AGENT_A, 2);
    addAttempt(run(1), 0, 2, AGENT_A, 3);
    audit(run(1), { attempt: 1, kind: 'prompt_submitted' });
    audit(run(1), { attempt: 1, kind: 'prompt_unclaimed', detail: 'Idle prompt unchanged.' });
    audit(run(1), { attempt: 2, kind: 'prompt_submitted' });
    expect(service.list({ days: 14 })[0]).toMatchObject({ passes: 1, lostPrompts: 0 });
  });

  it('leaves out eval runs, rows outside the window and rows with no recorded attempt', () => {
    const { addAgent, addRun, addAttempt, audit, service } = setup();
    addAgent(AGENT_A, 'Builder', 1);
    addRun(run(1));
    addRun(run(2), 'eval');
    addAttempt(run(1), 0, 1, AGENT_A, 1);
    addAttempt(run(2), 0, 1, AGENT_A, 1);
    audit(run(1), { pass: 1, kind: 'prompt_submitted' });
    audit(run(1), { pass: 2, kind: 'prompt_submitted', at: '2026-05-01T00:00:00.000Z' });
    audit(run(1), { stepIndex: 1, kind: 'prompt_submitted' });
    audit(run(2), { kind: 'prompt_submitted' });
    expect(service.list({ days: 14 })[0]).toMatchObject({ passes: 1, runs: 1 });
    expect(service.list({ days: 90 })[0]).toMatchObject({ passes: 2, runs: 1 });
  });

  it('keeps agents apart and filters by one agent', () => {
    const { addAgent, addRun, addAttempt, audit, service } = setup();
    addAgent(AGENT_A, 'Builder', 1);
    addAgent(AGENT_B, 'Checker', 1);
    addRun(run(1));
    addAttempt(run(1), 0, 1, AGENT_A, 1);
    addAttempt(run(1), 1, 1, AGENT_B, 1);
    audit(run(1), { stepIndex: 0, kind: 'prompt_submitted' });
    audit(run(1), { stepIndex: 1, kind: 'prompt_submitted' });
    audit(run(1), { stepIndex: 1, kind: 'prompt_unclaimed', detail: 'Idle prompt unchanged.' });
    expect(service.list({ days: 14, agentId: AGENT_B })).toEqual([
      expect.objectContaining({ agentId: AGENT_B, passes: 1, lostPrompts: 1, lostPromptRate: 1 }),
    ]);
    expect(service.list({ days: 14, agentId: AGENT_IDLE })).toEqual([]);
  });

  it('refuses a window outside 1 to 90 days and an agent id that is not a UUID', () => {
    const { service } = setup();
    for (const days of [0, 91, 1.5, null, '14']) expect(() => service.list({ days })).toThrow(/days/);
    expect(() => service.list({ days: 14, agentId: 'nope' })).toThrow(/agentId/);
  });

  it('fails loudly on a stored attempt whose assignment is malformed', () => {
    const { db, addAgent, addRun, audit, service } = setup();
    addAgent(AGENT_A, 'Builder', 1);
    addRun(run(1));
    db.prepare('INSERT INTO team_run_attempts VALUES (?,?,?,?)').run(run(1), 0, 1, JSON.stringify({ agentId: 'x', agentRevision: 1 }));
    audit(run(1), { kind: 'prompt_submitted' });
    expect(() => service.list({ days: 14 })).toThrow(/agentId/);
  });
});
