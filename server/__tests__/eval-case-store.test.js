import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createEvalCaseStore } from '../evals/case-store.js';
import { normalizeManifest, validateCreateBody } from '../../shared/eval-cases.mjs';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

const body = (overrides = {}) => ({
  name: 'Accounts page phase',
  role: 'Developer',
  kind: 'developer',
  project: 'shop',
  repository: 'api',
  sourceCommit: COMMIT_A,
  seed: null,
  seedCommitted: false,
  solution: { from: COMMIT_A, to: COMMIT_B },
  hidden: { commit: COMMIT_B, paths: [] },
  prompt: 'Build the phase.',
  readOnly: false,
  progressFile: null,
  notes: [],
  setup: false,
  checks: [{ id: 'c1', label: 'l', command: 'exit 1', patch: false, expect: 'pass', before: 'fail', required: true, timeoutSec: 60 }],
  checkPatches: {},
  ticks: [],
  signal: null,
  referenceSec: 60,
  timeLimitSec: 120,
  ...overrides,
});

const manifestOf = (overrides) => normalizeManifest(validateCreateBody(body(overrides)));

const databases = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));

function setup() {
  const db = new Database(':memory:');
  databases.push(db);
  let tick = 0;
  const store = createEvalCaseStore(db, { now: () => new Date(Date.UTC(2026, 10, 28, 10, 0, tick++)).toISOString() });
  return { db, store };
}

describe('createEvalCaseStore', () => {
  it('creates a draft case at revision 1 with no validation', () => {
    const { store } = setup();
    const created = store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    expect(created.state).toBe('draft');
    expect(created.revision).toBe(1);
    expect(created.validation).toBeNull();
    expect(created.manifest.checks).toHaveLength(1);
  });

  it('refuses a second case with the same name in the same role, case-insensitively', () => {
    const { store } = setup();
    store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    expect(() => store.create({ name: 'case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() }))
      .toThrow(/already exists|unique|conflict/i);
    expect(store.list()).toHaveLength(1);
  });

  it('allows the same name in another role', () => {
    const { store } = setup();
    store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    expect(() => store.create({ name: 'Case', role: 'Tester', kind: 'tester', project: 'shop', repository: 'api', manifest: manifestOf({ kind: 'tester', solution: null }) }))
      .not.toThrow();
  });

  it('gets a case back by id and returns null for an unknown id', () => {
    const { store } = setup();
    const created = store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    expect(store.get(created.id)).toEqual(created);
    expect(store.get('11111111-1111-4111-8111-111111111111')).toBeNull();
  });

  it('refuses every invalid row on read, naming the field and the id', () => {
    const { db, store } = setup();
    const created = store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    const id = created.id;
    const base = db.prepare('SELECT * FROM eval_cases WHERE id = ?').get(id);
    const corrupt = (patch) => {
      db.prepare('UPDATE eval_cases SET updated_at = updated_at').run();
      const row = { ...base, ...patch };
      const columns = Object.keys(row);
      db.prepare(`UPDATE eval_cases SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`)
        .run(...columns.map((column) => row[column]), id);
      expect(() => store.get(id)).toThrow(/field/);
      try {
        store.get(id);
      } catch (error) {
        expect(error.message).toMatch(/field/);
        expect(error.message).toContain(id);
      }
    };
    corrupt({ name: '' });
    corrupt({ role: 'x'.repeat(33) });
    corrupt({ kind: 'wizard' });
    corrupt({ state: 'baking' });
    corrupt({ revision: 0 });
    corrupt({ project: '' });
    corrupt({ repository: '' });
    corrupt({ manifest: 'not json' });
    corrupt({ manifest: JSON.stringify({}) });
    corrupt({ validation: 'not json' });
    corrupt({ created_at: 'yesterday' });
    const columns = Object.keys(base);
    db.prepare(`UPDATE eval_cases SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`)
      .run(...columns.map((column) => base[column]), id);
    db.prepare('UPDATE eval_cases SET validation = NULL WHERE id = ?').run(id);
    expect(store.get(id).validation).toBeNull();
  });

  it('bumps the revision, clears validation and returns to draft when the manifest changes', () => {
    const { store } = setup();
    const created = store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    store.setValidation(created.id, {
      validation: { revision: 1, at: new Date().toISOString(), passed: true, before: [], after: [], problems: [] },
      revision: 1,
    });
    expect(store.get(created.id).state).toBe('ready');
    const next = store.update(created.id, { name: 'Case', manifest: manifestOf({ prompt: 'Build it twice.' }), revision: 1 });
    expect(next.revision).toBe(2);
    expect(next.state).toBe('draft');
    expect(next.validation).toBeNull();
  });

  it('keeps revision, state and validation when only the name changes', () => {
    const { store } = setup();
    const created = store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    store.setValidation(created.id, {
      validation: { revision: 1, at: new Date().toISOString(), passed: true, before: [], after: [], problems: [] },
      revision: 1,
    });
    const next = store.update(created.id, { name: 'Renamed', manifest: manifestOf(), revision: 1 });
    expect(next.revision).toBe(1);
    expect(next.state).toBe('ready');
    expect(next.validation).not.toBeNull();
  });

  it('refuses a row whose id is a UUID but not a version 4 one', () => {
    const { db, store } = setup();
    const created = store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    const version1 = '11111111-1111-1111-8111-111111111111';
    db.prepare('UPDATE eval_cases SET id = ? WHERE id = ?').run(version1, created.id);
    expect(() => store.get(version1)).toThrow(/field id/);
    expect(() => store.get(version1)).toThrow(new RegExp(version1));
  });

  it('bumps the revision when only a stored file changed, though the manifest reads the same', () => {
    const { store } = setup();
    const created = store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    store.setValidation(created.id, {
      validation: { revision: 1, at: new Date().toISOString(), passed: true, before: [], after: [], problems: [] },
      revision: 1,
    });
    const next = store.update(created.id, { name: 'Case', manifest: manifestOf(), revision: 1, filesChanged: true });
    expect(next.revision).toBe(2);
    expect(next.state).toBe('draft');
    expect(next.validation).toBeNull();
  });

  it('refuses an update with a stale revision', () => {    const { store } = setup();
    const created = store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    expect(() => store.update(created.id, { name: 'Other', manifest: manifestOf(), revision: 7 })).toThrow(/revision conflict/);
  });

  it('retires from draft and ready, and restores to draft', () => {
    const { store } = setup();
    const created = store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    expect(store.setState(created.id, { state: 'retired', revision: 1 }).state).toBe('retired');
    expect(store.setState(created.id, { state: 'draft', revision: 1 }).state).toBe('draft');
    store.setValidation(created.id, {
      validation: { revision: 1, at: new Date().toISOString(), passed: true, before: [], after: [], problems: [] },
      revision: 1,
    });
    expect(store.setState(created.id, { state: 'retired', revision: 1 }).state).toBe('retired');
  });

  it('refuses an unknown state transition and a stale revision on setState', () => {
    const { store } = setup();
    const created = store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    expect(() => store.setState(created.id, { state: 'ready', revision: 1 })).toThrow(/transition|state/i);
    expect(() => store.setState(created.id, { state: 'retired', revision: 9 })).toThrow(/revision conflict/);
  });

  it('stores a failed validation and stays draft', () => {
    const { store } = setup();
    const created = store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    const validation = { revision: 1, at: new Date().toISOString(), passed: false, before: [], after: [], problems: ['The case cannot fail.'] };
    const next = store.setValidation(created.id, { validation, revision: 1 });
    expect(next.state).toBe('draft');
    expect(next.validation.problems).toEqual(['The case cannot fail.']);
  });

  it('removes a case', () => {
    const { store } = setup();
    const created = store.create({ name: 'Case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api', manifest: manifestOf() });
    store.remove(created.id);
    expect(store.get(created.id)).toBeNull();
    expect(store.list()).toHaveLength(0);
  });
});
