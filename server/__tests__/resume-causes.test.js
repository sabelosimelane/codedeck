import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createRunStore } from '../pipelines/run-store.js';
import { createRunAudit } from '../pipelines/run-audit.js';
import { createResumeCauses, RESUME_CAUSE_ROWS } from '../pipelines/resume-causes.js';
import { formatResumeCause } from '../../shared/resume-cause.mjs';

const NOW = new Date('2026-06-15T12:00:00.000Z');
const run = n => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const cause = (kind, extra = {}) => formatResumeCause({
  kind, stopReason: null, step: 'Develop', detail: null,
  status: ['error', 'interrupted'].includes(kind) ? kind : 'stopped',
  ...(['error', 'interrupted'].includes(kind) ? {} : { stopReason: 'user' }), ...extra,
});
const cleanup = [];
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); });

function setup() {
  const db = new Database(':memory:');
  cleanup.push(() => db.close());
  createRunStore(db, { interruptOnStart: false });
  createRunAudit(db);
  const addRun = (id, purpose = 'work') => db.prepare(`INSERT INTO pipeline_runs
    (id,request_id,workflow_id,purpose,project,input,status,current_step_index,definition,steps,home_path,
     worktree_path,worktree_branch,worktree_state,created_at,updated_at)
    VALUES (?,?,?,?,'demo','x','complete',0,'{}','[]','/srv/app','/srv/app','feature/demo','external',?,?)`)
    .run(id, `req-${id}`, 'wf', purpose, '2026-06-10T00:00:00.000Z', '2026-06-10T00:00:00.000Z');
  const audit = (runId, detail, { kind = 'resume', at = '2026-06-14T10:00:00.000Z' } = {}) =>
    db.prepare(`INSERT INTO pipeline_run_audit(runId,stepIndex,attempt,pass,host,worktreePath,sessionId,agentName,model,effort,kind,detail,createdAt)
      VALUES (?,0,1,1,'local','/srv/app',NULL,'Builder',NULL,NULL,?,?,?)`).run(runId, kind, detail, at);
  const service = createResumeCauses(db, { now: () => NOW });
  const counts = query => Object.fromEntries(service.list(query).map(row => [row.kind, row.resumes]));
  return { db, addRun, audit, service, counts };
}

describe('resume causes service', () => {
  it('counts a history by cause: every Resume, the runs apart, and when it last happened', () => {
    const { addRun, audit, service } = setup();
    addRun(run(1));
    addRun(run(2));
    audit(run(1), cause('error'), { at: '2026-06-14T10:00:00.000Z' });
    audit(run(1), cause('error'), { at: '2026-06-14T12:00:00.000Z' });
    audit(run(2), cause('error'), { at: '2026-06-14T11:00:00.000Z' });
    audit(run(1), cause('limit_reached'), { at: '2026-06-13T10:00:00.000Z' });
    audit(run(2), cause('needs_input'));
    audit(run(2), cause('interrupted'));
    audit(run(2), cause('stop', { stopReason: 'terminal', detail: 'terminal' }));
    audit(run(1), null, { at: '2026-06-12T10:00:00.000Z' });
    const row = (kind, resumes, runs, lastResumedAt) => ({ kind, windowDays: 14, resumes, runs, lastResumedAt });
    expect(service.list({ days: 14 })).toEqual([
      row('error', 3, 2, '2026-06-14T12:00:00.000Z'),
      row('limit_reached', 1, 1, '2026-06-13T10:00:00.000Z'),
      row('needs_input', 1, 1, '2026-06-14T10:00:00.000Z'),
      row('interrupted', 1, 1, '2026-06-14T10:00:00.000Z'),
      row('stop', 1, 1, '2026-06-14T10:00:00.000Z'),
      row('unrecorded', 1, 1, '2026-06-12T10:00:00.000Z'),
    ]);
  });

  it('has a row for every cause when nothing was resumed', () => {
    const { service } = setup();
    expect(RESUME_CAUSE_ROWS).toEqual(['error', 'limit_reached', 'needs_input', 'interrupted', 'stop', 'unrecorded']);
    expect(service.list({ days: 1 })).toEqual(RESUME_CAUSE_ROWS.map(kind =>
      ({ kind, windowDays: 1, resumes: 0, runs: 0, lastResumedAt: null })));
  });

  it('counts only resume rows of work runs', () => {
    const { addRun, audit, counts } = setup();
    addRun(run(1));
    addRun(run(2), 'eval');
    audit(run(1), 'The prompt is too long.', { kind: 'error' });
    audit(run(1), null, { kind: 'terminal_reopened' });
    audit(run(1), cause('error'));
    audit(run(2), cause('error'));
    expect(counts({ days: 14 })).toEqual({ error: 1, limit_reached: 0, needs_input: 0, interrupted: 0, stop: 0, unrecorded: 0 });
  });

  it('starts the window exactly the given days back', () => {
    const { addRun, audit, counts } = setup();
    addRun(run(1));
    audit(run(1), cause('error'), { at: '2026-06-14T12:00:00.000Z' });
    audit(run(1), cause('error'), { at: '2026-06-14T11:59:59.999Z' });
    expect(counts({ days: 1 }).error).toBe(1);
    expect(counts({ days: 2 }).error).toBe(2);
  });

  it.each([
    ['all', 'tomorrow', '2026-06-16T12:00:00.000Z', false],
    ['all', 'now', '2026-06-15T12:00:00.000Z', true],
    ['all', 'a millisecond ago', '2026-06-15T11:59:59.999Z', true],
    ['all', 'in a millisecond', '2026-06-15T12:00:00.001Z', false],
    ['error', 'tomorrow', '2026-06-16T12:00:00.000Z', false],
    ['error', 'now', '2026-06-15T12:00:00.000Z', true],
  ])('ends the window at the clock: %s causes, resumed %s', (scope, _when, at, counted) => {
    const { addRun, audit, service } = setup();
    addRun(run(1));
    audit(run(1), cause('error'), { at });
    const rows = service.list(scope === 'all' ? { days: 14 } : { days: 14, kind: scope });
    expect(rows.find(row => row.kind === 'error')).toEqual({
      kind: 'error', windowDays: 14, resumes: counted ? 1 : 0, runs: counted ? 1 : 0, lastResumedAt: counted ? at : null,
    });
  });

  it('leaves a later resume out of the counts, the runs and the last time', () => {
    const { addRun, audit, service } = setup();
    addRun(run(1));
    addRun(run(2));
    audit(run(1), cause('error'), { at: '2026-06-14T10:00:00.000Z' });
    audit(run(2), cause('error'), { at: '2026-06-16T12:00:00.000Z' });
    expect(service.list({ days: 14, kind: 'error' })).toEqual([
      { kind: 'error', windowDays: 14, resumes: 1, runs: 1, lastResumedAt: '2026-06-14T10:00:00.000Z' },
    ]);
  });

  // NOW is noon UTC on 15 June, so 14 days start at noon UTC on 1 June.
  describe('resume.window.instants', () => {
    it.each([
      ['noon in UTC', '2026-06-15T12:00:00.000Z', true],
      ['noon without fractions', '2026-06-15T12:00:00Z', true],
      ['an hour ahead behind a negative offset', '2026-06-15T11:00:00.000-02:00', false],
      ['an hour ago behind a positive offset', '2026-06-15T13:00:00.000+02:00', true],
      ['an hour before the start behind a positive offset', '2026-06-01T13:00:00.000+02:00', false],
      ['exactly the start behind a negative offset', '2026-06-01T11:00:00.000-01:00', true],
      ['the start without fractions', '2026-06-01T12:00:00Z', true],
    ])('counts by the instant, not the spelling: %s', (_which, at, counted) => {
      const { addRun, audit, service } = setup();
      addRun(run(1));
      audit(run(1), cause('error'), { at });
      const expected = { kind: 'error', windowDays: 14, resumes: counted ? 1 : 0, runs: counted ? 1 : 0, lastResumedAt: counted ? at : null };
      expect(service.list({ days: 14, kind: 'error' })).toEqual([expected]);
      expect(service.list({ days: 14 }).find(row => row.kind === 'error')).toEqual(expected);
    });

    it('counts the resumes and the distinct runs over every spelling at once', () => {
      const { addRun, audit, service } = setup();
      addRun(run(1));
      addRun(run(2));
      audit(run(1), cause('error'), { at: '2026-06-01T11:00:00.000-01:00' });
      audit(run(1), cause('error'), { at: '2026-06-15T13:00:00.000+02:00' });
      audit(run(2), cause('error'), { at: '2026-06-15T12:00:00Z' });
      audit(run(2), cause('error'), { at: '2026-06-15T11:00:00.000-02:00' });
      expect(service.list({ days: 14, kind: 'error' })).toEqual([
        { kind: 'error', windowDays: 14, resumes: 3, runs: 2, lastResumedAt: '2026-06-15T12:00:00Z' },
      ]);
    });
  });

  it('resume.window.latest gives the latest instant as it was stored, whatever its offset', () => {
    const { addRun, audit, service } = setup();
    addRun(run(1));
    const error = () => service.list({ days: 14, kind: 'error' })[0];
    audit(run(1), cause('error'), { at: '2026-06-15T10:00:00.000Z' });
    expect(error()).toMatchObject({ resumes: 1, runs: 1, lastResumedAt: '2026-06-15T10:00:00.000Z' });
    audit(run(1), cause('error'), { at: '2026-06-15T09:00:00.000-02:00' });
    expect(error()).toMatchObject({ resumes: 2, runs: 1, lastResumedAt: '2026-06-15T09:00:00.000-02:00' });
    expect(Date.parse(error().lastResumedAt)).toBe(Date.parse('2026-06-15T11:00:00.000Z'));
  });

  it('reads the clock once for both ends of the window', () => {
    const { db } = setup();
    const now = vi.fn(() => NOW);
    createResumeCauses(db, { now }).list({ days: 14 });
    expect(now).toHaveBeenCalledTimes(1);
  });

  it('gives one cause when asked for it, unrecorded too', () => {
    const { addRun, audit, service } = setup();
    addRun(run(1));
    audit(run(1), cause('stop'));
    audit(run(1), null);
    for (const kind of ['stop', 'unrecorded']) {
      expect(service.list({ days: 14, kind })).toEqual([expect.objectContaining({ kind, resumes: 1 })]);
    }
  });

  it('refuses a window outside 1 to 90 days and an unknown kind', () => {
    const { service } = setup();
    for (const days of [0, 91, 1.5, null, '14', undefined]) expect(() => service.list({ days })).toThrow(/days/);
    for (const kind of ['approve', '', null]) expect(() => service.list({ days: 14, kind })).toThrow(/kind/);
  });

  it('refuses to be built without a database or a clock', () => {
    expect(() => createResumeCauses(null)).toThrow(/database/);
    expect(() => createResumeCauses(new Database(':memory:'), { now: 5 })).toThrow(/now/);
  });

  it.each([
    ['runId', ['nope', null], /audit row 1 has an invalid runId/],
    ['detail', [run(1), 'not a cause'], /audit row 1 has an invalid detail/],
  ])('fails loudly on a stored row with an invalid %s, without quoting it', (_field, args, message) => {
    const { addRun, audit, service } = setup();
    addRun(args[0]);
    audit(...args);
    let failure;
    try { service.list({ days: 14 }); } catch (error) { failure = error; }
    expect(failure?.message).toMatch(message);
    expect(failure.message).not.toContain('not a cause');
  });

  describe('resume.window.unreadable', () => {
    const list = (at, detail = cause('error'), purpose = 'work') => {
      const { addRun, audit, service } = setup();
      addRun(run(1), purpose);
      audit(run(1), detail, { at });
      return () => service.list({ days: 14, kind: 'error' })[0].resumes;
    };

    // SQLite reads the first three as times; the audit does not.
    it.each(['12:00:00', 'now', '2451545', 'yesterday', ''])('refuses the stored time %j by its row, without quoting it', at => {
      expect(list(at)).toThrow(/^resume causes: audit row 1 has an invalid createdAt$/);
    });

    it('counts a readable time', () => {
      expect(list('2026-06-15T12:00:00.000Z')()).toBe(1);
    });

    it('does not read the times of eval runs', () => {
      expect(list('now', cause('error'), 'eval')()).toBe(0);
    });

    it('checks the detail of the rows in the window only', () => {
      expect(list('2026-06-15T12:00:00.000Z', 'not a cause')).toThrow(/audit row 1 has an invalid detail/);
      expect(list('2026-06-01T11:59:59.999Z', 'not a cause')()).toBe(0);
      expect(list('2026-06-15T12:00:00.001Z', 'not a cause')()).toBe(0);
    });
  });
});
