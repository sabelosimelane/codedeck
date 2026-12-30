/**
 * The measured objective of a run, kept in the run's quality journal: its scope at intake, the receipts
 * of the work done for it and what its owner said of the result. Only a run that asked for it has any.
 * What Verify reused is kept here too (`reuse`), and so are the repair records of the board of members
 * (`recovery`) with the owner's answers to its questions (`answer`): apart from what `read` returns and
 * the figures count. The questions of a run that protects its owner's decisions come from the board or, for
 * a step without one, from the host (`clarification`); one journal holds both and the owner's decisions.
 */
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { affectedIds, isAcceptable, isProtected } from '../../shared/owner-questions.mjs';
import { ANSWER_KIND, CLARIFICATION_KIND, isOwnerAnswer, QUESTION_KINDS, OBJECTIVE_KINDS, RECOVERY_KIND, REQUEST_CRITERION, REUSE_KIND, validateObjectiveRecord, validateObjectiveStart } from '../../shared/objective-records.mjs';

import { BOARD_RECORD_KIND } from './board-records.js';

/** For the older readers of the journal, which do not know these kinds. */
export const NOT_OBJECTIVE = `e.kind NOT IN (${[...OBJECTIVE_KINDS, REUSE_KIND, RECOVERY_KIND, ANSWER_KIND, CLARIFICATION_KIND, BOARD_RECORD_KIND].map(kind => `'${kind}'`).join(', ')})`;
const INTAKE = 'objective:intake';
const ACTORS = { objective: 'server', measurement: 'server', acceptance: 'owner', [REUSE_KIND]: 'server', [RECOVERY_KIND]: 'server', [ANSWER_KIND]: 'owner', [CLARIFICATION_KIND]: 'server' };
// What the opened and the closed receipt of one turn must agree on. Not its role: a member may take up
// its work while the turn runs, so the closed receipt says what the turn was for.
const TURN_FIELDS = ['container', 'stepIndex', 'attempt', 'boardId', 'round', 'memberId', 'turn', 'startedAt', 'supersedes'];

const refuse = (status, field, message) => { throw Object.assign(new Error(`${field}: ${message}`), { status, field }); };
const conflict = (field, message) => refuse(409, field, message);
const isTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const sha256 = value => createHash('sha256').update(value).digest('hex');

function hydrate(row) {
  const guard = (ok, field, message = 'is invalid') => {
    if (!ok) throw new Error(`quality_events row ${row.id} field ${field}: ${message}`);
  };
  guard(isUuid(row.id), 'id');
  guard(isUuid(row.run_id), 'run_id');
  guard(isUuid(row.snapshot_id), 'snapshot_id');
  guard(Number.isSafeInteger(row.seq) && row.seq > 0, 'seq');
  guard(Object.hasOwn(ACTORS, row.kind), 'kind');
  guard(row.actor === ACTORS[row.kind], 'actor');
  guard(typeof row.dedupe_key === 'string' && row.dedupe_key.trim() !== '', 'dedupe_key');
  guard(isTime(row.created_at), 'created_at');
  let body;
  try {
    body = validateObjectiveRecord(row.kind, JSON.parse(row.body));
  } catch (error) {
    guard(false, 'body', error.message);
  }
  return { id: row.id, seq: row.seq, kind: row.kind, actor: row.actor, body, createdAt: row.created_at };
}

export function createObjectiveJournal(db, { now }) {
  if (typeof db?.prepare !== 'function' || typeof db.transaction !== 'function') throw new TypeError('objective journal: a database handle is required');
  if (typeof now !== 'function') throw new TypeError('objective journal: now must be a function');
  const kinds = OBJECTIVE_KINDS.map(kind => `'${kind}'`).join(', ');
  const selectAll = db.prepare(`SELECT * FROM quality_events WHERE run_id = ? AND kind IN (${kinds}) ORDER BY seq`);
  const selectReuse = db.prepare(`SELECT * FROM quality_events WHERE run_id = ? AND kind = '${REUSE_KIND}' ORDER BY seq`);
  const selectRecovery = db.prepare(`SELECT * FROM quality_events WHERE run_id = ? AND kind = '${RECOVERY_KIND}' ORDER BY seq`);
  const selectAnswers = db.prepare(`SELECT * FROM quality_events WHERE run_id = ? AND kind = '${ANSWER_KIND}' ORDER BY seq`);
  const selectClarifications = db.prepare(`SELECT * FROM quality_events WHERE run_id = ? AND kind = '${CLARIFICATION_KIND}' ORDER BY seq`);
  const recoveryMark = db.prepare(`SELECT MAX(json_extract(body, '$.sourceSeq')) FROM quality_events WHERE run_id = ? AND kind = '${RECOVERY_KIND}'`).pluck();
  // A board outlives a run: what it says of a rule may have been recorded for the run before this one.
  const selectRule = db.prepare(`SELECT * FROM quality_events WHERE kind = '${RECOVERY_KIND}' AND json_extract(body, '$.boardId') = ?
    AND json_extract(body, '$.subject') = ? ORDER BY json_extract(body, '$.sourceSeq')`);
  const selectSnapshot = db.prepare('SELECT id FROM quality_snapshots WHERE run_id = ? AND digest = ? ORDER BY ordinal DESC LIMIT 1');
  const selectCheck = db.prepare("SELECT body FROM quality_events WHERE run_id = ? AND id = ? AND kind = 'check'");
  const selectKey = db.prepare('SELECT * FROM quality_events WHERE run_id = ? AND dedupe_key = ?');
  const selectOpened = db.prepare("SELECT * FROM quality_events WHERE kind = 'objective' AND dedupe_key = ? ORDER BY rowid");
  const selectSuperseding = db.prepare(`SELECT * FROM quality_events WHERE run_id = ? AND kind = 'measurement'
    AND json_extract(body, '$.supersedes') = ? AND json_extract(body, '$.source') = ?`);
  const countRevisions = db.prepare("SELECT COUNT(*) FROM quality_events WHERE run_id = ? AND kind IN ('objective', 'closure', 'acceptance')").pluck();
  const highWater = db.prepare(`SELECT MAX(json_extract(body, '$.sourceSeq')) FROM quality_events
    WHERE run_id = ? AND kind = 'measurement' AND json_extract(body, '$.source') = 'member'`).pluck();
  const latestSnapshot = db.prepare('SELECT id, ordinal, digest, body FROM quality_snapshots WHERE run_id = ? ORDER BY ordinal DESC LIMIT 1');
  const latestClosure = db.prepare("SELECT id, snapshot_id, body FROM quality_events WHERE run_id = ? AND kind = 'closure' ORDER BY seq DESC LIMIT 1");
  const latestAcceptance = db.prepare("SELECT * FROM quality_events WHERE run_id = ? AND kind = 'acceptance' ORDER BY seq DESC LIMIT 1");
  // Every column, so that the journal can be opened beside a run table that has none of a measured run.
  const selectRun = db.prepare('SELECT * FROM pipeline_runs WHERE id = ?');
  const maxSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) FROM quality_events WHERE run_id = ?').pluck();
  const insert = db.prepare(`INSERT INTO quality_events (id, run_id, snapshot_id, seq, kind, actor, dedupe_key, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  const checkRunId = runId => { if (!isUuid(runId)) refuse(400, 'runId', 'must be a UUID'); };
  const byKey = (runId, key) => {
    const row = selectKey.get(runId, key);
    return row === undefined ? null : hydrate(row);
  };
  const opening = runId => {
    checkRunId(runId);
    return byKey(runId, INTAKE);
  };
  function requireOpening(runId) {
    return opening(runId) ?? refuse(404, 'runId', 'this run has no objective');
  }
  const revisionOf = runId => 1 + countRevisions.get(runId);

  function append(runId, snapshotId, kind, key, body) {
    const row = {
      id: randomUUID(), run_id: runId, snapshot_id: snapshotId, seq: maxSeq.get(runId) + 1, kind, actor: ACTORS[kind],
      dedupe_key: key, body: JSON.stringify(body), created_at: now(),
    };
    const event = hydrate(row);
    insert.run(row.id, row.run_id, row.snapshot_id, row.seq, row.kind, row.actor, row.dedupe_key, row.body, row.created_at);
    return event;
  }

  function checked(kind, body) {
    try {
      return validateObjectiveRecord(kind, body);
    } catch (error) {
      return refuse(400, 'body', error.message);
    }
  }

  function scopeOf(runId) {
    const run = selectRun.get(runId) ?? refuse(404, 'runId', 'run not found');
    const snapshot = latestSnapshot.get(runId) ?? refuse(409, 'qualitySnapshot', 'an objective needs the scope the run was started with');
    const definition = JSON.parse(run.definition);
    const { requirements } = JSON.parse(snapshot.body);
    if (!Array.isArray(requirements)) refuse(409, 'qualitySnapshot.requirements', 'must be a list');
    const criteria = requirements.filter(item => item.applicability !== 'optional')
      .map(item => ({ id: item.id, risk: item.critical === true ? 'critical' : null }));
    return {
      run,
      snapshotId: snapshot.id,
      fields: {
        purpose: run.purpose, workflowId: run.workflow_id, workflowRevision: definition.workflowRevision,
        sourceDigest: snapshot.digest, policyDigest: sha256(run.definition), scopeRevision: snapshot.ordinal,
        intent: definition.adaptive?.intent ?? (definition.closureCapability === 'report-v1' ? 'diagnose' : 'deliver'),
        criteria: criteria.length ? criteria : [{ id: REQUEST_CRITERION, risk: null }],
      },
    };
  }

  /** Why this run cannot be continued by one of that project and purpose, or null. */
  function continuationProblem(predecessorId, { project, purpose }) {
    const earlier = isUuid(predecessorId) ? selectRun.get(predecessorId) : undefined;
    if (!earlier || earlier.project !== project || earlier.purpose !== purpose) return 'Choose an earlier run of this project and kind';
    return opening(predecessorId) ? null : 'That run has no objective to continue';
  }

  const open = db.transaction((runId, start) => {
    const { continuesRunId } = validateObjectiveStart(start);
    const existing = opening(runId);
    if (existing) {
      if (existing.body.predecessorRunId !== continuesRunId) conflict('objective.continuesRunId', 'this run already has an objective');
      return existing;
    }
    const { run, snapshotId, fields } = scopeOf(runId);
    if (continuesRunId !== null) {
      const problem = continuesRunId === runId ? 'A run cannot continue itself' : continuationProblem(continuesRunId, run);
      if (problem) refuse(400, 'objective.continuesRunId', problem);
    }
    return append(runId, snapshotId, 'objective', INTAKE, {
      version: 1,
      objectiveId: continuesRunId === null ? runId : opening(continuesRunId).body.objectiveId,
      relation: continuesRunId === null ? 'intake' : 'continuation',
      predecessorRunId: continuesRunId,
      ...fields,
      registeredAt: now(),
    });
  });

  /** A later scope of the run, beside the one it was started with. Called where the snapshot is stored. */
  function recordScope(runId) {
    const first = opening(runId);
    if (!first) return;
    const { objectiveId, predecessorRunId, registeredAt } = first.body;
    const { snapshotId, fields } = scopeOf(runId);
    append(runId, snapshotId, 'objective', 'objective:scope:' + fields.scopeRevision,
      { version: 1, objectiveId, relation: 'scope', predecessorRunId, ...fields, registeredAt });
  }

  const appendReceipt = db.transaction((runId, receipt) => {
    const { body: { objectiveId } } = requireOpening(runId);
    const body = checked('measurement', receipt);
    if (body.objectiveId !== objectiveId) conflict('objectiveId', 'is not the objective of this run');
    const keyOf = phase => ['receipt', body.source, body.sourceId, phase].join(':');
    const stored = byKey(runId, keyOf(body.phase));
    if (stored) {
      if (!isDeepStrictEqual(stored.body, body)) conflict('sourceId', `receipt ${body.sourceId} was recorded with other facts`);
      return { replayed: true, event: stored };
    }
    if (body.stepIndex >= JSON.parse(selectRun.get(runId).definition).steps.length) conflict('stepIndex', 'is not a step of this run');
    const other = byKey(runId, keyOf(body.phase === 'opened' ? 'closed' : 'opened'))?.body;
    if (other) {
      for (const field of TURN_FIELDS) if (other[field] !== body[field]) conflict(field, `differs from what was recorded for ${body.sourceId}`);
      // The conversation of a first turn is known only when it ends.
      if (other.sessionKey !== null && body.sessionKey !== null && other.sessionKey !== body.sessionKey) conflict('sessionKey', `differs from what was recorded for ${body.sourceId}`);
    }
    if (body.supersedes !== null) {
      const replaced = ['opened', 'closed'].some(phase => byKey(runId, ['receipt', body.source, body.supersedes, phase].join(':')));
      if (!replaced) conflict('supersedes', 'names no receipt of this run');
      if (selectSuperseding.all(runId, body.supersedes, body.source).some(row => hydrate(row).body.sourceId !== body.sourceId)) conflict('supersedes', 'that receipt was corrected already');
    }
    return { replayed: false, event: append(runId, latestSnapshot.get(runId).id, 'measurement', keyOf(body.phase), body) };
  });

  const appendAcceptance = db.transaction((runId, input) => {
    const { body: { objectiveId } } = requireOpening(runId);
    const body = checked('acceptance', input);
    const key = 'acceptance:' + body.operationId;
    const stored = byKey(runId, key);
    // A lost answer is given again before anything that may have changed since is looked at.
    if (stored) {
      if (!isDeepStrictEqual(stored.body, body)) conflict('operationId', 'was used for another decision');
      return { replayed: true, event: stored, revision: stored.body.revision + 1 };
    }
    if (body.objectiveId !== objectiveId) conflict('objectiveId', 'is not the objective of this run');
    const snapshot = latestSnapshot.get(runId);
    const closure = latestClosure.get(runId);
    const verdict = closure && JSON.parse(closure.body);
    if (closure?.id !== body.verificationId || closure.snapshot_id !== snapshot.id || verdict.stage !== 'completion' || verdict.status !== 'verified')
      conflict('verificationId', 'is not the current verified result of this run');
    if (verdict.candidateDigest !== body.candidateDigest) conflict('candidateDigest', 'is not the verified candidate');
    if (revisionOf(runId) !== body.revision) conflict('revision', 'the result changed. Reload it.');
    const last = latestAcceptance.get(runId);
    if (body.decision === 'withdrawn' && (last === undefined || hydrate(last).body.decision !== 'accepted')) conflict('decision', 'there is no acceptance to withdraw');
    const event = append(runId, snapshot.id, 'acceptance', key, body);
    return { replayed: false, event, revision: revisionOf(runId) };
  });

  /**
   * What was decided about earlier proofs for one attempt, candidate and scope. Each decision is
   * recorded once, however often the same question is asked: only what is new to it is written.
   */
  const appendReuse = db.transaction((runId, input) => {
    const { body: { objectiveId } } = requireOpening(runId);
    const body = checked(REUSE_KIND, input);
    if (body.objectiveId !== objectiveId) conflict('objectiveId', 'is not the objective of this run');
    if (body.stepIndex >= JSON.parse(selectRun.get(runId).definition).steps.length) conflict('stepIndex', 'is not a step of this run');
    const snapshot = selectSnapshot.get(runId, body.snapshotDigest) ?? conflict('snapshotDigest', 'is no scope of this run');
    for (const { checkId, eventId, decision } of body.entries) {
      if (eventId === null) continue;
      const row = selectCheck.get(runId, eventId) ?? conflict('entries', `${checkId} names no check of this run`);
      const check = JSON.parse(row.body);
      // A key kept as a digest has no check ID to compare with.
      if (!checkId.startsWith('opaque:') && check.checkId !== checkId) conflict('entries', `${checkId} names the record of another check`);
      if (decision === 'reused' && (check.outcome !== 'pass' || check.stepIndex !== body.stepIndex
          || check.candidateDigest !== body.candidateDigest || check.snapshotDigest !== body.snapshotDigest))
        conflict('entries', `${checkId} was not passed by this step on this candidate and scope`);
    }
    const same = ({ body: stored }) => ['stepIndex', 'attempt', 'candidateDigest', 'snapshotDigest', 'previousCandidateDigest'].every(field => stored[field] === body[field]);
    const stored = selectReuse.all(runId).map(hydrate).filter(same);
    const entries = body.entries.filter(entry => !stored.some(record => record.body.entries.some(known => isDeepStrictEqual(known, entry))));
    if (!entries.length) return { replayed: true, event: stored.at(-1) };
    const added = { ...body, entries };
    return { replayed: false, event: append(runId, snapshot.id, REUSE_KIND, 'reuse:' + sha256(JSON.stringify(added)), added) };
  });

  /** What the board recorded about one rule up to that record, or null when it never named the rule. */
  function ruleOf(boardId, ruleId, throughSeq) {
    let chain = null;
    let approach = null;
    const attempts = [];
    for (const { sourceSeq, kind, body } of selectRule.all(boardId, ruleId).map(row => hydrate(row).body)) {
      if (sourceSeq > throughSeq) break;
      const last = attempts.at(-1);
      if (kind === 'repair_chain') chain = body;
      else if (kind === 'repair_attempt') {
        attempts.push({ n: body.n, stage: body.stage, assignee: body.assignee, approach, result: null, evidence: null });
        approach = null;
      } else if (kind === 'repair_outcome') {
        const ended = attempts.findLast(one => one.n === body.n);
        if (ended) Object.assign(ended, { result: body.result, evidence: body.evidence });
      } else if (kind === 'repair_diagnosis') {
        // Written before its attempt starts, or by the member that is at work on it.
        if (last?.result === null) last.approach = body.approach;
        else approach = body.approach;
      }
    }
    return chain === null ? null : { key: chain.key, risk: chain.risk, attempts };
  }
  const readHighWater = (runId, mark, what) => {
    checkRunId(runId);
    const seq = mark.get(runId) ?? 0;
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error(`quality_events of run ${runId}: invalid ${what} sourceSeq`);
    return seq;
  };

  /** One repair record of the board, as the adapter gave it. */
  const appendRecovery = db.transaction((runId, row) => {
    const { body: { objectiveId } } = requireOpening(runId);
    if (row?.workflowRunId !== runId) conflict('workflowRunId', 'is not this run');
    const { seq, at, kind, subject, actor, boardId, round, stepIndex, attempt } = row;
    const body = checked(RECOVERY_KIND, { version: 1, objectiveId, boardId, sourceSeq: seq, kind, subject, actor, round, stepIndex, attempt, at, body: row.body });
    const key = ['recovery', boardId, seq].join(':');
    const stored = byKey(runId, key);
    if (stored) {
      if (!isDeepStrictEqual(stored.body, body)) conflict('sourceSeq', `record ${seq} of the board was stored with other facts`);
      return { replayed: true, event: stored };
    }
    if (seq <= readHighWater(runId, recoveryMark, 'recovery')) conflict('sourceSeq', `record ${seq} of the board is older than what was read already`);
    if (stepIndex >= JSON.parse(selectRun.get(runId).definition).steps.length) conflict('stepIndex', 'is not a step of this run');
    if (kind === 'repair_hold' && ruleOf(boardId, subject, seq) === null) conflict('subject', `${subject} is held but was never recorded`);
    return { replayed: false, event: append(runId, latestSnapshot.get(runId).id, RECOVERY_KIND, key, body) };
  });

  const recovery = runId => {
    checkRunId(runId);
    return selectRecovery.all(runId).map(hydrate);
  };

  const answersOf = runId => {
    checkRunId(runId);
    return selectAnswers.all(runId).map(hydrate);
  };

  /** Every question the board asked about a rule it holds, with what became of it. */
  function holds(runId) {
    const records = recovery(runId);
    const answers = new Map(answersOf(runId).map(event => [event.body.questionId, event]));
    const found = [];
    const scopes = new Map();
    for (const { seq, createdAt, body: { boardId, sourceSeq, kind, subject, body } } of records) {
      const ofRule = () => found.filter(one => one.hold.boardId === boardId && one.hold.ruleId === subject);
      if (kind === 'recovery_scope') scopes.set(boardId, body.holds);
      else if (kind === 'repair_answer') {
        const asked = ofRule().findLast(one => one.hold.boardQuestionId === body.questionId && one.hold.generation === body.generation);
        if (asked) asked.applied = body;
      } else if (kind === 'repair_hold' || (kind === 'repair_outcome' && body.result === 'verified')) {
        for (const one of ofRule()) if (one.applied === null) one.closed = true;
        if (kind === 'repair_outcome') continue;
        const { key, risk, attempts } = ruleOf(boardId, subject, sourceSeq);
        const { generation, reason, questionId, question, options, remaining } = body;
        found.push({ applied: null, closed: false, hold: {
          questionId: `${boardId}:${questionId}`, boardId, boardQuestionId: questionId, ruleId: subject, key, risk, generation, revision: seq,
          reason, question, options, remaining, attempts, scope: null, state: 'open', answer: null, seq, createdAt,
        } });
      }
    }
    return found.map(({ applied, closed, hold }) => {
      const given = answers.get(hold.questionId) ?? null;
      const other = applied !== null && given !== null && applied.operationId !== given.body.operationId;
      const { pieces, dependants, free } = scopes.get(hold.boardId)?.find(one => one.ruleId === hold.ruleId) ?? {};
      return {
        ...hold,
        scope: pieces === undefined ? null : { pieces, dependants, free },
        revision: given?.seq ?? hold.revision,
        answer: given?.body.answer ?? applied?.answer ?? null,
        state: closed || other ? 'superseded' : applied ? 'applied' : given ? 'answered' : 'open',
      };
    });
  }

  /** What the board and the host recorded about questions, in order. One of the host names no board. */
  const questionEvents = runId => {
    checkRunId(runId);
    return [...selectClarifications.all(runId).map(hydrate), ...recovery(runId).filter(({ body }) => QUESTION_KINDS.includes(body.kind))].sort((a, b) => a.seq - b.seq);
  };

  /**
   * Every question that was declared in the run, at its latest version. A question put again keeps its
   * ID, and a decision about an earlier version of it is not one about this.
   */
  function declared(runId) {
    const found = new Map();
    for (const { seq, createdAt, body: { boardId = runId, sourceSeq = null, kind, subject, actor, stepIndex, attempt, body } } of questionEvents(runId)) {
      const questionId = `${boardId}:${subject}`;
      if (kind === 'owner_question') {
        found.set(questionId, { ...body, id: subject, questionId, boardId, boardQuestionId: subject, revision: seq, askedAs: seq, sourceSeq, askedBy: actor, stepIndex, attempt,
          state: 'open', action: null, answer: null, operationId: null, seq, createdAt });
        continue;
      }
      const question = found.get(questionId);
      if (!question || question.generation !== body.generation || question.state !== 'open') continue;
      if (kind === 'owner_answer') Object.assign(question, { state: 'applied', action: body.action, answer: body.answer, operationId: body.operationId });
      else question.state = 'superseded';
    }
    for (const { seq, body } of answersOf(runId)) {
      const question = body.version === 2 ? found.get(body.questionId) : undefined;
      if (!question || question.generation !== body.generation || question.askedAs !== body.revision) continue;
      question.revision = seq;
      if (question.state === 'open') Object.assign(question, { state: 'answered', action: body.action, answer: body.answer, operationId: body.operationId });
    }
    return [...found.values()];
  }
  /** Those the owner has to decide. */
  const clarifications = runId => declared(runId).filter(isProtected);

  /**
   * The protected questions a step without a board asks now. One that says the same as before stays as it
   * is, answered or not; other words are a new generation, another recommendation or effect a new revision.
   */
  const syncClarifications = db.transaction((runId, { stepIndex, attempt, questions }) => {
    const { body: { objectiveId } } = requireOpening(runId);
    for (const { id, ...asked } of questions) {
      const last = clarifications(runId).find(one => one.boardId === runId && one.id === id);
      const live = last && ['open', 'answered'].includes(last.state);
      const samePrompt = last !== undefined && last.prompt === asked.prompt && last.kind === asked.kind;
      const same = samePrompt && Object.keys(asked).every(field => isDeepStrictEqual(last[field], asked[field]));
      if (live && same) continue;
      const generation = last === undefined ? 1 : last.generation + (live && samePrompt ? 0 : 1);
      const body = checked(CLARIFICATION_KIND, { version: 1, objectiveId, kind: 'owner_question', subject: id, actor: 'verifier', stepIndex, attempt, at: now(), body: { generation, ...asked } });
      append(runId, latestSnapshot.get(runId).id, CLARIFICATION_KIND, `clarification:${id}:${maxSeq.get(runId) + 1}`, body);
    }
  });

  /** Closes every question of a step that `declared`, what its questions file says now, no longer holds in the same words and scope. */
  const retireClarifications = db.transaction((runId, { stepIndex, attempt, declared: current }) => {
    const { body: { objectiveId } } = requireOpening(runId);
    for (const question of clarifications(runId)) {
      if (question.boardId !== runId || question.stepIndex !== stepIndex || !['open', 'answered'].includes(question.state)) continue;
      const kept = current.find(one => one.id === question.id);
      if (kept && Object.keys(kept).every(field => isDeepStrictEqual(kept[field], question[field]))) continue;
      append(runId, latestSnapshot.get(runId).id, CLARIFICATION_KIND, `clarification:${question.id}:${maxSeq.get(runId) + 1}`, checked(CLARIFICATION_KIND, {
        version: 1, objectiveId, kind: 'owner_superseded', subject: question.id, actor: 'service', stepIndex, attempt, at: now(),
        body: { generation: question.generation, reason: 'The step changed or withdrew this question' } }));
    }
  });

  /** The step has been given this decision. Said once, however often it is confirmed. */
  const acknowledge = db.transaction((runId, operationId) => {
    const { body: { objectiveId } } = requireOpening(runId);
    const question = clarifications(runId).find(one => one.boardId === runId && one.operationId === operationId) ?? conflict('operationId', 'is no decision that waits');
    if (question.state === 'applied') return;
    const { id, generation, action, answer, stepIndex, attempt } = question;
    append(runId, latestSnapshot.get(runId).id, CLARIFICATION_KIND, `clarified:${operationId}`, checked(CLARIFICATION_KIND, {
      version: 1, objectiveId, kind: 'owner_answer', subject: id, actor: 'owner', stepIndex, attempt, at: now(), body: { generation, operationId, action, answer, via: 'host' } }));
  });

  function decide(runId, objectiveId, question, input) {
    if (selectRun.get(runId).status === 'complete') conflict('runId', 'this run is closed');
    if (question.state !== 'open') conflict('questionId', 'this question is no longer open. Reload it.');
    if (question.generation !== input.generation) conflict('generation', 'the question was asked again since. Reload it.');
    if (question.revision !== input.revision) conflict('revision', 'the question changed. Reload it.');
    const accepts = input.action === 'accept_recommendation';
    if (accepts && !isAcceptable(question, isOwnerAnswer)) conflict('action', 'this question has no recommendation that can be accepted. Answer it in words.');
    const { action = 'answer', ...rest } = input;
    const body = checked(ANSWER_KIND, { ...rest, version: 2, objectiveId, action, answer: accepts ? question.recommendation : input.answer, affectedIds: affectedIds(question) });
    const event = append(runId, latestSnapshot.get(runId).id, ANSWER_KIND, 'answer:' + body.operationId, body);
    return { replayed: false, event, revision: event.seq };
  }

  const appendAnswer = db.transaction((runId, input) => {
    const { body: { objectiveId } } = requireOpening(runId);
    const earlier = isUuid(input.operationId) ? byKey(runId, 'answer:' + input.operationId) : null;
    if (earlier?.body.version === 2) {
      const { action = 'answer', answer = action === 'answer' ? undefined : earlier.body.answer, ...rest } = input;
      const same = isDeepStrictEqual({ ...rest, action, answer, version: 2, objectiveId, affectedIds: earlier.body.affectedIds }, earlier.body);
      if (!same) conflict('operationId', 'was used for another answer');
      return { replayed: true, event: earlier, revision: earlier.seq };
    }
    const question = earlier === null ? clarifications(runId).find(one => one.questionId === input.questionId) : undefined;
    if (question) return decide(runId, objectiveId, question, input);
    if (Object.hasOwn(input, 'action')) refuse(earlier ? 409 : 404, 'questionId', 'this run has no such question');
    const body = checked(ANSWER_KIND, { ...input, version: 1, objectiveId });
    const key = 'answer:' + body.operationId;
    const stored = byKey(runId, key);
    // A lost reply is given again before anything that may have changed since is looked at.
    if (stored) {
      if (!isDeepStrictEqual(stored.body, body)) conflict('operationId', 'was used for another answer');
      return { replayed: true, event: stored, revision: stored.seq };
    }
    const hold = holds(runId).findLast(one => one.questionId === body.questionId) ?? refuse(404, 'questionId', 'this run has no such question');
    if (hold.state !== 'open') conflict('questionId', 'this question is no longer open. Reload it.');
    if (hold.generation !== body.generation) conflict('generation', 'the question was asked again since. Reload it.');
    if (hold.revision !== body.revision) conflict('revision', 'the question changed. Reload it.');
    const event = append(runId, latestSnapshot.get(runId).id, ANSWER_KIND, key, body);
    return { replayed: false, event, revision: event.seq };
  });

  const openings = () => selectOpened.all(INTAKE).map(row => ({ runId: row.run_id, ...hydrate(row) }));
  return {
    open: open.immediate,
    recordScope,
    continuationProblem,
    appendReceipt: appendReceipt.immediate,
    appendAcceptance: appendAcceptance.immediate,
    appendReuse: appendReuse.immediate,
    /** What Verify reused and what it had to do again in this run, in the order it was decided. */
    reuse(runId) {
      checkRunId(runId);
      return selectReuse.all(runId).map(hydrate);
    },
    appendRecovery: appendRecovery.immediate,
    appendAnswer: appendAnswer.immediate,
    questionEvents,
    declared,
    clarifications,
    syncClarifications: syncClarifications.immediate,
    retireClarifications: retireClarifications.immediate,
    acknowledge: acknowledge.immediate,
    /** The decisions nobody confirmed yet, oldest first, each with the question it is about. */
    pendingDecisions: runId => clarifications(runId).filter(({ state }) => state === 'answered').sort((a, b) => a.revision - b.revision),
    /** The repair records of the board, in the order they were read. */
    recovery,
    /** The last repair record read for the run: where reading more of them goes on. */
    recoveryHighWater: runId => readHighWater(runId, recoveryMark, 'recovery'),
    /** Every answer of the owner, in the order they were given. */
    answers: answersOf,
    holds,
    /** How much work the board can go on with and how much waits for a hold, or null when it never said. */
    board(runId) {
      const last = recovery(runId).findLast(({ body }) => body.kind === 'recovery_scope');
      return last === undefined ? null : { ready: last.body.body.ready, held: last.body.body.held };
    },
    /** What the board said last of what goes on, what waits and what it used, or null when it never said. */
    work(runId) {
      const last = recovery(runId).findLast(({ body }) => body.kind === 'ready_scope');
      return last === undefined ? null : { boardId: last.body.boardId, recordedAt: last.body.at, ...last.body.body };
    },
    /** Whether the board put this question to the owner in that step and attempt, also one it first asked in an earlier attempt. */
    putIn: (runId, { boardId, boardQuestionId }, { stepIndex, attempt }) => recovery(runId).some(({ body }) => body.kind === 'ready_scope'
      && body.boardId === boardId && body.stepIndex === stepIndex && body.attempt >= attempt && body.body.asked.includes(boardQuestionId)),
    /** The answers the board has not confirmed yet, oldest first, each with the question it is for. */
    pendingAnswers(runId) {
      const waiting = new Map(holds(runId).filter(hold => hold.state === 'answered').map(hold => [hold.questionId, hold]));
      return answersOf(runId).filter(({ body }) => waiting.has(body.questionId)).map(({ body }) => {
        const { operationId, questionId, generation, revision, answer } = body;
        const { boardId, boardQuestionId, question } = waiting.get(questionId);
        return { operationId, questionId, boardId, boardQuestionId, generation, revision, question, answer };
      });
    },
    /** The objective this run works for, or null. */
    idOf: runId => opening(runId)?.body.objectiveId ?? null,
    read(runId) {
      checkRunId(runId);
      const records = selectAll.all(runId).map(hydrate);
      if (records.length === 0) return null;
      return { objectiveId: records[0].body.objectiveId, records, revision: revisionOf(runId) };
    },
    /** The runs of one objective, in the order they were started. */
    runsOf(objectiveId) {
      if (!isUuid(objectiveId)) refuse(400, 'objectiveId', 'must be a UUID');
      return openings().filter(one => one.body.objectiveId === objectiveId).map(one => one.runId);
    },
    runIds: () => openings().map(one => one.runId),
    /** The last member activity recorded for the run: where reading more of it goes on. */
    memberHighWater: runId => readHighWater(runId, highWater, 'member'),
  };
}
