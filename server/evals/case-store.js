/**
 * Eval cases (`eval_cases`): one step of real work with a known answer (Spec §4.1).
 * The row holds the manifest; the case's files live beside the database under
 * `~/.codedeck/evals/cases/<id>/` and are built by `server/evals/case-files.js`.
 */

import { randomUUID } from 'node:crypto';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { CASE_KINDS, CASE_STATES, validateManifest, validateValidationRecord } from '../../shared/eval-cases.mjs';

export const EVAL_CASE_STATES = CASE_STATES;

const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isCaseId = (value) => typeof value === 'string' && UUID_V4.test(value);

function rowError(id, field, message) {
  throw new Error(`eval_cases row ${id ?? 'unknown'} field ${field}: ${message}`);
}

function storeError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function isIso(value) {
  return typeof value === 'string' && ISO_STAMP.test(value) && !Number.isNaN(Date.parse(value));
}

function hydrate(row) {
  const id = row.id;
  if (!isCaseId(id)) rowError(id, 'id', 'must be a UUID v4');
  if (typeof row.name !== 'string' || row.name.length < 1 || row.name.length > 80) rowError(id, 'name', 'must be 1–80 characters');
  if (typeof row.role !== 'string' || row.role.length < 1 || row.role.length > 32) rowError(id, 'role', 'must be 1–32 characters');
  if (!CASE_KINDS.includes(row.kind)) rowError(id, 'kind', `must be one of ${CASE_KINDS.join(', ')}`);
  if (typeof row.project !== 'string' || row.project.length === 0) rowError(id, 'project', 'must be a project name');
  if (typeof row.repository !== 'string' || row.repository.length === 0) rowError(id, 'repository', 'must be a repository name');
  if (!CASE_STATES.includes(row.state)) rowError(id, 'state', `must be one of ${CASE_STATES.join(', ')}`);
  if (!Number.isInteger(row.revision) || row.revision < 1) rowError(id, 'revision', 'must be an integer ≥ 1');
  let manifest;
  try {
    manifest = validateManifest(JSON.parse(row.manifest));
  } catch {
    rowError(id, 'manifest', 'must be a sound manifest');
  }
  let validation = null;
  if (row.validation !== null && row.validation !== undefined) {
    try {
      validation = validateValidationRecord(JSON.parse(row.validation));
    } catch {
      rowError(id, 'validation', 'must be a sound validation or null');
    }
  }
  if (!isIso(row.created_at)) rowError(id, 'created_at', 'must be an ISO-8601 timestamp');
  if (!isIso(row.updated_at)) rowError(id, 'updated_at', 'must be an ISO-8601 timestamp');
  return {
    id,
    name: row.name,
    role: row.role,
    kind: row.kind,
    project: row.project,
    repository: row.repository,
    state: row.state,
    revision: row.revision,
    manifest,
    validation,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS eval_cases (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    kind TEXT NOT NULL,
    project TEXT NOT NULL,
    repository TEXT NOT NULL,
    state TEXT NOT NULL,
    revision INTEGER NOT NULL,
    manifest TEXT NOT NULL,
    validation TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS eval_cases_role_name ON eval_cases (role COLLATE NOCASE, name COLLATE NOCASE);
`;

export function createEvalCaseStore(db, { now = () => new Date().toISOString(), newId = randomUUID } = {}) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') throw new Error('evals: a database handle is required');
  if (typeof now !== 'function') throw new Error('evals: now must be a function');
  if (typeof newId !== 'function') throw new Error('evals: newId must be a function');
  db.exec(SCHEMA);

  const read = db.prepare('SELECT * FROM eval_cases WHERE id = ?');
  const readAll = db.prepare('SELECT * FROM eval_cases ORDER BY updated_at DESC, id DESC');
  const insert = db.prepare(`
    INSERT INTO eval_cases (id, name, role, kind, project, repository, state, revision, manifest, validation, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'draft', 1, ?, NULL, ?, ?)
  `);
  const rename = db.prepare('UPDATE eval_cases SET name = ?, updated_at = ? WHERE id = ? AND revision = ?');
  const replaceManifest = db.prepare(`
    UPDATE eval_cases SET name = ?, manifest = ?, validation = NULL, state = 'draft', revision = revision + 1, updated_at = ?
    WHERE id = ? AND revision = ?
  `);
  const writeState = db.prepare('UPDATE eval_cases SET state = ?, updated_at = ? WHERE id = ? AND revision = ?');
  const writeValidation = db.prepare('UPDATE eval_cases SET validation = ?, state = ?, updated_at = ? WHERE id = ? AND revision = ?');
  const removeStmt = db.prepare('DELETE FROM eval_cases WHERE id = ?');

  const get = (id) => {
    if (!isUuid(id)) throw new Error(`eval_cases row ${id}: not found`);
    const row = read.get(id);
    return row ? hydrate(row) : null;
  };

  const requireCase = (id) => {
    const found = get(id);
    if (!found) throw storeError(404, `eval_cases row ${id}: not found`);
    return found;
  };

  const conflict = (error, message) => {
    if (error && (error.code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/i.test(error.message))) {
      throw storeError(409, message);
    }
    throw error;
  };

  return {
    get,
    list() {
      return readAll.all().map(hydrate);
    },
    create({ id, name, role, kind, project, repository, manifest }) {
      const parsed = validateManifest(manifest);
      if (id === undefined) id = newId();
      if (!isCaseId(id)) throw new Error('evals: a case id must be a UUID v4');
      const stamp = now();
      try {
        insert.run(id, name, role, kind, project, repository, JSON.stringify(parsed), stamp, stamp);
      } catch (error) {
        conflict(error, `eval_cases: a case named ${name} already exists for role ${role}`);
      }
      return requireCase(id);
    },
    /**
     * A changed commit, path, patch, note, prompt, check or tick raises the revision,
     * clears the validation and returns the case to draft; a new name alone changes
     * nothing else (Spec §5.2, §8.1). `filesChanged` carries a change to a patch or
     * note's text, which the manifest records only by presence and size.
     */
    update(id, { name, manifest, revision, filesChanged } = {}) {
      const current = requireCase(id);
      if (!Number.isInteger(revision) || revision < 1 || current.revision !== revision) {
        throw storeError(409, `eval_cases row ${id}: revision conflict`);
      }
      if (filesChanged !== undefined && typeof filesChanged !== 'boolean') throw new Error('evals: filesChanged must be true or false');
      const parsed = validateManifest(manifest);
      const changed = filesChanged === true || JSON.stringify(parsed) !== JSON.stringify(current.manifest);
      try {
        if (!changed) {
          if (rename.run(name, now(), id, revision).changes !== 1) throw storeError(409, `eval_cases row ${id}: revision conflict`);
        } else if (replaceManifest.run(name, JSON.stringify(parsed), now(), id, revision).changes !== 1) {
          throw storeError(409, `eval_cases row ${id}: revision conflict`);
        }
      } catch (error) {
        conflict(error, `eval_cases: a case named ${name} already exists for role ${current.role}`);
      }
      return requireCase(id);
    },
    setValidation(id, { validation, revision } = {}) {
      const current = requireCase(id);
      if (!Number.isInteger(revision) || revision < 1 || current.revision !== revision) {
        throw storeError(409, `eval_cases row ${id}: revision conflict`);
      }
      const parsed = validateValidationRecord(validation);
      if (parsed.revision !== current.revision) throw storeError(409, `eval_cases row ${id}: validation is for another revision`);
      if (writeValidation.run(JSON.stringify(parsed), parsed.passed ? 'ready' : 'draft', now(), id, revision).changes !== 1) {
        throw storeError(409, `eval_cases row ${id}: revision conflict`);
      }
      return requireCase(id);
    },
    setState(id, { state, revision } = {}) {
      const current = requireCase(id);
      if (!Number.isInteger(revision) || revision < 1 || current.revision !== revision) {
        throw storeError(409, `eval_cases row ${id}: revision conflict`);
      }
      const allowed = (current.state === 'draft' && state === 'retired')
        || (current.state === 'ready' && state === 'retired')
        || (current.state === 'retired' && state === 'draft')
        || (current.state === state && (state === 'draft' || state === 'retired'));
      if (!allowed) throw storeError(409, `eval_cases row ${id}: cannot transition from ${current.state} to ${state}`);
      if (writeState.run(state, now(), id, revision).changes !== 1) throw storeError(409, `eval_cases row ${id}: revision conflict`);
      return requireCase(id);
    },
    remove(id) {
      requireCase(id);
      removeStmt.run(id);
    },
  };
}
