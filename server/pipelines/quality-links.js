import { openCheckIds } from '../../shared/closure-evidence.mjs';

import { redactReviewText } from '../cli-naming-client.js';
import { isDeepStrictEqual } from 'node:util';
import { linkErrors, validateLink } from '../../shared/quality-links.mjs';
import { isUuid } from '../../shared/pipeline-definitions.mjs';

const fail = (status, message, errors) => {
  throw Object.assign(new Error(message), { status, errors });
};
const conflict = (message) => fail(409, message);
const eligible = (run) => run && run.status === 'complete' && run.purpose === 'work';
const digest = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const date = (v) =>
  typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const targets = ['candidateDigest', 'checkId', 'severity', 'failure', 'phase', 'risk', 'cause', 'prevention'];
const same = (a, b, keys) => keys.every((k) => a[k] === b[k]);

// Only an exact prior head used as the later base proves ancestry without a new Git read.
export function matchOrigin(origin, source, original, current) {
  if (
    !eligible(origin) ||
    !eligible(source) ||
    origin.project !== source.project ||
    origin.id === source.id ||
    !date(origin.finishedAt) ||
    !date(source.finishedAt) ||
    origin.finishedAt >= source.finishedAt ||
    origin.definition.closureCapability !== 'delivery-v1'
  )
    return null;
  const refs = source.input.match(/[a-f0-9-]{36}/gi) ?? [];
  if (refs.includes(origin.id)) return 'Explicit run reference';
  if (isUuid(origin.taskId) && (origin.taskId === source.taskId || refs.includes(origin.taskId)))
    return 'Explicit task reference';
  if (!original?.complete || !current?.complete) return null;
  for (const repo of original.repositories) {
    if (!repo.complete || repo.inheritedUncommitted !== false || !/^[a-f0-9]{40}$/.test(repo.headCommit))
      continue;
    const later = current.repositories.find(
      (r) => r.complete && r.repository === repo.repository && r.baseCommit === repo.headCommit,
    );
    if (
      later &&
      repo.committedFiles.some((f) => later.committedFiles.some((change) => change.path === f.path))
    )
      return 'Original commit is the later base and the changed files overlap';
  }
  return null;
}

function committedChanges(history) {
  const final = history.snapshots.at(-1);
  const event = history.events.findLast((e) => e.kind === 'closure');
  if (
    history.corruptRecords.length ||
    !final ||
    !event ||
    event.snapshotId !== final.id ||
    event.body.stage !== 'completion' ||
    event.body.version !== 2 ||
    event.actor !== 'server'
  )
    return null;
  return {
    complete: true,
    repositories: event.body.ancestry.map((r) => ({
      repository: r.repository,
      baseCommit: r.baseCommit,
      headCommit: r.headCommit,
      complete: true,
      inheritedUncommitted: false,
      committedFiles: r.files.map((path) => ({ path })),
    })),
  };
}

function checkTransition(prior, body) {
  if ((prior?.revision ?? 0) !== body.expectedRevision) conflict('Finding link revision changed');
  const allowed = {
    propose: [undefined, 'rejected', 'retracted'],
    confirm: ['proposed'],
    reject: ['proposed'],
    retract: ['confirmed'],
  };
  if (!allowed[body.action].includes(prior?.status))
    conflict('Finding link action conflicts with its status');
  if (body.action !== 'propose' && !same(prior, body, targets))
    conflict('Finding details changed. Submit a revised proposal.');
}
function requireSafeText(record, status) {
  for (const field of ['reason', 'proof', 'checkId', ...targets.slice(3)]) {
    const value = record[field];
    if (typeof value === 'string' && redactReviewText(value) !== value)
      fail(status, 'Sensitive content in finding link', [{ field, message: 'Remove sensitive content' }]);
  }
}

function hydrate(row) {
  const body = JSON.parse(row.body);
  if (body?.version !== 1) throw new TypeError('Invalid quality link version');
  const { version, ...fields } = body;
  const record = validateLink({
    ...fields,
    id: row.id,
    revision: row.revision,
    status: row.status,
    createdAt: row.created_at,
  });
  if (
    row.origin_run !== record.originRun ||
    row.source_run !== record.sourceRun ||
    row.finding_key !== record.findingKey
  )
    throw new TypeError('Invalid quality link identity');
  requireSafeText(record, 500);
  return record;
}

export function createQualityLinks({ db, runs, now = () => new Date().toISOString(), onChange }) {
  db.exec(`CREATE TABLE IF NOT EXISTS quality_links(
 id TEXT PRIMARY KEY NOT NULL,origin_run TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
 source_run TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
 finding_key TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),status TEXT NOT NULL,
 body TEXT NOT NULL CHECK(json_valid(body)),created_at TEXT NOT NULL,
 CHECK(origin_run<>source_run), UNIQUE(origin_run,source_run,finding_key,revision));
 CREATE INDEX IF NOT EXISTS quality_links_source ON quality_links(source_run)`);
  const add = db.prepare(
    'INSERT INTO quality_links(id,origin_run,source_run,finding_key,revision,status,body,created_at) VALUES(?,?,?,?,?,?,?,?)',
  );
  const select = db.prepare('SELECT * FROM quality_links WHERE origin_run=? ORDER BY rowid');
  const previous = db.prepare('SELECT * FROM quality_links WHERE id=?');
  const all = db.prepare('SELECT * FROM quality_links ORDER BY rowid');
  function history() {
    return all
      .all()
      .map(hydrate)
      .filter((r) => {
        const a = runs.get(r.originRun),
          b = runs.get(r.sourceRun);
        return a && b && a.project === b.project && a.purpose === 'work' && b.purpose === 'work';
      });
  }
  function candidate(origin, source) {
    if (!eligible(origin) || !eligible(source) || origin.project !== source.project) return null;
    const journal = runs.quality.readRunHistory(origin.id);
    const { snapshots, events, corruptRecords } = journal;
    const last = events.findLast((e) => e.kind === 'closure');
    const final = snapshots.at(-1);
    if (
      !last ||
      !final ||
      last.snapshotId !== final.id ||
      corruptRecords.length ||
      last.body.stage !== 'completion' ||
      !['verified', 'deferred'].includes(last.body.status) ||
      !digest(last.body.candidateDigest)
    )
      return null;
    const { candidateDigest } = last.body;
    const checks = new Set(final.body.requirements.map((r) => r.id));
    for (const e of events)
      if (e.kind === 'check' && e.snapshotId === final.id && e.body.candidateDigest === candidateDigest)
        checks.add(e.body.checkId);
    for (const id of openCheckIds(last.body)) checks.delete(id);
    if (!checks.size) return null;
    const original = committedChanges(journal);
    const reason =
      matchOrigin(origin, source, null, null) ||
      (original &&
        matchOrigin(origin, source, original, committedChanges(runs.quality.readRunHistory(source.id))));
    return reason ? { originRun: origin.id, candidateDigest, reason, checks: [...checks] } : null;
  }
  function candidates(sourceRun) {
    const source = runs.get(sourceRun);
    if (!source) fail(404, 'Source run not found');
    return runs
      .list()
      .map((origin) => candidate(origin, source))
      .filter(Boolean);
  }
  function applicable(record) {
    const match = candidate(runs.get(record.originRun), runs.get(record.sourceRun));
    return match?.candidateDigest === record.candidateDigest && match.checks.includes(record.checkId);
  }
  function active(originRun, asOf) {
    if (!isUuid(originRun) || (asOf !== undefined && !date(asOf)))
      throw new TypeError('Invalid link origin or as-of time');
    const latest = new Map();
    for (const row of select.all(originRun)) {
      const record = hydrate(row);
      if (asOf === undefined || record.createdAt <= asOf)
        latest.set(record.sourceRun + ':' + record.findingKey, record);
    }
    const counted = new Map();
    for (const r of [...latest.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)))
      if (r.status === 'confirmed' && !counted.has(r.findingKey) && applicable(r))
        counted.set(r.findingKey, r);
    return [...counted.values()];
  }
  const write = db.transaction((body) => {
    const errors = linkErrors(body);
    if (errors.length) fail(400, 'Invalid finding link', errors);
    requireSafeText(body, 400);
    const origin = runs.get(body.originRun),
      source = runs.get(body.sourceRun);
    if (
      !origin ||
      !source ||
      origin.project !== source.project ||
      origin.purpose !== 'work' ||
      source.purpose !== 'work'
    )
      fail(404, 'Finding run not found');
    const replay = previous.get(body.operationId);
    if (replay) {
      const record = hydrate(replay);
      const { id, revision, status, createdAt, ...request } = record;
      if (!isDeepStrictEqual(request, body)) conflict('Conflicting operation ID');
      return { record, replay: true };
    }
    const prior = select
      .all(body.originRun)
      .map(hydrate)
      .findLast((r) => same(body, r, ['sourceRun', 'findingKey']));
    checkTransition(prior, body);
    if (['propose', 'confirm'].includes(body.action) && !applicable(body))
      conflict('No matching original candidate and non-deferred check');
    const before = active(body.originRun);
    const duplicate = before.find((r) => r.findingKey === body.findingKey);
    if (
      body.action === 'confirm' &&
      duplicate &&
      !same(duplicate, body, ['candidateDigest', 'checkId', 'severity'])
    )
      conflict('Conflicting evidence for this confirmed defect');
    const status = { propose: 'proposed', confirm: 'confirmed', reject: 'rejected', retract: 'retracted' }[
      body.action
    ];
    const record = validateLink({
      ...body,
      status,
      id: body.operationId,
      revision: body.expectedRevision + 1,
      createdAt: now(),
    });
    add.run(
      record.id,
      record.originRun,
      record.sourceRun,
      record.findingKey,
      record.revision,
      status,
      JSON.stringify({ version: 1, ...body }),
      record.createdAt,
    );
    const after = active(body.originRun);
    if (before.length !== after.length) onChange({ originRun: body.originRun, before, after, record });
    return { record, replay: false };
  });
  return { history, candidates, active, applicable, write: write.immediate };
}
