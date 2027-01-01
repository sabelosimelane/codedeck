import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createWorkflowStore } from '../pipelines/workflow-store.js';
import { createTemplateStore } from '../pipelines/library-store.js';
import { renameRoleEverywhere } from '../pipelines/role-migration.js';
import { buildPackage, validatePackage } from '../../shared/workflow-package.mjs';
import { definitionHash } from '../../shared/workflow-changes.mjs';

const databases = [];
afterEach(() => databases.splice(0).forEach(db => db.close()));
function open() {
  const db = new Database(':memory:');
  databases.push(db);
  return db;
}
const step = (name, role, repeat) => ({ name, role, prompt: 'do {input}', repeat, readOnly: false, approval: false, askOwner: false });
const paced = (name = 'Develop') => [step(name, 'Developer', { mode: 'until_complete', max: 3 }), step('Test', 'Tester', { mode: 'loop_back', to: name, max: 5 })];
const eachPhase = () => [step('Develop', 'Developer', { mode: 'once' }), step('Test', 'Tester', { mode: 'loop_back', to: 'Develop', max: 5, roundsPerPhase: 2 })];
const noChecks = () => [step('Develop', 'Developer', { mode: 'once' })];
const body = (nodes, extra = {}) => ({ name: 'Feature', agentsDecide: false, nodes, ...extra });
const five = { everyPhases: 5, verifyRepairs: false };

describe.each([
  ['a workflow', createWorkflowStore], ['a saved template', createTemplateStore],
])('the check settings of %s', (_label, createStore) => {
  it('keeps what was saved, and has no such field when nothing was', () => {
    const store = createStore(open());
    expect(store.create(body(paced(), { checks: five })).checks).toEqual(five);
    const plain = store.create(body(paced(), { name: 'Plain' }));
    expect(Object.hasOwn(plain, 'checks')).toBe(false);
    expect(Object.hasOwn(store.create(body(paced(), { name: 'Cleared', checks: null })), 'checks')).toBe(false);
  });

  it('keeps saved values when an update leaves them out, replaces them, and removes them on null', () => {
    const store = createStore(open());
    const { id } = store.create(body(paced(), { checks: five }));
    expect(store.update(id, body(paced(), { revision: 1 })).checks).toEqual(five);
    expect(store.update(id, body(paced(), { revision: 2, checks: { everyPhases: 1, verifyRepairs: true } })).checks).toEqual({ everyPhases: 1, verifyRepairs: true });
    expect(Object.hasOwn(store.update(id, body(paced(), { revision: 3, checks: null })), 'checks')).toBe(false);
  });

  it('keeps only what still fits when an update that leaves them out changes the steps', () => {
    const store = createStore(open());
    const { id } = store.create(body(paced(), { checks: five }));
    expect(store.update(id, body(eachPhase(), { revision: 1 })).checks).toEqual({ verifyRepairs: false });
    expect(store.update(id, body(paced(), { revision: 2 })).checks).toEqual({ everyPhases: 3, verifyRepairs: false });
    expect(Object.hasOwn(store.update(id, body(noChecks(), { revision: 3 })), 'checks')).toBe(false);
    expect(store.list()).toHaveLength(1);
  });

  it('refuses settings that do not fit, and changes nothing', () => {
    const store = createStore(open());
    expect(() => store.create(body(noChecks(), { checks: five }))).toThrow(/checks/);
    const { id } = store.create(body(paced(), { checks: five }));
    expect(() => store.update(id, body(paced(), { revision: 1, checks: { everyPhases: 21, verifyRepairs: true } }))).toThrow(/checks\.everyPhases/);
    expect(store.get(id)).toMatchObject({ revision: 1, checks: five });
  });
});

describe('the checks column', () => {
  it('is added to an older database without touching a row', () => {
    const db = open();
    db.exec(`CREATE TABLE pipeline_workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL, nodes TEXT NOT NULL,
      revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    const id = 'd5207c2e-0000-4000-8000-000000000001';
    const stamp = '2026-11-13T10:00:00.000Z';
    db.prepare('INSERT INTO pipeline_workflows VALUES (?, ?, ?, ?, ?, ?)').run(id, 'Feature', JSON.stringify(paced()), 3, stamp, stamp);
    createWorkflowStore(db);
    const found = createWorkflowStore(db).get(id);
    expect(found).toMatchObject({ revision: 3, updatedAt: stamp });
    expect(Object.hasOwn(found, 'checks')).toBe(false);
    expect(db.prepare('SELECT checks FROM pipeline_workflows').get()).toEqual({ checks: null });
  });

  it.each([
    ['not json', 'checks'], ['null', 'checks'], ['[]', 'checks'], ['{}', 'checks.everyPhases'],
    ['{"everyPhases":0,"verifyRepairs":true}', 'checks.everyPhases'], ['{"everyPhases":21,"verifyRepairs":true}', 'checks.everyPhases'],
    ['{"everyPhases":"3","verifyRepairs":true}', 'checks.everyPhases'], ['{"everyPhases":3}', 'checks.verifyRepairs'],
    ['{"everyPhases":3,"verifyRepairs":1}', 'checks.verifyRepairs'], ['{"everyPhases":3,"verifyRepairs":true,"x":1}', 'checks.x'],
  ])('names the row and field of a stored %s', (stored, field) => {
    const db = open();
    const store = createWorkflowStore(db);
    const { id } = store.create(body(paced()));
    db.prepare('UPDATE pipeline_workflows SET checks = ? WHERE id = ?').run(stored, id);
    expect(() => store.get(id)).toThrow(`pipeline_workflows row ${id} field ${field}: `);
  });
});

describe('what copies a workflow', () => {
  it('carries checks in a package only when they are set', () => {
    const store = createWorkflowStore(open());
    const set = buildPackage(store.create(body(paced(), { checks: five })));
    expect(set.workflow.checks).toEqual(five);
    expect(validatePackage(set)).toEqual([]);
    expect(validatePackage({ ...set, workflow: { ...set.workflow, checks: { ...five, everyPhases: 0 } } }).map(error => error.field)).toEqual(['workflow.checks.everyPhases']);
    expect(Object.hasOwn(buildPackage(store.create(body(paced(), { name: 'Plain' }))).workflow, 'checks')).toBe(false);
  });

  it('counts them as part of a definition, and leaves the hash of one without them alone', () => {
    const plain = definitionHash(body(paced()));
    expect(definitionHash(body(paced(), { checks: null }))).toBe(plain);
    expect(definitionHash(body(paced(), { checks: five }))).not.toBe(plain);
    expect(definitionHash(body(paced(), { checks: { verifyRepairs: false, everyPhases: 5 } }))).toBe(definitionHash(body(paced(), { checks: five })));
  });

  it('keeps them through the update of a built-in that ships them, and never overwrites the owner\'s', () => {
    const store = createWorkflowStore(open());
    const shipped = (version, checks) => ({ id: 'sample', version, name: 'Sample', kind: 'build', description: '', agentsDecide: false, progressFile: null, nodes: paced(), checks });
    const base = shipped(1, five);
    const source = { kind: 'builtin', id: 'sample', version: 1, base: { name: 'Sample', kind: 'build', description: '', agentsDecide: false, progressFile: null, nodes: paced(), checks: five } };
    const { id } = store.create({ ...source.base }, { source });
    expect(base.checks).toEqual(five);
    store.applyBuiltinUpdates({ templates: [shipped(2, { everyPhases: 2, verifyRepairs: true })], log: () => {} });
    expect(store.get(id).checks).toEqual({ everyPhases: 2, verifyRepairs: true });
    const mine = store.update(id, { ...source.base, revision: store.get(id).revision, checks: { everyPhases: 9, verifyRepairs: true } });
    store.applyBuiltinUpdates({ templates: [shipped(3, five)], log: () => {} });
    expect(store.get(id)).toMatchObject({ revision: mine.revision, checks: { everyPhases: 9, verifyRepairs: true } });
  });

  it('refits them when a role is renamed and the step is no longer a Develop step', () => {
    const db = open();
    const workflows = createWorkflowStore(db);
    const templates = createTemplateStore(db);
    const named = workflows.create(body(paced(), { checks: five }));
    const byRole = workflows.create(body(paced('Fix'), { name: 'Fixes', checks: five }));
    const template = templates.create(body(paced('Fix'), { checks: five }));
    renameRoleEverywhere(db, 'Developer', 'Builder');
    expect(workflows.get(named.id).checks).toEqual(five);
    expect(Object.hasOwn(workflows.get(byRole.id), 'checks')).toBe(false);
    expect(Object.hasOwn(templates.get(template.id), 'checks')).toBe(false);
  });
});
