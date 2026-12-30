import { openCheckIds } from '../../shared/closure-evidence.mjs';
import { affectedIds, isAcceptable } from '../../shared/owner-questions.mjs';
import { isOwnerAnswer, REQUEST_CRITERION } from '../../shared/objective-records.mjs';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { protectsDecisions } from './owner-decisions.js';
import { accountCohort, accountObjective } from './objective-accounting.js';
import { projectReuseRecords, projectStaffingRecords } from './adaptive-visibility.js';

/**
 * Turns what is stored (journal records, run status, completion closures, confirmed quality links,
 * the run clock and refused reservations) into the facts of contract 3. Nothing is stored here: every
 * correction or retraction shows in the next read.
 */

export const DEFAULT_WINDOW_DAYS = 30;
const RECORD_KINDS = { objective: 'progress', measurement: 'measurement', acceptance: 'decision', closure: 'proof' };
const RECORD_FIELDS = {
  objective: ['relation', 'predecessorRunId', 'scopeRevision', 'intent', 'criteria'],
  measurement: ['sourceId', 'source', 'phase', 'role', 'stepIndex', 'attempt', 'memberId', 'turn', 'startedAt', 'endedAt', 'outcome',
    'usage', 'cost', 'missing', 'supersedes'],
  acceptance: ['operationId', 'verificationId', 'decision', 'reason'],
  closure: ['stage', 'status', 'stepIndex', 'attempt', 'candidateDigest'],
};
const VIEW_FIELDS = ['project', 'purpose', 'registeredAt', 'asOf', 'state', 'required', 'verified', 'missed', 'unverified', 'ready', 'held',
  'activeMs', 'agentMs', 'wallMs', 'ownerWaitMs', 'roles', 'timingCoverage', 'tokenCoverage', 'totalTokens', 'costs', 'costCoverage',
  'complete', 'gaps', 'outcome'];
const SUMMARY_FIELDS = ['eligible', 'verified', 'ownerAccepted', 'ownerWithdrawn', 'ownerUnknown', 'reopened', 'unfinished',
  'unsuccessful', 'items', 'agentMs', 'activeMs', 'timingCoverage', 'tokenCoverage', 'totalTokens', 'ratio'];
const OWNER_WAIT = new Set(['needs_input', 'awaiting_approval', 'limit_paused']);
const RUN_STATE = { complete: 'complete', error: 'failed', stopped: 'stopped' };

const pick = (value, names) => Object.fromEntries(names.map(name => [name, value[name] ?? null]));
const inOrder = (a, b) => a.createdAt.localeCompare(b.createdAt) || a.seq - b.seq;
const NO_VERIFICATION = { id: null, status: 'none', at: null, candidateDigest: null };
const NO_OWNER = { decision: 'unknown', at: null, reason: null };

const recoveryRow = event => ({ id: event.id, seq: event.seq, createdAt: event.createdAt });
const holdIdentity = (boardId, questionId) => `${boardId}:${questionId}`;
const unresolved = hold => hold.state === 'open' || hold.state === 'answered';

function recoveryRecords(events, answers) {
  const rows = [];
  const known = new Map();
  const current = new Map();
  const evidenceByRule = new Map();
  const answerRevisions = new Map(answers.map(event => [event.body.questionId, event.seq]));
  for (const event of events) {
    const { boardId, kind, subject: criterionId, body, round } = event.body;
    const row = { ...recoveryRow(event), criterionId, round };
    const rule = `${boardId}:${criterionId}`;
    if (kind === 'repair_outcome') {
      const prior = evidenceByRule.get(rule) ?? [];
      evidenceByRule.set(rule, [...new Set([...prior, body.evidence])]);
      rows.push({ ...row, kind: 'decision', state: body.result, attempt: body.n, evidence: [body.evidence] });
      const previous = current.get(rule);
      if (body.result === 'verified' && previous) {
        // The result closes the historical hold at the result's sequence.
        rows.push({ ...previous, ...recoveryRow(event), id: `${event.id}:hold`, state: 'superseded' });
        current.delete(rule);
      }
    } else if (kind === 'repair_attempt') {
      rows.push({ ...row, kind: 'decision', state: body.stage, attempt: body.n,
        assignee: body.assignee, replaces: body.replaces, pieces: body.pieces });
    } else if (kind === 'repair_hold') {
      const questionId = holdIdentity(boardId, body.questionId);
      const hold = { ...row, kind: 'hold', state: 'blocked', questionId, generation: body.generation, revision: event.seq,
        reason: body.reason, evidence: evidenceByRule.get(rule) ?? [] };
      const previous = current.get(rule);
      if (previous && previous.questionId !== questionId) {
        rows.push({ ...previous, ...recoveryRow(event), id: `${event.id}:superseded`, state: 'superseded' });
      }
      known.set(questionId, hold);
      current.set(rule, hold);
      rows.push(hold);
    } else if (kind === 'repair_answer') {
      const questionId = holdIdentity(boardId, body.questionId);
      const hold = known.get(questionId);
      if (hold) {
        rows.push({ ...hold, ...recoveryRow(event), state: 'applied', revision: answerRevisions.get(questionId) ?? event.seq });
        current.delete(rule);
      }
    } else if (kind === 'recovery_scope') {
      rows.push({ ...recoveryRow(event), kind: 'progress', round, ready: body.ready, held: body.held });
    }
  }
  for (const event of answers) {
    const hold = known.get(event.body.questionId);
    if (hold) rows.push({ ...hold, ...recoveryRow(event), state: 'answered', revision: event.seq });
  }
  return rows;
}

const CLARIFICATION_FIELDS = ['questionId', 'boardId', 'boardQuestionId', 'generation', 'revision', 'kind', 'state', 'prompt', 'options',
  'recommendation', 'targets', 'dependants', 'evidence', 'action', 'answer', 'seq', 'createdAt'];
// Every open question is shown; of the settled ones, the latest. The records hold them all.
const SETTLED_SHOWN = 20;
const shownClarification = question => ({ ...pick(question, CLARIFICATION_FIELDS), acceptable: isAcceptable(question, isOwnerAnswer) });

/** What the summary says of the owner's questions; `state` is that of the objective. */
function clarificationSummary(questions, { state, required, held }, runStatus) {
  const open = questions.filter(unresolved);
  const next = open.find(question => question.state === 'open') ?? null;
  const settled = questions.filter(question => !unresolved(question)).slice(-SETTLED_SHOWN);
  const shown = new Set([...open, ...settled]);
  return {
    clarifications: questions.filter(question => shown.has(question)).map(shownClarification),
    openQuestions: open.filter(question => question.state === 'open').length,
    nextQuestionId: next?.questionId ?? null,
    delivery: state !== 'open' ? state === 'complete' ? 'complete' : state === 'stopped' ? 'stopped' : 'failed'
      : next !== null && OWNER_WAIT.has(runStatus) ? 'waiting' : 'working',
    requested: required, deferred: 0, extraVerified: 0,
    held: held ?? new Set(open.flatMap(affectedIds)).size,
  };
}

/** The versions of each question and what was decided, as records of kind `hold`. */
function clarificationRecords(events, decisions, runId) {
  const rows = [];
  const asked = new Map();
  for (const event of [...events, ...decisions].sort((a, b) => a.seq - b.seq)) {
    const { kind, body, subject, boardId = runId, round = null } = event.body;
    const questionId = event.body.questionId ?? holdIdentity(boardId, subject);
    const previous = asked.get(questionId);
    let row = null;
    if (kind === 'owner_question') {
      if (body.kind === 'technical' || body.kind === 'service') continue;
      if (previous && previous.state === 'blocked') rows.push({ ...previous, ...recoveryRow(event), id: `${event.id}:superseded`, state: 'superseded' });
      row = { ...recoveryRow(event), kind: 'hold', type: 'clarification', state: 'blocked', round, questionId, questionKind: body.kind,
        generation: body.generation, revision: event.seq, criterionId: body.targets[0], targets: body.targets, dependants: body.dependants,
        targetCount: body.targets.length, dependentCount: body.dependants.length, prompt: body.prompt, recommendation: body.recommendation, evidence: body.evidence };
    } else if (previous && kind === undefined) {
      const { operationId, action, answer, affectedIds: affected } = event.body;
      row = { ...previous, ...recoveryRow(event), state: 'answered', revision: event.seq, operationId, action, answer, affectedIds: affected };
    } else if (previous && previous.generation === body.generation) {
      row = { ...previous, ...recoveryRow(event), state: kind === 'owner_answer' ? 'applied' : 'superseded' };
    }
    if (row === null) continue;
    asked.set(questionId, row);
    rows.push(row);
  }
  return rows;
}

function requireDependency(ok, name) {
  if (!ok) throw new TypeError(`objective projection: ${name} is required`);
}

export function createObjectiveProjection({ runStore, requestStore, links, readRunClock, boardRecords, readStaffing = () => [], readReuse = () => [], now = () => new Date().toISOString() }) {
  const journal = runStore?.quality?.objectives;
  requireDependency(typeof journal?.read === 'function', 'runStore.quality.objectives');
  requireDependency(typeof requestStore?.listObjectiveIntake === 'function', 'requestStore.listObjectiveIntake');
  requireDependency(typeof links?.active === 'function', 'links.active');
  requireDependency(typeof readRunClock === 'function', 'readRunClock');

  function runOf(runId) {
    const run = runStore.get(runId);
    if (!run) throw new Error(`objective projection: run ${runId} of an objective is missing`);
    return run;
  }

  /** The runs that were started for this objective, and those a confirmed link says corrected them. */
  function familyOf(objectiveId) {
    const members = journal.runsOf(objectiveId);
    const seen = new Set(members);
    const fixes = [];
    const reopenings = [];
    const absorbed = new Set();
    const queue = [...members];
    while (queue.length) {
      for (const link of links.active(queue.shift())) {
        reopenings.push({ id: link.id, sourceRun: link.sourceRun, at: link.createdAt, severity: link.severity });
        if (seen.has(link.sourceRun)) continue;
        const owner = journal.read(link.sourceRun)?.objectiveId ?? null;
        if (owner !== null && owner !== objectiveId) absorbed.add(owner);
        const added = (owner === null || owner === objectiveId ? [link.sourceRun] : journal.runsOf(owner)).filter(id => !seen.has(id));
        for (const id of added) seen.add(id);
        fixes.push(...added);
        queue.push(...added);
      }
    }
    return { members, fixes, reopenings, absorbed };
  }

  /** A run nobody measured: a container with no member receipt under it, which accounting reports as a gap. */
  function unmeasured(objectiveId, run) {
    return {
      version: 1, objectiveId, runId: run.id, sourceId: `run:${run.id}`, sourceSeq: 1, source: 'host', phase: 'closed', container: true,
      role: 'implementation', stepIndex: 0, attempt: 1, boardId: null, round: null, memberId: null, turn: null, sessionKey: null,
      startedAt: run.createdAt, endedAt: run.finishedAt ?? run.updatedAt, outcome: null, usage: null, cost: null,
      missing: [{ field: 'usage', reason: 'not_measured' }, { field: 'cost', reason: 'not_measured' }], supersedes: null,
    };
  }

  function receiptsOf(objectiveId, runId) {
    const stored = journal.read(runId);
    if (!stored) return [unmeasured(objectiveId, runOf(runId))];
    return stored.records.filter(record => record.kind === 'measurement').map(record => ({ ...record.body, objectiveId, runId }));
  }

  function closuresOf(runIds) {
    return runIds.flatMap(runId => runStore.quality.listEvents(runId)
      .filter(event => event.kind === 'closure' && event.body.stage === 'completion')
      .map(event => ({ ...event, runId }))).sort(inOrder);
  }

  /** The intake criteria, judged by the latest completion closure: what it cannot show as met is not met. */
  function criteriaOutcomes(criteria, closure) {
    if (!closure) return criteria.map(({ id }) => ({ id, outcome: 'unverified' }));
    const snapshot = runStore.quality.listSnapshots(closure.runId).find(item => item.id === closure.snapshotId);
    const listed = new Set((snapshot?.body.requirements ?? []).map(item => item.id));
    const open = new Set(openCheckIds(closure.body));
    const failed = new Set();
    if (closure.body.status === 'blocked') {
      const latest = new Map(runStore.quality.listEvents(closure.runId)
        .filter(event => event.kind === 'check' && event.body.candidateDigest === closure.body.candidateDigest)
        .map(event => [event.body.checkId, event.body.outcome]));
      for (const [id, outcome] of latest) if (outcome === 'fail') failed.add(id);
    }
    return criteria.map(({ id }) => {
      if (failed.has(id)) return { id, outcome: 'missed' };
      const met = closure.body.status !== 'blocked' && listed.has(id) && !open.has(id);
      // A request stated without criteria has one that no closure names: the closure status judges it.
      return { id, outcome: met || (id === REQUEST_CRITERION && closure.body.status === 'verified') ? 'met' : 'unverified' };
    });
  }

  function ownerWaits(runIds) {
    return runIds.flatMap(runId => {
      const boundaries = readRunClock(runId);
      return boundaries.flatMap((boundary, index) => (OWNER_WAIT.has(boundary.status)
        ? [{ startedAt: boundary.at, endedAt: boundaries[index + 1]?.at ?? null }] : []));
    });
  }

  function factsOf(objectiveId) {
    const { members, fixes, reopenings, absorbed } = familyOf(objectiveId);
    const memberRuns = members.map(runOf).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const memberRecords = members.flatMap(runId => journal.read(runId).records).sort(inOrder);
    const intake = memberRecords.find(record => record.kind === 'objective' && record.body.relation === 'intake')?.body;
    if (!intake) throw new Error(`objective projection: objective ${objectiveId} has no intake record`);
    const closures = closuresOf(members);
    const closure = closures.at(-1) ?? null;
    const verification = closure
      ? { id: closure.id, status: closure.body.status, at: closure.createdAt, candidateDigest: closure.body.candidateDigest }
      : NO_VERIFICATION;
    const decision = memberRecords.findLast(record => record.kind === 'acceptance');
    // A decision holds for the candidate it was made about and no other.
    const owner = decision && decision.body.verificationId === verification.id
      ? { decision: decision.body.decision, at: decision.createdAt, reason: decision.body.reason }
      : NO_OWNER;
    const latest = memberRuns.at(-1);
    const state = RUN_STATE[latest.status] ?? 'open';
    const runIds = [...memberRuns.map(run => run.id), ...fixes];
    const scopes = members.flatMap(runId => runStore.quality.listEvents(runId).filter(event => event.kind === 'scope')).sort(inOrder);
    return {
      // Decisions are recorded on the run that holds the verification they are about.
      verificationRunId: closure?.runId ?? null,
      scope: scopes.at(-1)?.body.scope ?? null,
      scopeRevision: memberRecords.findLast(record => record.kind === 'objective').body.scopeRevision,
      absorbed,
      facts: {
        objectiveId, project: memberRuns[0].project, purpose: intake.purpose, workflowId: intake.workflowId,
        registeredAt: intake.registeredAt, state, finishedAt: state === 'open' ? null : latest.finishedAt ?? latest.updatedAt,
        criteria: criteriaOutcomes(intake.criteria, closure), verification, owner, reopenings, ownerWait: ownerWaits(runIds),
        runIds, receipts: runIds.flatMap(runId => receiptsOf(objectiveId, runId)),
      },
    };
  }

  /** Intake that was refused before any run was recorded still belongs to the cohort. */
  function refusedFacts() {
    return requestStore.listObjectiveIntake()
      .filter(item => item.runId === null || !journal.read(item.runId))
      .map(item => ({
        scope: null,
        scopeRevision: 0,
        unstarted: true,
        facts: {
          objectiveId: item.runId ?? item.requestId, project: item.project, purpose: 'work', workflowId: item.workflowId,
          registeredAt: item.createdAt, state: item.state === 'failed' ? 'failed' : 'refused', finishedAt: item.createdAt,
          criteria: [], verification: NO_VERIFICATION, owner: NO_OWNER, reopenings: [], ownerWait: [],
          // A run id assigned to a refused start names no run.
          runIds: [], receipts: [],
        },
      }));
  }

  function wire(account, { facts, scope, scopeRevision }, runId) {
    return {
      objectiveId: facts.objectiveId, runId, runIds: facts.runIds, ...pick(account, VIEW_FIELDS), scope, scopeRevision,
    };
  }

  /** The stored journal of one run, or null when the run has no objective. */
  function journalOf(runId) {
    // The stores refuse an id that is no UUID; here it is simply a run that does not exist.
    return isUuid(runId) && runStore.get(runId) ? journal.read(runId) : null;
  }

  /** The revision an acceptance has to present: that of the run it will be recorded on. */
  function revisionFor(entry, stored) {
    return entry.verificationRunId ? journal.read(entry.verificationRunId).revision : stored.revision;
  }

  return {

    view(runId) {
      const stored = journalOf(runId);
      if (!stored) return null;
      const entry = factsOf(stored.objectiveId);
      const holds = journal.holds?.(runId) ?? [];
      const board = journal.board?.(runId) ?? null;
      const questions = journal.clarifications?.(runId) ?? [];
      const run = runOf(runId);
      const blocked = [...holds, ...questions].some(unresolved);
      const facts = blocked ? {
        ...entry.facts, verification: { ...NO_VERIFICATION, status: 'blocked' }, owner: NO_OWNER,
        ...(entry.facts.state === 'complete' ? { state: 'open', finishedAt: null } : {}),
        criteria: entry.facts.criteria.map(criterion => ({ ...criterion, outcome: 'unverified' })),
      } : entry.facts;
      const account = accountObjective(facts, { asOf: now(), windowDays: DEFAULT_WINDOW_DAYS });
      return { ...wire(account, entry, runId), revision: revisionFor(entry, stored),
        ...(board || holds.length ? { ready: board?.ready ?? null, held: board?.held ?? null, holds } : {}),
        ...(protectsDecisions(run) ? {
          ...clarificationSummary(questions, { ...account, held: board?.held ?? null }, run.status), work: journal.work?.(runId) ?? null,
        } : {}) };
    },

    /** Each run's records keep their own sequence, so a page is bound to one run and its snapshot. */
    records(runId) {
      const stored = journalOf(runId);
      if (!stored) return null;
      const closures = closuresOf([runId]);
      const own = stored.records.filter(record => record.kind !== 'closure');
      const records = [...own, ...closures.map(record => ({ ...record, kind: 'closure' }))].map(record => ({
        id: record.id, seq: record.seq, kind: RECORD_KINDS[record.kind], createdAt: record.createdAt,
        ...pick(record.body, RECORD_FIELDS[record.kind]),
      }));
      return [
        ...records,
        ...recoveryRecords(journal.recovery?.(runId) ?? [], (journal.answers?.(runId) ?? []).filter(event => event.body.version === 1)),
        ...clarificationRecords(journal.questionEvents?.(runId) ?? [], (journal.answers?.(runId) ?? []).filter(event => event.body.version === 2), runId),
        ...(boardRecords ? boardRecords.read(runId) : [
          ...projectStaffingRecords(readStaffing(runId)),
          ...projectReuseRecords(readReuse(runId)),
        ]),
      ];
    },

    /** Everything an acceptance is checked against, read in one synchronous pass. */
    acceptanceState(runId) {
      const stored = journalOf(runId);
      if (!stored) return null;
      const entry = factsOf(stored.objectiveId);
      const { facts } = entry;
      const blocked = facts.runIds.some(id => [...(journal.holds?.(id) ?? []), ...(journal.clarifications?.(id) ?? [])].some(unresolved));
      const decisions = journal.runsOf(stored.objectiveId)
        .flatMap(id => journal.read(id).records).filter(record => record.kind === 'acceptance');
      return {
        objectiveId: stored.objectiveId, recordOn: entry.verificationRunId ?? runId, revision: revisionFor(entry, stored),
        verification: blocked ? { ...facts.verification, status: 'blocked' } : facts.verification, owner: facts.owner,
        operation: operationId => decisions.find(record => record.body.operationId === operationId)?.body ?? null,
      };
    },

    cohort({ project, workflowId, purpose, from, to, windowDays }) {
      const asOf = now();
      const objectiveIds = [...new Set(journal.runIds().map(runId => journal.read(runId).objectiveId))];
      const measured = objectiveIds.map(factsOf);
      const absorbed = new Set(measured.flatMap(entry => [...entry.absorbed]));
      const entries = [...measured.filter(entry => !absorbed.has(entry.facts.objectiveId)), ...refusedFacts()]
        .filter(entry => workflowId === undefined || entry.facts.workflowId === workflowId);
      const result = accountCohort(entries.map(entry => entry.facts),
        { asOf, from, to, windowDays, purpose, ...(project !== undefined && { project }) });
      const byId = new Map(entries.map(entry => [entry.facts.objectiveId, entry]));
      return {
        asOf,
        windowDays,
        summary: pick(result.summary, SUMMARY_FIELDS),
        data: result.data.map(account => {
          const entry = byId.get(account.objectiveId);
          const { gaps, ...objective } = wire(account, entry, entry.unstarted ? null : account.objectiveId);
          return objective;
        }),
      };
    },
  };
}
