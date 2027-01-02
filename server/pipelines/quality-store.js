import { createNoteStore } from './note-store.js';
import { createObjectiveJournal, NOT_OBJECTIVE } from './objective-journal.js';
import { validateClosure } from '../../shared/closure-evidence.mjs';
import { validateTestProof } from './test-proof.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { validateReviewEventBody } from './review-scope.js';

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const ACTOR_RE = /^(?:owner|server|agent:[A-Za-z][A-Za-z0-9 _-]{0,31})$/;

export const QUALITY_EVENT_KINDS = new Set([
  'scope',
  'dependency',
  'plan_capture',
  'initial_review',
  'initial_test',
  'reconciliation',
  'check',
  'finding',
  'disposition',
  'closure',
  'assessment',
]);

const OWNER_ONLY_KINDS = new Set(['disposition']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidIso(value) {
  return typeof value === 'string' && ISO_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value));
}

function makeError(message, status = 400, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

function validateJsonObject(value, field) {
  if (!isPlainObject(value) || Object.keys(value).length === 0) {
    throw makeError(`${field}: expected a non-empty JSON object`, 400, { field });
  }
  let encoded;
  try {
    encoded = JSON.stringify(value);
    if (!encoded || encoded.length > 512 * 1024) {
      throw makeError(`${field}: exceeds maximum JSON size`, 400, { field });
    }
    if (!isDeepStrictEqual(JSON.parse(encoded), value)) {
      throw makeError(`${field}: expected lossless JSON`, 400, { field });
    }
  } catch (err) {
    if (err.status) throw err;
    throw makeError(`${field}: cannot encode as JSON`, 400, { field });
  }
  return encoded;
}

function parseJsonBody(row, addIssue) {
  try {
    const body = JSON.parse(row.body);
    if (!isPlainObject(body)) {
      addIssue('body', 'Body must be a JSON object');
      return null;
    }
    return body;
  } catch {
    addIssue('body', 'Malformed JSON body');
    return null;
  }
}

function parseSnapshotRow(row) {
  const issues = [];
  const addIssue = (field, message) => issues.push({ table: 'quality_snapshots', recordId: String(row.id), field, message });
  if (!isUuid(row.id)) addIssue('id', 'Invalid UUID');
  if (!isUuid(row.run_id)) addIssue('run_id', 'Invalid run UUID');
  if (!Number.isInteger(row.ordinal) || row.ordinal < 1) addIssue('ordinal', 'Invalid ordinal');
  if (typeof row.digest !== 'string' || !SHA256_RE.test(row.digest)) addIssue('digest', 'Invalid SHA-256 digest');
  if (!isValidIso(row.created_at)) addIssue('created_at', 'Invalid timestamp');
  const body = parseJsonBody(row, addIssue);

  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    record: {
      id: row.id,
      runId: row.run_id,
      ordinal: row.ordinal,
      digest: row.digest,
      body,
      createdAt: row.created_at,
    },
  };
}

// Earlier checks contain no structured claim. Keep them readable without upgrading their evidence.
function validateCheck(kind, body, actor, snapshotDigest) {
  if (kind !== 'initial_test' && (kind !== 'check' || (!Object.hasOwn(body, 'proof') && !Object.hasOwn(body, 'protocol')))) return;
  const artifact = typeof body.proof?.evidence === 'string' && body.proof.evidence.startsWith('.codedeck/');
  if (artifact && (typeof body.evidenceDigest !== 'string' || !SHA256_RE.test(body.evidenceDigest)))
    throw new TypeError('PROOF invalid evidence digest');
  if (body.protocol !== 'test-v1' || Object.keys(body).length !== (artifact ? 10 : 9) || !actor?.startsWith('agent:')) {
    throw new TypeError('PROOF expected a test-v1 agent check');
  }
  for (const field of ['stepIndex', 'attempt', 'pass']) {
    if (!Number.isSafeInteger(body[field]) || body[field] < (field === 'stepIndex' ? 0 : 1)) {
      throw new TypeError('PROOF invalid ' + field);
    }
  }
  if (typeof body.candidateDigest !== 'string' || !SHA256_RE.test(body.candidateDigest) ||
      typeof body.snapshotDigest !== 'string' || !SHA256_RE.test(body.snapshotDigest) || body.snapshotDigest !== snapshotDigest) {
    throw new TypeError('PROOF invalid candidate or snapshot digest');
  }
  const proof = validateTestProof(body.proof);
  if (proof.checkId !== body.checkId || proof.outcome !== body.outcome) throw new TypeError('PROOF inconsistent check or outcome');
}

function validateClosureEvent(kind, body, actor) {
  if (kind !== 'closure') return;
  if (actor !== 'server') throw new TypeError('Invalid closure actor, expected server');
  validateClosure(body);
}

function parseEventRow(row) {
  const issues = [];
  const addIssue = (field, message) => issues.push({ table: 'quality_events', recordId: String(row.id), field, message });
  if (!isUuid(row.id)) addIssue('id', 'Invalid UUID');
  if (!isUuid(row.run_id)) addIssue('run_id', 'Invalid run UUID');
  if (!isUuid(row.snapshot_id)) addIssue('snapshot_id', 'Invalid snapshot UUID');
  if (!Number.isInteger(row.seq) || row.seq < 1) addIssue('seq', 'Invalid sequence');
  if (!QUALITY_EVENT_KINDS.has(row.kind)) addIssue('kind', 'Unknown event kind');
  if (typeof row.actor !== 'string' || !ACTOR_RE.test(row.actor)) addIssue('actor', 'Invalid actor');
  else if (OWNER_ONLY_KINDS.has(row.kind) && row.actor !== 'owner') addIssue('actor', 'Owner-only event kind has non-owner actor');
  if (typeof row.dedupe_key !== 'string' || !row.dedupe_key.trim() || row.dedupe_key.length > 256) addIssue('dedupe_key', 'Invalid dedupe_key');
  if (!isValidIso(row.created_at)) addIssue('created_at', 'Invalid timestamp');
  const body = parseJsonBody(row, addIssue);
  if (body !== null && QUALITY_EVENT_KINDS.has(row.kind)) {
    try {
      validateReviewEventBody(row.kind, body);
      validateClosureEvent(row.kind, body, row.actor);
      validateCheck(row.kind, body, row.actor, row.snapshot_digest);
    }
    catch (err) { addIssue('body', err.message); }
  }

  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    record: {
      id: row.id,
      runId: row.run_id,
      snapshotId: row.snapshot_id,
      seq: row.seq,
      kind: row.kind,
      actor: row.actor,
      dedupeKey: row.dedupe_key,
      body,
      createdAt: row.created_at,
    },
  };
}

export function createQualityStore(db, { now = () => new Date().toISOString() } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS quality_snapshots (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL CHECK (ordinal > 0),
      digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
      body TEXT NOT NULL CHECK (json_valid(body) AND json_type(body) = 'object'),
      created_at TEXT NOT NULL,
      UNIQUE (run_id, ordinal)
    );
    CREATE TRIGGER IF NOT EXISTS quality_snapshots_no_update BEFORE UPDATE ON quality_snapshots
      BEGIN SELECT RAISE(ABORT, 'Quality snapshots are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS quality_snapshots_no_delete BEFORE DELETE ON quality_snapshots
      WHEN EXISTS (SELECT 1 FROM pipeline_runs WHERE id = OLD.run_id)
      BEGIN SELECT RAISE(ABORT, 'Quality snapshots are immutable'); END;

    CREATE TABLE IF NOT EXISTS quality_events (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
      snapshot_id TEXT NOT NULL REFERENCES quality_snapshots(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL CHECK (seq > 0),
      kind TEXT NOT NULL,
      actor TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (run_id, seq),
      UNIQUE (run_id, dedupe_key)
    );
    CREATE TRIGGER IF NOT EXISTS quality_events_no_update BEFORE UPDATE ON quality_events
      BEGIN SELECT RAISE(ABORT, 'quality_events is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS quality_events_no_delete BEFORE DELETE ON quality_events
      WHEN EXISTS (SELECT 1 FROM pipeline_runs WHERE id = OLD.run_id)
      BEGIN SELECT RAISE(ABORT, 'quality_events is immutable'); END;
    CREATE INDEX IF NOT EXISTS idx_quality_events_kind_dedupe ON quality_events(kind, dedupe_key);
    CREATE INDEX IF NOT EXISTS idx_quality_events_run_kind_seq ON quality_events(run_id, kind, seq);
    CREATE INDEX IF NOT EXISTS idx_quality_events_recovery_rule ON quality_events(json_extract(body, '$.boardId'), json_extract(body, '$.subject')) WHERE kind = 'recovery';
  `);

  const selectSnapshots = db.prepare('SELECT * FROM quality_snapshots WHERE run_id = ? ORDER BY ordinal ASC');
  const selectLatestSnapshot = db.prepare('SELECT * FROM quality_snapshots WHERE run_id = ? ORDER BY ordinal DESC LIMIT 1');
  const selectSnapshotById = db.prepare('SELECT * FROM quality_snapshots WHERE id = ?');
  const maxOrdinalStmt = db.prepare('SELECT COALESCE(MAX(ordinal), 0) AS max_ordinal FROM quality_snapshots WHERE run_id = ?');
  const insertSnapshotStmt = db.prepare(`
    INSERT INTO quality_snapshots (id, run_id, ordinal, digest, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const eventQuery = `SELECT e.*, s.digest AS snapshot_digest FROM quality_events e
    LEFT JOIN quality_snapshots s ON s.id = e.snapshot_id AND s.run_id = e.run_id WHERE e.run_id = ? AND ${NOT_OBJECTIVE}`;
  const selectEvents = db.prepare(eventQuery + ' ORDER BY e.seq ASC');
  const selectLatestClosure = db.prepare(eventQuery + " AND e.kind = 'closure' ORDER BY e.seq DESC LIMIT 1");
  const selectEventByDedupe = db.prepare(eventQuery + ' AND e.dedupe_key = ?');
  const maxSeqStmt = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM quality_events WHERE run_id = ?');
  const insertEventStmt = db.prepare(`
    INSERT INTO quality_events (id, run_id, snapshot_id, seq, kind, actor, dedupe_key, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const objectives = createObjectiveJournal(db, { now });

  const appendSnapshotTx = db.transaction((runId, { digest, body }) => {
    if (!isUuid(runId)) throw makeError('runId must be a UUID', 400, { field: 'runId' });
    if (typeof digest !== 'string' || !SHA256_RE.test(digest)) {
      throw makeError('digest must be a SHA-256 hex string', 400, { field: 'digest' });
    }
    const encodedBody = validateJsonObject(body, 'body');
    const stamp = now();
    if (!isValidIso(stamp)) {
      throw makeError('createdAt must be an ISO-8601 timestamp', 500, { field: 'createdAt' });
    }
    const nextOrdinal = (maxOrdinalStmt.get(runId)?.max_ordinal ?? 0) + 1;
    const id = randomUUID();
    insertSnapshotStmt.run(id, runId, nextOrdinal, digest, encodedBody, stamp);
    objectives.recordScope(runId);
    return { id, runId, ordinal: nextOrdinal, digest, body: JSON.parse(encodedBody), createdAt: stamp };
  });

  const appendEventTx = db.transaction(({
    runId,
    snapshotId,
    kind,
    actor,
    dedupeKey,
    body,
    trustedOwner = false,
  }) => {
    if (!isUuid(runId)) throw makeError('runId must be a UUID', 400, { field: 'runId' });
    if (!isUuid(snapshotId)) throw makeError('snapshotId must be a UUID', 400, { field: 'snapshotId' });
    if (!QUALITY_EVENT_KINDS.has(kind)) throw makeError(`Unsupported event kind: ${kind}`, 400, { field: 'kind' });
    if (typeof actor !== 'string' || !ACTOR_RE.test(actor)) {
      throw makeError(`Invalid actor: ${actor}`, 400, { field: 'actor' });
    }
    if (actor === 'owner' && !trustedOwner) {
      throw makeError('Only authenticated owner actions may use actor=owner', 403, { field: 'actor' });
    }
    if (OWNER_ONLY_KINDS.has(kind) && (actor !== 'owner' || !trustedOwner)) {
      throw makeError(`Event kind ${kind} requires an authenticated owner actor`, 403, { field: 'actor' });
    }
    if (typeof dedupeKey !== 'string' || !dedupeKey.trim() || dedupeKey.length > 256) {
      throw makeError('dedupeKey must be a non-empty string up to 256 characters', 400, { field: 'dedupeKey' });
    }

    const encodedBody = validateJsonObject(body, 'body');
    const parsedBody = validateReviewEventBody(kind, JSON.parse(encodedBody));

    const snapRow = selectSnapshotById.get(snapshotId);
    if (!snapRow || snapRow.run_id !== runId) {
      throw makeError('snapshotId does not belong to this run', 400, { field: 'snapshotId' });
    }

    validateClosureEvent(kind, parsedBody, actor);
    validateCheck(kind, parsedBody, actor, snapRow.digest);
    const existingRow = selectEventByDedupe.get(runId, dedupeKey);
    if (existingRow) {
      const parsed = parseEventRow(existingRow);
      if (!parsed.ok) {
        throw makeError(`Corrupt existing event for dedupeKey ${dedupeKey}`, 500);
      }
      const prev = parsed.record;
      if (
        prev.snapshotId === snapshotId &&
        prev.kind === kind &&
        prev.actor === actor &&
        isDeepStrictEqual(prev.body, parsedBody)
      ) {
        return { replayed: true, event: prev };
      }
      throw makeError(`Conflicting replay for dedupeKey ${dedupeKey}`, 409, { field: 'dedupeKey' });
    }

    const stamp = now();
    if (!isValidIso(stamp)) {
      throw makeError('createdAt must be an ISO-8601 timestamp', 500, { field: 'createdAt' });
    }
    const seq = (maxSeqStmt.get(runId)?.max_seq ?? 0) + 1;
    const id = randomUUID();
    insertEventStmt.run(id, runId, snapshotId, seq, kind, actor, dedupeKey, encodedBody, stamp);
    return {
      replayed: false,
      event: { id, runId, snapshotId, seq, kind, actor, dedupeKey, body: parsedBody, createdAt: stamp },
    };
  });

  function readSnapshots(runId) {
    if (!isUuid(runId)) throw makeError('runId must be a UUID', 400, { field: 'runId' });
    const snapshots = [];
    const corruptRecords = [];
    for (const row of selectSnapshots.all(runId)) {
      const parsed = parseSnapshotRow(row);
      if (parsed.ok) snapshots.push(parsed.record);
      else corruptRecords.push(...parsed.issues);
    }
    return { snapshots, corruptRecords };
  }

  function readEvents(runId) {
    if (!isUuid(runId)) throw makeError('runId must be a UUID', 400, { field: 'runId' });
    const events = [];
    const corruptRecords = [];
    for (const row of selectEvents.all(runId)) {
      const parsed = parseEventRow(row);
      if (parsed.ok) events.push(parsed.record);
      else corruptRecords.push(...parsed.issues);
    }
    return { events, corruptRecords };
  }

  function readRunHistory(runId) {
    const s = readSnapshots(runId);
    const e = readEvents(runId);
    return {
      snapshots: s.snapshots,
      events: e.events,
      corruptRecords: [...s.corruptRecords, ...e.corruptRecords],
    };
  }

  return {
    objectives,
    appendSnapshot: appendSnapshotTx.immediate,
    appendEvent: appendEventTx.immediate,
    appendChecks: db.transaction(entries => {
      if (!Array.isArray(entries) || !entries.length || !['initial_test', 'check'].includes(entries[0]?.kind) || entries.some(e => e?.kind !== entries[0].kind || e.body?.protocol !== 'test-v1')) {
        throw new TypeError('PROOF expected a batch of test-v1 checks');
      }
      return entries.map(entry => appendEventTx(entry));
    }).immediate,
    readSnapshots,
    readEvents,
    readRunHistory,
    lastWritten: createNoteStore(db, { now }).lastWritten,

    latestSnapshot(runId) {
      if (!isUuid(runId)) throw makeError('runId must be a UUID', 400, { field: 'runId' });
      const row = selectLatestSnapshot.get(runId);
      if (!row) return null;
      const parsed = parseSnapshotRow(row);
      if (!parsed.ok) {
        const first = parsed.issues[0];
        throw makeError(`quality_snapshots row ${first.recordId} field ${first.field}: ${first.message}`, 500);
      }
      return parsed.record;
    },

    /** The run's last completion decision, or null: one row, because every run shown asks for it. */
    latestClosure(runId) {
      if (!isUuid(runId)) throw makeError('runId must be a UUID', 400, { field: 'runId' });
      const row = selectLatestClosure.get(runId);
      if (!row) return null;
      const parsed = parseEventRow(row);
      if (!parsed.ok) {
        const first = parsed.issues[0];
        throw makeError(`quality_events row ${first.recordId} field ${first.field}: ${first.message}`, 500);
      }
      return parsed.record;
    },

    listSnapshots(runId, { strict = false } = {}) {
      const { snapshots, corruptRecords } = readSnapshots(runId);
      if (strict && corruptRecords.length > 0) {
        const first = corruptRecords[0];
        throw makeError(`quality_snapshots row ${first.recordId} field ${first.field}: ${first.message}`, 500);
      }
      return snapshots;
    },

    listEvents(runId, { strict = false } = {}) {
      const { events, corruptRecords } = readEvents(runId);
      if (strict && corruptRecords.length > 0) {
        const first = corruptRecords[0];
        throw makeError(`quality_events row ${first.recordId} field ${first.field}: ${first.message}`, 500);
      }
      return events;
    },

    queryRecords({ runIds = [], filters = {}, page = 0, size = 20, sort = 'seq,asc' } = {}) {
      const [sortField, sortDir] = String(sort).split(',');
      if (!['seq', 'createdAt'].includes(sortField) || !['asc', 'desc'].includes(sortDir)) {
        throw makeError(`Invalid sort specification: ${sort}`, 400, { field: 'sort' });
      }

      const all = [];
      const corruptRecords = [];

      for (const runId of runIds) {
        if (!isUuid(runId)) continue;
        const { events, corruptRecords: evCorrupt } = readEvents(runId);
        corruptRecords.push(...evCorrupt);
        all.push(...events);
      }

      const filtered = all.filter((ev) => {
        if (filters.kind && ev.kind !== filters.kind) return false;
        if (filters.checkId && ev.body?.checkId !== filters.checkId && ev.body?.requirementId !== filters.checkId) {
          return false;
        }
        if (filters.status) {
          const evStatus = ev.body?.status ?? ev.body?.outcome ?? ev.body?.action ?? null;
          if (evStatus !== filters.status) return false;
        }
        return true;
      });

      const mult = sortDir === 'desc' ? -1 : 1;
      filtered.sort((a, b) => {
        let cmp = 0;
        if (sortField === 'seq') {
          cmp = a.seq - b.seq || a.createdAt.localeCompare(b.createdAt);
        } else {
          cmp = a.createdAt.localeCompare(b.createdAt) || a.seq - b.seq;
        }
        return cmp !== 0 ? cmp * mult : a.id.localeCompare(b.id) * mult;
      });

      const totalElements = filtered.length;
      const offset = page * size;
      return {
        data: filtered.slice(offset, offset + size),
        corruptRecords,
        page: {
          currentPage: page,
          size,
          totalElements,
          totalPages: Math.ceil(totalElements / size),
          hasNextPage: offset + size < totalElements,
        },
      };
    },
  };
}
