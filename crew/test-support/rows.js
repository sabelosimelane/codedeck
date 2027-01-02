// One valid row of every table of crew.db, with invented names.
import { validateProjectConfig } from '../src/config.js';
import { createHash } from 'node:crypto';
import { profile } from './profile.js';

export const RUN = '1a2b3c4d-1111-4222-8333-444455556666';
const AT = '2026-01-02T03:04:05.000Z';
const COMMIT = 'a'.repeat(40);
const sha = value => createHash('sha256').update(value).digest('hex');

export const validRows = () => ({
  crew_runs: {
    id: RUN, run_worktree: '/srv/app/worktrees/fix', git_dir: '/srv/app/main/.git', round: 1, status: 'working',
    phase_source: 'docs/todo.md', phase_heading: 'Phase 1: Login', scope: 'phase', profile: JSON.stringify(profile()), project_config: JSON.stringify(validateProjectConfig({ version: 1, checks: { piece: ['true'] } })),
    last_applied_tree: COMMIT, integration_commit: COMMIT, reopened: 0, worked_ms: 0, created_at: AT, updated_at: AT,
  },
  units: { run_id: RUN, round: 1, id: 'T1', text: 'Add the form', line: 4, digest: sha('Add the form'), done: 0 },
  members: {
    run_id: RUN, id: 'm2', config: JSON.stringify({ name: 'builder', provider: 'claude', model: 'opus', effort: null, count: 1 }),
    status: 'idle', worktree: '/srv/crew/worktrees/1a2b3c4d/m2', conversation_id: null, token_hash: sha('token'),
    recruited_by: 'm1', recruit_reason: 'more work', failed_turns: 0, created_at: AT, updated_at: AT,
  },
  pieces: {
    run_id: RUN, id: 'P1', round: 1, kind: 'work', title: 'The form', goal: 'Build the form', covers: '["T1"]', paths: '["src/form/"]',
    depends_on: '["P0"]', status: 'merged', claimed_by: null, turns_used: 1, releases: 0, summary: 'Built', merged_commit: COMMIT, created_by: 'm1',
  },
  notes: {
    run_id: RUN, id: 'N1', kind: 'fact', body: 'The form posts JSON', paths: '["src/form/"]', author: 'm1',
    possibly_outdated_by: null, revision: 1, created_at: AT, updated_at: AT,
  },
  messages: { id: 1, run_id: RUN, from_member: 'm1', to_member: 'm2', body: 'Ready', delivered_at: null, created_at: AT, wakes: 1 },
  questions: {
    run_id: RUN, round: 1, id: 'Q1', asked_by: 'm1', question: 'Which form?', options: '["long","short"]', recommended: 'short',
    answer: 'short', created_at: AT, answered_at: AT,
  },
  turns: {
    run_id: RUN, round: 1, member_id: 'm1', number: 1, started_at: AT, ended_at: AT, exit_code: 0, outcome: 'ok',
    input_tokens: 10, output_tokens: 20, cost_usd: 0.5,
  },
  service_stacks: { run_id: RUN, member_id: 'm1', compose_project: 'cdcrew-1a2b3c4d-m1', ports: '{"APP_PORT":20000}', status: 'up' },
  events: { id: 1, run_id: RUN, at: AT, actor: 'm1', kind: 'claim', subject: 'P1', detail: '' },
  counters: { run_id: RUN, name: 'piece', next: 2 },
  provider_cooldowns: { provider: 'claude', until: AT, source_run_id: RUN, updated_at: AT },
});
