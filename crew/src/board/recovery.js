/**
 * The repair ledger of an adaptive round: one chain per rule that failed, with every attempt at it.
 * It decides who may repair next, holds a rule after its last attempt, and applies the owner's
 * answer once (Spec §7.2 and §7.3). The rules themselves are pure, in ../recovery.js.
 */
import { createHash } from 'node:crypto';
import { roundBudget } from '../budget.js';
import { demand, isObject, text } from '../guard.js';
import { advance, authorise, casesWithoutRegression, diagnosisProblem, foldChains, holdScope, matchRule, pickSpecialist } from '../recovery.js';
import { asksFor, grants, LIMIT_REACHED } from '../service-questions.js';
import { claimableOf } from '../staffing.js';
import { checkedLink } from '../turn-origin.js';
import { Refused } from './errors.js';
import { checkedRecord, detailOf, validateDiagnosis, validateReconcile, validateRecoveryLine, validateUnable } from './recovery-records.js';
import { insert, readRows, RECOVERY_KINDS, update } from './rows.js';

const REPORTER = 'reporter';
const GONE = ['retired', 'failed'];
const OVER = ['merged', 'dropped'];
const MOST_REMAINING = 30;
const PLACES = ' members ';
const REPLACED = 'Closed without an answer: the blocked repair was asked about again or is over.';
const REASONS = {
  specialist_failed: 'Three automatic attempts (initial fix, redesign, and a fresh specialist) all failed.',
  no_specialist: 'Two automatic attempts (initial fix and redesign) failed, and no other member is available to retry.',
  owner_attempt_failed: 'The retry you approved also failed.',
};
const OPTIONS = [
  'Try again with my instructions (describe what to change)',
  'Narrow the requirement and try again (describe what to relax)',
  'Revert to the previous behaviour',
];

const cut = (value, most) => (value.length <= most ? value : `${value.slice(0, most - 6)} (cut)`);
const oneLine = (value, most) => cut(value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim(), most);
const same = value => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const sorted = value => JSON.stringify(value, (_key, entry) => isObject(entry)
  ? Object.fromEntries(Object.keys(entry).sort().map(name => [name, entry[name]])) : entry);
const digestOf = value => createHash('sha256').update(sorted(value)).digest('hex');
const duration = ms => {
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

/** Count the union of one member's turns inside the assignment window, including an open turn. */
export function activeTurnMs(db, runId, round, assignee, since, until) {
  const turns = readRows(db, 'turns', { run_id: runId, round, member_id: assignee });
  const unseen = new Set(readRows(db, 'events', { run_id: runId, kind: 'turn_unseen' }).map(row => row.subject));
  let activeMs = 0;
  let coveredUntil = since;
  for (const turn of turns.sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at))) {
    // Closed by the next start of a crew that was killed: nobody knows when its work ended.
    if (unseen.has([turn.round, turn.member_id, turn.number].join(':'))) continue;
    const start = Math.max(coveredUntil, Date.parse(turn.started_at));
    const end = turn.ended_at === null ? until : Math.min(until, Date.parse(turn.ended_at));
    activeMs += Math.max(0, end - start);
    coveredUntil = Math.max(coveredUntil, end);
  }
  return activeMs;
}

/** The one REPAIR_RECOVERY record of a brief, or null. Only a workflow's brief declares one. */
export function recoveryLine(brief, link) {
  if (link === null) return null;
  const { workflowRunId } = checkedLink(link);
  const lines = brief.split(/\r?\n/).filter(line => /^REPAIR_RECOVERY(?:\s|$)/.test(line));
  if (lines.length === 0) return null;
  if (lines.length !== 1) throw new Refused('Expected one REPAIR_RECOVERY record.');
  let value;
  try {
    value = JSON.parse(lines[0].slice('REPAIR_RECOVERY '.length));
  } catch {
    throw new Refused('REPAIR_RECOVERY must contain JSON.');
  }
  try {
    validateRecoveryLine(value);
  } catch (error) {
    throw new Refused(error.message);
  }
  if (value.workflowRunId !== workflowRunId) throw new Refused('REPAIR_RECOVERY must name the workflow run of this brief.');
  return value;
}

export function createRecovery({
  db, now, transaction, currentLink, resting, cooldowns, context, runOf, rawPieces, piecesOf, comparable, unitsOf, roundIssueIds, membersOf, demandBuilder,
  addQuestion, setPiece, setMember, post, newMember, retireMember, reservePiece, nextNumber, event, startedIn, answeredQuestions,
  observeStaffing, addNote, folderOf, heldUnits = () => [],
}) {
  const time = () => now().toISOString();

  // ---- the journal -------------------------------------------------------------------------

  function records(runId) {
    if (readRows(db, 'events', { run_id: runId, kind: 'repair_chain' }).length === 0) return [];
    return RECOVERY_KINDS.filter(kind => kind !== 'recovery_scope').flatMap(kind => readRows(db, 'events', { run_id: runId, kind }))
      .sort((a, b) => a.id - b.id)
      .map(row => ({ seq: row.id, at: row.at, kind: row.kind, subject: row.subject, actor: row.actor, body: checkedRecord(row) }));
  }
  /**
   * The workflow the round belongs to. A crew that is started again has none until its next brief,
   * and the host reads only records that name its workflow: they keep the link of the round's last one.
   */
  const linkOf = run => currentLink() ?? RECOVERY_KINDS.flatMap(kind => readRows(db, 'events', { run_id: run.id, kind }))
    .sort((a, b) => a.id - b.id).map(checkedRecord).findLast(one => one.round === run.round && one.link !== null)?.link ?? null;
  const write = (run, actor, kind, subject, fields) => insert(db, 'events', {
    run_id: run.id, at: time(), actor, kind, subject, detail: detailOf(kind, { link: linkOf(run), round: run.round, ...fields }),
  });

  /** The chains still open, by rule. One found to be the same as another lives on in that other. */
  function read(runId) {
    const all = records(runId);
    const chains = all.length ? foldChains(all) : new Map();
    const joined = new Set(all.filter(one => one.kind === 'repair_reconciled' && one.body.sameAs !== null).map(one => one.subject));
    const known = [...chains.values()].filter(chain => !joined.has(chain.id));
    return { all, live: known.filter(chain => chain.state !== 'resolved'), resolved: known.filter(chain => chain.state === 'resolved') };
  }
  const chainOf = (runId, ruleId) => {
    const found = read(runId).live.find(chain => chain.id === ruleId);
    demand(found, `the repair ledger has no open rule ${ruleId}`);
    return found;
  };
  const chainOfPiece = (runId, pieceId) => read(runId).live.find(chain => chain.pieces.includes(pieceId)) ?? null;
  const generationOf = (runId, pieceId) => readRows(db, 'events', { run_id: runId, kind: 'claim', subject: pieceId }).length;

  const lastSeq = (all, ruleId, test) => all.findLast(one => one.subject === ruleId && test(one))?.seq ?? 0;
  /** The diagnosis given since the last attempt ended: each new attempt needs its own. */
  function diagnosisOf(all, ruleId) {
    const ended = lastSeq(all, ruleId, one => one.kind === 'repair_outcome' && ['failed', 'unable'].includes(one.body.result));
    return all.findLast(one => one.subject === ruleId && one.kind === 'repair_diagnosis' && one.seq > ended)?.body ?? null;
  }

  /** Every attempt with the approach its diagnosis named. */
  function attemptsOf(all, chain) {
    const mine = all.filter(one => one.subject === chain.id);
    return chain.attempts.map(({ n, stage, assignee, result, evidence }) => {
      const begun = mine.find(one => one.kind === 'repair_attempt' && one.body.n === n);
      const before = mine.findLast(one => one.kind === 'repair_outcome' && one.seq < begun.seq)?.seq ?? 0;
      const ended = mine.findLast(one => one.kind === 'repair_outcome' && one.body.n === n);
      const approach = mine.findLast(one => one.kind === 'repair_diagnosis' && one.seq > before && one.seq < (ended?.seq ?? Infinity))?.body.approach ?? null;
      return { n, stage, assignee, approach, result, evidence };
    });
  }

  /** The last assignee works only until merge or release. Verify may settle the attempt much later. */
  function attemptTime(runId, all, ruleId, { n, assignee }) {
    const mine = all.filter(one => one.subject === ruleId && one.body.n === n);
    const assignments = mine.filter(one => one.kind === 'repair_attempt');
    const assigned = assignments.at(-1);
    const outcomes = mine.filter(one => one.kind === 'repair_outcome');
    // A missing replacement can put an attempt on hold while it is still open.
    const asOf = outcomes.length ? Date.parse(outcomes.at(-1).at) : now().getTime();
    const until = outcomes.length ? Date.parse(outcomes[0].at) : asOf;
    const elapsedMs = Math.max(0, asOf - Date.parse(assignments[0].at));
    const activeMs = activeTurnMs(db, runId, assigned.body.round, assignee, Date.parse(assigned.at), until);
    return `${duration(activeMs)} active, ${duration(elapsedMs)} elapsed`;
  }

  // ---- who may do what ----------------------------------------------------------------------

  function crewOf(run, pieces) {
    const rested = resting(run.id);
    return membersOf(run.id).filter(member => member.id !== REPORTER).map(({ id, status, config }) => ({
      id, status, resting: rested.has(id), pieceId: pieces.find(piece => piece.claimed_by === id)?.id ?? null, config,
    }));
  }
  /** Whether this member may go on with the rule: the open attempt is theirs, or the next one may be. */
  function permit(chain, members, memberId) {
    const last = chain.attempts.at(-1);
    if (chain.state === 'active' && last.assignee === memberId && present(members, memberId)) return { ok: true, reason: null, replaces: null };
    return authorise({ chain, members, memberId });
  }
  const present = (members, id) => members.some(member => member.id === id && !GONE.includes(member.status));
  /** The specialist's place is due: nobody has it, or whoever had it is gone. */
  const specialistDue = (chain, members) => chain.stage === 'specialist'
    && (chain.state === 'ready' || (chain.state === 'active' && !present(members, chain.attempts.at(-1).assignee)));

  /**
   * `held`: the rule that blocks a piece. `reserved`: the rule whose specialist or reconciliation it
   * waits for. `takers`: the members it may go to, or null for any.
   */
  function marked(run, pieces) {
    const { live } = read(run.id);
    if (live.length === 0) return pieces.map(piece => ({ ...piece, held: null, reserved: null, takers: null }));
    const members = crewOf(run, pieces);
    const able = members.filter(member => !GONE.includes(member.status));
    const held = new Map();
    for (const { ruleId, pieces: own, dependants } of scopes(pieces, live)) {
      for (const id of [...own, ...dependants]) if (!held.has(id)) held.set(id, ruleId);
    }
    return pieces.map(piece => {
      const chain = live.find(one => one.pieces.includes(piece.id));
      const marks = { held: held.get(piece.id) ?? null, reserved: null, takers: null };
      if (!chain || piece.status !== 'open' || marks.held) return { ...piece, ...marks };
      if (chain.state === 'uncertain' || specialistDue(chain, members)) return { ...piece, ...marks, reserved: chain.id };
      const takers = able.filter(member => permit(chain, members, member.id).ok).map(member => member.id);
      return { ...piece, ...marks, takers: takers.length === able.length ? null : takers };
    });
  }

  function scopes(pieces, live) {
    return live.filter(chain => chain.state === 'held').map(chain => {
      const own = pieces.filter(piece => chain.pieces.includes(piece.id) && !OVER.includes(piece.status)).map(piece => piece.id);
      const { dependants, free } = holdScope({ pieces, heldIds: own });
      return { ruleId: chain.id, pieces: own, dependants, free };
    });
  }

  // ---- chains --------------------------------------------------------------------------------

  /** Who merged the work, when that names one member; else the only member that merged any. */
  function ownerOf(run, pieceIds) {
    const merges = readRows(db, 'events', { run_id: run.id, kind: 'merged_by' }).filter(one => one.actor !== REPORTER);
    const authors = rows => new Set(rows.map(one => one.actor));
    const linked = authors(merges.filter(one => pieceIds.includes(one.subject)));
    const found = linked.size > 0 ? linked : authors(merges);
    return found.size === 1 ? [...found][0] : null;
  }
  const piecesOfIssues = (run, issueIds) => readRows(db, 'events', { run_id: run.id, kind: 'piece_issue' })
    .filter(one => issueIds.includes(one.detail)).map(one => one.subject);

  function link(run, actor, ruleId, type, value) {
    write(run, actor, 'repair_link', ruleId, { type, value });
  }

  /** What a report adds to a rule. Its evidence id is always kept, so that the same report counts once. */
  function learn(run, actor, ruleId, { key, checkIds = [], issueIds = [], cases, evidence }) {
    const chain = chainOf(run.id, ruleId);
    if (same(key) !== same(chain.key) && !chain.aliases.some(alias => same(alias) === same(key))) link(run, actor, ruleId, 'alias', key);
    for (const id of checkIds) if (!chain.checkIds.includes(id)) link(run, actor, ruleId, 'check', id);
    for (const id of issueIds) if (!chain.issueIds.includes(id)) link(run, actor, ruleId, 'issue', id);
    const before = new Map(chain.cases.map(one => [same(one.name), one]));
    const fresh = cases.filter(one => {
      const old = before.get(same(one.name));
      return !old || (old.outcome === 'pass' && one.outcome === 'fail');
    });
    const seen = read(run.id).all.some(one => one.subject === ruleId && one.body.evidence === evidence);
    if (fresh.length === 0 && !seen) {
      const failing = [...cases, ...chain.cases].find(one => one.outcome === 'fail');
      fresh.push({ name: failing ? before.get(same(failing.name))?.name ?? failing.name : oneLine(key, 120), outcome: 'fail' });
    }
    for (const { name, outcome } of fresh) write(run, actor, 'repair_example', ruleId, { name, outcome, evidence });
  }

  function open(run, actor, { key, risk, source, originalOwner, prior = null, reopens = null, ...report }) {
    const id = `R${nextNumber(run.id, 'rule', 1)}`;
    write(run, actor, 'repair_chain', id, {
      key, risk, source, originalOwner, reopens: reopens?.id ?? null,
      episode: reopens ? reopens.episode + 1 : prior?.episode ?? 1, used: prior?.used ?? 0, priorFailed: prior?.failed ?? [],
    });
    learn(run, actor, id, { key, ...report });
    return id;
  }

  /** The open rule a report is about; without one, a new chain, or one to reconcile first. */
  function find(run, given) {
    const { live, resolved } = read(run.id);
    const found = matchRule({ given, chains: live });
    if (found.match !== 'new') return { ...found, live };
    // Only a verified rule is over: the same failure after that is another episode of it.
    const earlier = matchRule({ given, chains: resolved });
    const before = earlier.match === 'same' ? resolved.find(chain => chain.id === earlier.ruleId) : null;
    const latest = before && resolved.filter(chain => same(chain.key) === same(before.key)).at(-1);
    return { match: 'new', ruleId: null, reopens: latest ?? before, live };
  }

  /** Ends the open attempt. Returns the hold that follows, to be placed once the report is recorded. */
  function end(run, actor, ruleId, { result, evidence, reason = null }) {
    const chain = chainOf(run.id, ruleId);
    const moved = advance(chain, { result, evidence });
    if (!moved.changed) return null;
    write(run, actor, 'repair_outcome', ruleId, { n: chain.attempts.at(-1).n, result, evidence, reason });
    return moved.hold;
  }

  function askAgain(run, ruleId, generation, reason) {
    const { all, live } = read(run.id);
    const chain = live.find(one => one.id === ruleId);
    const failing = chain.cases.filter(one => one.outcome === 'fail').map(one => one.name);
    const attempts = attemptsOf(all, chain);
    const { dependants } = holdScope({
      pieces: rawPieces(run), heldIds: rawPieces(run).filter(piece => chain.pieces.includes(piece.id) && !OVER.includes(piece.status)).map(piece => piece.id),
    });
    const question = cut([
      `Repair blocked: ${ruleId} — ${oneLine(chain.key, 120)}`,
      REASONS[reason],
      chain.risk ? `Risk: ${oneLine(chain.risk, 120)}` : null,
      `Still failing: ${failing.map(name => oneLine(name, 60)).join('; ') || 'not named'}`,
      dependants.length ? `Blocked downstream: ${dependants.join(', ')}` : null,
      ...attempts.map(one => `- Attempt ${one.n} (${one.stage}, ${one.assignee}, ${attemptTime(run.id, all, ruleId, one)}): ${oneLine(one.approach ?? 'no specific approach recorded', 90)}: ${one.result ?? 'not finished'}`),
    ].filter(Boolean).join('\n'), 1000);
    const questionId = addQuestion(run, 'service', { question, recommended: 'Pick an option or explain what to change (your reply allows one more repair attempt).', options: OPTIONS });
    write(run, 'service', 'repair_hold', ruleId, {
      generation, reason, questionId, question, options: OPTIONS, remaining: failing.slice(0, MOST_REMAINING), attempts: attempts.length,
    });
    return questionId;
  }
  const hold = (run, ruleId, found) => found && askAgain(run, ruleId, found.generation, found.reason);

  const closeQuestion = (run, id) => {
    const [row] = readRows(db, 'questions', { run_id: run.id, id });
    if (row?.answer === null) update(db, 'questions', { run_id: run.id, id }, { answer: REPLACED, answered_at: time() });
  };

  // ---- what a brief says ----------------------------------------------------------------------

  /** Takes in what Verify found, in the round's own transaction. The same attempt changes nothing again. */
  function takeBrief(run, brief, scope) {
    const line = recoveryLine(brief, scope);
    if (line === null) return;
    const evidence = `verify:${line.workflowRunId}:${line.stepIndex}:${line.attempt}`;
    const known = new Set(read(run.id).all.filter(one => one.body.evidence === evidence).map(one => one.subject));
    const moved = new Set();
    const holds = new Map();
    for (const { key, checkIds, issueIds, risk, cases, prior } of line.rules) {
      const report = { key, checkIds, issueIds, cases, evidence };
      const { match, ruleId, candidates, reopens, live } = find(run, { key, checkIds, cases });
      if (match === 'same') {
        // Several cases or names of one rule in one attempt are one failure.
        if (!known.has(ruleId) && !moved.has(ruleId) && live.find(chain => chain.id === ruleId).state === 'awaiting') {
          holds.set(ruleId, end(run, 'service', ruleId, { result: 'failed', evidence }));
        }
        moved.add(ruleId);
        learn(run, 'service', ruleId, report);
        continue;
      }
      if (reopens && known.has(reopens.id)) continue;
      const originalOwner = reopens?.originalOwner ?? ownerOf(run, piecesOfIssues(run, issueIds));
      const id = open(run, 'service', { ...report, risk, source: 'verify', originalOwner, reopens, prior: reopens || match === 'uncertain' ? null : prior });
      moved.add(id);
      if (match === 'uncertain') write(run, 'service', 'repair_uncertain', id, { candidates });
      else if (!reopens && prior?.used === 3) holds.set(id, { generation: 1, reason: 'specialist_failed' });
    }
    for (const [ruleId, found] of holds) hold(run, ruleId, found);
    for (const key of line.verified) {
      const chain = read(run.id).live.find(one => [one.key, ...one.aliases].some(name => same(name) === same(key)));
      if (!chain || moved.has(chain.id) || known.has(chain.id)) continue;
      write(run, 'service', 'repair_outcome', chain.id, { n: chain.attempts.at(-1)?.n ?? chain.used + 1, result: 'verified', evidence, reason: null });
      if (chain.hold && !chain.hold.answered) closeQuestion(run, chain.hold.questionId);
    }
  }

  /** A hold outlives its round: the new one asks again, under the same generation. */
  function renewHolds(run) {
    for (const { id, hold: open_, state } of read(run.id).live) {
      if (state !== 'held' || readRows(db, 'questions', { run_id: run.id, id: open_.questionId })[0]?.round === run.round) continue;
      closeQuestion(run, open_.questionId);
      askAgain(run, id, open_.generation, open_.reason);
    }
  }

  /** The generation each open recovery question asks for, by question id. */
  const asking = runId => new Map(read(runId).live.filter(chain => chain.state === 'held').map(chain => [chain.hold.questionId, chain.hold.generation]));
  const withChains = (run, pieces) => {
    const { live } = read(run.id);
    return pieces.map(piece => ({ ...piece, recovery: live.find(chain => chain.pieces.includes(piece.id)) ?? null }));
  };

  // ---- pieces -----------------------------------------------------------------------------------

  function ruleOfIssues(run, issueIds = []) {
    const { live } = read(run.id);
    const rules = issueIds.map(id => live.findLast(chain => chain.issueIds.includes(id))?.id ?? null);
    const found = new Set(rules);
    if (found.size > 1) throw new Refused('The issues of one piece must belong to one repair rule. Add a piece for each rule.');
    return live.find(chain => chain.id === rules[0]) ?? null;
  }

  /** A piece with declared issues joins the chain of their rule. */
  function joinIssues(run, actor, pieceId, issueIds) {
    const chain = ruleOfIssues(run, issueIds);
    if (!chain) return;
    if (chain.state === 'awaiting') {
      throw new Refused(`The repair of ${chain.id} (${chain.key}) is merged and waits for its retest. Only a reporter that sees it fail again can add to it.`);
    }
    link(run, actor, chain.id, 'piece', pieceId);
  }

  /**
   * A repair found inside the crew, with its premise: the same chain as Verify's finding of that
   * failure, so that both use one attempt.
   */
  function joinRule(run, actor, piece, premise, { issueIds = [], repairs = [], findings = [] } = {}) {
    const { key, cases, review } = premise;
    const evidence = `crew:${run.round}:${piece.id}`;
    const declared = ruleOfIssues(run, issueIds);
    const found = find(run, { key, checkIds: [], cases });
    if (declared && found.match === 'same' && found.ruleId !== declared.id) {
      throw new Refused(`These issues belong to ${declared.id} (${declared.key}), and the premise describes ${found.ruleId}. Add a piece for each rule.`);
    }
    let ruleId = declared?.id ?? (found.match === 'same' ? found.ruleId : null);
    let ended = null;
    if (ruleId) {
      if (chainOf(run.id, ruleId).state === 'awaiting') ended = end(run, actor, ruleId, { result: 'failed', evidence });
      learn(run, actor, ruleId, { key, cases, evidence });
    } else {
      const own = `${run.id}/`;
      const originals = [...repairs, ...findings.flatMap(one => one.originalIds).filter(id => id.startsWith(own)).map(id => id.slice(own.length))];
      ruleId = open(run, actor, {
        key, cases, evidence, risk: null, source: 'crew', originalOwner: found.reopens?.originalOwner ?? ownerOf(run, originals), reopens: found.reopens ?? null,
      });
      if (found.match === 'uncertain') write(run, actor, 'repair_uncertain', ruleId, { candidates: found.candidates });
    }
    link(run, actor, ruleId, 'piece', piece.id);
    hold(run, ruleId, ended);
    const chain = chainOf(run.id, ruleId);
    // A reviewed premise is the diagnosis of the next approach. A specialist makes its own.
    if (review && (chain.stage === 'redesign' || (actor !== REPORTER && chain.stage !== 'repair'))) {
      record(run, actor, chain, {
        missed: review.assumption, approach: review.change, why: review.change, callers: review.callers,
        regressions: chain.cases.map(({ name }) => ({ case: name, test: name })),
      });
    }
    return ruleId;
  }

  /** The holder of a piece whose rule became known only now keeps it only if the attempt is theirs. */
  function seat(run, member, piece) {
    const chain = chainOfPiece(run.id, piece.id);
    if (!chain || chain.state === 'uncertain') return true;
    const pieces = rawPieces(run);
    const members = crewOf(run, pieces);
    if (chain.state !== 'held' && !specialistDue(chain, members)) {
      const { ok, replaces } = permit(chain, members, member.id);
      if (ok) {
        begin(run, member.id, chain, member.id, replaces);
        return true;
      }
    }
    observeStaffing(run, piece, 'released');
    setPiece(run, piece.id, { status: 'open', claimed_by: null, turns_used: 0 });
    event(run.id, 'service', 'release', piece.id, `${chain.id} goes to another member`);
    return false;
  }

  /** Opens the attempt, or gives the open one to a replacement. A second piece of it opens nothing. */
  function begin(run, actor, chain, memberId, replaces) {
    const last = chain.attempts.at(-1);
    const going = chain.state === 'active';
    if (going && last.assignee === memberId) return;
    write(run, actor, 'repair_attempt', chain.id, {
      n: going ? last.n : (last?.n ?? chain.used) + 1, stage: chain.stage, assignee: memberId, replaces: going ? last.assignee : replaces ?? null,
      pieces: rawPieces(run).filter(piece => chain.pieces.includes(piece.id) && !OVER.includes(piece.status)).map(piece => piece.id),
    });
  }

  /** Why this member may not claim the piece, or null; `begins` opens the attempt once it is claimed. */
  function claiming(run, member, piece) {
    const chain = chainOfPiece(run.id, piece.id);
    if (piece.held) return { problem: `${piece.held} is blocked until the owner answers its question` };
    if (!chain) return { problem: null, begins: () => {} };
    if (chain.state === 'uncertain') return { problem: `${chain.id} may be a rule that is already being repaired: settle that with \`crew reconcile\` first` };
    const members = crewOf(run, rawPieces(run));
    if (specialistDue(chain, members)) return { problem: `${chain.id} is reserved for a fresh specialist, whom the crew chooses` };
    const { ok, reason, replaces } = permit(chain, members, member.id);
    return ok ? { problem: null, begins: () => begin(run, member.id, chain, member.id, replaces) } : { problem: `${chain.id}: ${reason}` };
  }

  function demandFinishable(run, member, piece) {
    const { all, live } = read(run.id);
    const chain = live.find(one => one.pieces.includes(piece.id));
    if (!chain) return;
    if (chain.state === 'uncertain') throw new Refused(`Settle first with \`crew reconcile\` whether ${chain.id} is a rule that is already being repaired.`);
    if (chain.state !== 'active' || chain.attempts.at(-1).assignee !== member.id) throw new Refused(`The attempt at ${chain.id} is not yours any more.`);
    if (chain.stage !== 'repair' && !diagnosisOf(all, chain.id)) {
      throw new Refused(`An earlier repair of ${chain.id} (${chain.key}) failed. Record what it missed and your changed approach with \`crew diagnose --file <file>\` before finishing.`);
    }
    const missing = chain.stage === 'repair' ? [] : casesWithoutRegression(chain, diagnosisOf(all, chain.id));
    if (missing.length > 0) {
      throw new Refused(`${chain.id} (${chain.key}) also fails or must be kept in cases found after your diagnosis: ${missing.join(', ')}. Record it again with \`crew diagnose --file <file>\`, with a regression for every case, before finishing. The approach may stay the same.`);
    }
  }

  /** The attempt is merged once all its pieces are. */
  function merged(run, pieceId) {
    const chain = chainOfPiece(run.id, pieceId);
    if (chain?.state !== 'active') return;
    const left = rawPieces(run).some(piece => chain.pieces.includes(piece.id) && !OVER.includes(piece.status));
    if (left) return;
    write(run, 'service', 'repair_outcome', chain.id, { n: chain.attempts.at(-1).n, result: 'merged', evidence: `merged:${pieceId}`, reason: null });
  }

  function demandKept(run, piece, changes = null) {
    const all = piecesOf(run);
    const { live } = read(run.id);
    const guarded = id => live.some(chain => chain.pieces.includes(id));
    if (changes === null) {
      if (guarded(piece.id)) throw new Refused(`${piece.id} repairs a rule that is still open and cannot be dropped: use \`crew unable\` if it cannot be done`);
      if (piece.held) throw new Refused(`${piece.id} waits for ${piece.held} and cannot be dropped`);
      return;
    }
    const before = [...piece.depends_on, ...piece.merge_after];
    const after = [...changes.depends_on ?? piece.depends_on, ...changes.merge_after ?? piece.merge_after];
    const lost = before.filter(id => !after.includes(id)).find(id => {
      const other = all.find(one => one.id === id);
      return other && !OVER.includes(other.status) && (guarded(id) || other.held);
    });
    if (lost) throw new Refused(`${piece.id} must go on waiting for ${lost}, ${guarded(lost) ? 'whose repair is still open' : 'which waits for the owner'}`);
  }

  // ---- the member's commands ---------------------------------------------------------------------

  /** The rule whose attempt this member has, by the piece it holds. */
  function mine(who) {
    const { run, member } = context(who);
    demandBuilder(member);
    const piece = rawPieces(run).find(one => one.claimed_by === member.id && one.status === 'claimed');
    const chain = piece && chainOfPiece(run.id, piece.id);
    if (!chain) throw new Refused('you hold no piece that repairs a rule: see crew status');
    if (chain.state !== 'active' || chain.attempts.at(-1).assignee !== member.id) throw new Refused(`the attempt at ${chain.id} is not yours`);
    return { run, member, piece, chain };
  }

  function record(run, actor, chain, diagnosis) {
    const digest = digestOf(diagnosis);
    const earlier = diagnosisOf(read(run.id).all, chain.id);
    if (earlier?.digest === digest) return true;
    // A case found since is a new condition: the diagnosis of this attempt may be extended to it
    // under the same approach. Those of the attempts that failed still count as used.
    const extended = earlier !== null && casesWithoutRegression(chain, earlier).length > 0;
    const against = extended ? { ...chain, diagnoses: chain.diagnoses.filter(one => same(one.approach) !== same(earlier.approach)) } : chain;
    const problem = diagnosisProblem({ chain: against, diagnosis: { digest, ...diagnosis } });
    if (problem) throw new Refused(problem);
    write(run, actor, 'repair_diagnosis', chain.id, { digest, ...diagnosis });
    return false;
  }

  const diagnose = (who, input) => transaction(() => {
    validateDiagnosis(input);
    const { run, member, chain } = mine(who);
    const { rule, ...diagnosis } = input;
    if (rule !== chain.id) throw new Refused(`you repair ${chain.id}, not ${rule}`);
    if (chain.stage === 'repair') throw new Refused(`${chain.id} has no failed attempt yet: repair it, and diagnose only if that fails`);
    const replayed = record(run, member.id, chain, diagnosis);
    return { rule, stage: chain.stage, replayed, next: 'Write the regressions first, then build the changed approach.' };
  });

  /** Ends the attempt without a result. The piece is free for the next stage, its turns counted anew. */
  function giveUp(run, piece, chain, actor, { evidence, reason }) {
    observeStaffing(run, piece, 'released');
    setPiece(run, piece.id, { status: 'open', claimed_by: null, turns_used: 0 });
    event(run.id, actor, 'release', piece.id, reason);
    hold(run, chain.id, end(run, actor, chain.id, { result: 'unable', evidence, reason: oneLine(reason, 500) }));
    return chainOf(run.id, chain.id);
  }

  const unable = (who, input) => transaction(() => {
    validateUnable(input);
    const { run, member, piece, chain } = mine(who);
    const { stage, state } = giveUp(run, piece, chain, member.id, {
      evidence: `unable:${piece.id}:${generationOf(run.id, piece.id)}`, reason: `${input.reason}. Evidence: ${input.evidence}`,
    });
    return { rule: chain.id, piece: piece.id, stage, state, next: 'You no longer hold it. See crew status for other work.' };
  });

  /** A piece the service takes back after all its turns. Returns whether it belonged to an attempt. */
  function outOfTurns(run, piece, reason) {
    const chain = chainOfPiece(run.id, piece.id);
    if (chain?.state !== 'active') return false;
    giveUp(run, piece, chain, 'service', { evidence: `turns:${piece.id}:${generationOf(run.id, piece.id)}`, reason });
    return true;
  }

  function demandReleasable(run, piece) {
    const chain = chainOfPiece(run.id, piece.id);
    if (chain) throw new Refused(`${piece.id} is an attempt to repair ${chain.id}: finish it, or say why it cannot be done with \`crew unable --file <file>\``);
  }

  const reconcile = (who, input) => transaction(() => {
    validateReconcile(input);
    const { run, member } = context(who);
    demandBuilder(member);
    const { rule, sameAs, reason } = input;
    const { all, live } = read(run.id);
    const chain = live.find(one => one.id === rule);
    if (chain?.state !== 'uncertain') throw new Refused(`${rule} has nothing to reconcile`);
    const { candidates } = all.findLast(one => one.kind === 'repair_uncertain' && one.subject === rule).body;
    if (sameAs !== null && !candidates.includes(sameAs)) throw new Refused(`${rule} can only be the same as ${candidates.join(', ')}`);
    const target = sameAs === null ? null : live.find(one => one.id === sameAs);
    if (sameAs !== null && !target) throw new Refused(`${sameAs} is verified: ${rule} is a rule of its own now`);
    // The failure that raised the doubt is one of the rule it turns out to be.
    let ended = null;
    if (target?.state === 'awaiting') {
      const { evidence } = all.find(one => one.kind === 'repair_example' && one.subject === rule).body;
      const seen = all.some(one => one.subject === sameAs && one.body.evidence === evidence);
      if (!seen) ended = end(run, member.id, sameAs, { result: 'failed', evidence });
    }
    write(run, member.id, 'repair_reconciled', rule, { sameAs, reason });
    hold(run, sameAs, ended);
    const settled = chainOf(run.id, sameAs ?? rule);
    for (const piece of rawPieces(run).filter(one => one.status === 'claimed' && settled.pieces.includes(one.id))) {
      seat(run, membersOf(run.id).find(one => one.id === piece.claimed_by), piece);
    }
    const { stage, state } = chainOf(run.id, settled.id);
    return { rule: settled.id, stage, state, next: 'See crew status for who repairs it.' };
  });

  // ---- the specialist ------------------------------------------------------------------------------

  function workersOf(run, chain) {
    const touched = ['claim', 'merged_by'].flatMap(kind => readRows(db, 'events', { run_id: run.id, kind }))
      .filter(one => chain.pieces.includes(one.subject)).map(one => one.actor);
    const assigned = read(run.id).all.filter(one => one.kind === 'repair_attempt' && one.subject === chain.id).map(one => one.body.assignee);
    return [...new Set([...touched, ...assigned, ...(chain.originalOwner ? [chain.originalOwner] : [])])];
  }

  const handoff = (chain, attempts, piece) => cut([
    `You are the fresh specialist for ${chain.id}: ${chain.key}. You hold ${piece.id} and have one attempt.`,
    `Reproductions: ${chain.cases.map(one => `${one.name} (${one.outcome})`).join('; ')}`,
    ...chain.priorFailed.map(one => `Failed before (${one.stage}): ${one.approach}`),
    ...attempts.filter(one => ['failed', 'unable'].includes(one.result)).map(one => `Failed (${one.stage}, ${one.assignee}): ${one.approach ?? 'the first repair'}`),
    'Read `crew status`, then record your own `crew diagnose` before you edit.',
  ].join('\n'), 2000);

  const reply = (action, chain, piece, fields = {}) => ({ action, ruleId: chain.id, pieceId: piece.id, ...fields });

  /** The attempt waits for the owner to allow more. The stage stays due and nothing is used up. */
  function pending(run, chain, piece, shortfall) {
    const { all } = read(run.id);
    const since = lastSeq(all, chain.id, one => ['repair_attempt', 'repair_outcome'].includes(one.kind));
    const known = all.findLast(one => one.kind === 'repair_pending' && one.subject === chain.id && one.seq > since && one.body.round === run.round);
    if (known?.body.shortfall !== shortfall) write(run, 'service', 'repair_pending', chain.id, { stage: 'specialist', shortfall, questionId: null });
    else if (shortfall === 'total') {
      const refused = placeQuestions(run.id).some(one => one.created_at >= known.at && !grants(one.answer));
      if (refused) return withoutSpecialist(run, chain, piece);
    }
    return reply('capacity', chain, piece, { shortfall });
  }
  const placeQuestions = runId => answeredQuestions(runId).filter(one => asksFor(one, LIMIT_REACHED) && one.question.includes(PLACES));

  function withoutSpecialist(run, chain, piece) {
    const questionId = askAgain(run, chain.id, (chain.hold?.generation ?? 0) + 1, 'no_specialist');
    return reply('hold', chain, piece, { questionId });
  }

  /**
   * Gives the next due specialist's place to one member, in one transaction. Returns null when there
   * is nothing to do, or `reserved` (memberId holds the piece and is to be started or woken),
   * `capacity` (the owner has to allow more of `shortfall`) or `hold` (the owner is asked).
   */
  function reserveSpecialist(runId) {
    return transaction(() => {
      const run = runOf(runId);
      if (run.status !== 'working' || read(runId).live.length === 0) return null;
      const pieces = piecesOf(run);
      const members = crewOf(run, pieces);
      const { limits } = run.profile;
      const limited = cooldowns(runId);
      const configs = run.profile.members.filter(agent => !limited.has(agent.provider));
      if (!configs.length) return null;
      const ready = claimableOf(pieces.map(piece => ({ ...piece, reserved: null, paths: comparable(run, piece.paths) })), comparable(run, run.project_config.sharedPaths))
        .filter(piece => piece.merge_after.every(id => pieces.find(one => one.id === id)?.status === 'merged'));
      for (const chain of read(runId).live.filter(one => specialistDue(one, members))) {
        const piece = ready.find(one => chain.pieces.includes(one.id));
        if (!piece) continue;
        const { minutes, tokens } = roundBudget({ db, runId, round: run.round, limits, answered: answeredQuestions(runId), now: now() });
        if (minutes.used >= minutes.limit) return pending(run, chain, piece, 'minutes');
        if (tokens.limit !== null && tokens.used >= tokens.limit) return pending(run, chain, piece, 'tokens');
        const granted = placeQuestions(runId).filter(one => grants(one.answer)).length;
        const pick = pickSpecialist({
          chain, members, workers: workersOf(run, chain), configs, limits: { active: limits.active, total: limits.total },
          started: startedIn(runId), granted: { total: granted },
        });
        if (pick.action === 'wait') continue;
        if (pick.action === 'none') return withoutSpecialist(run, chain, piece);
        if (pick.action === 'capacity') return pending(run, chain, piece, pick.shortfall ?? 'total');
        demand(['wake', 'recruit'].includes(pick.action), `reserveSpecialist: unknown choice ${pick.action}`);
        return seatSpecialist(run, chain, piece, pick);
      }
      return null;
    });
  }

  function seatSpecialist(run, chain, piece, { action, memberId: chosen, config: wanted, retire }) {
    if (retire) retireMember(run, retire, `it makes room for the specialist of ${chain.id}`);
    let memberId = chosen;
    let config;
    if (action === 'recruit') {
      const name = typeof wanted === 'string' ? wanted : wanted.name;
      config = run.profile.members.find(one => one.name === name);
      demand(config, `reserveSpecialist: the profile has no configuration ${name}`);
      memberId = `m${nextNumber(run.id, 'member', 1)}`;
      newMember(run.id, memberId, config, folderOf(run.id, memberId));
      setMember(run.id, memberId, { status: 'preparing' });
      event(run.id, 'service', 'recruit', memberId, `specialist for ${chain.id}`);
    } else {
      ({ config } = membersOf(run.id).find(one => one.id === memberId));
      // Its earlier conversation must not colour what it finds.
      setMember(run.id, memberId, { conversation_id: null });
    }
    const attempts = attemptsOf(read(run.id).all, chain);
    reservePiece(run, piece.id, memberId, config);
    begin(run, 'service', chain, memberId, null);
    post(run.id, 'service', memberId, handoff(chain, attempts, piece), { wakes: true });
    return reply('reserved', chain, piece, { memberId, start: action, retired: retire ?? null });
  }

  // ---- the owner's answer ---------------------------------------------------------------------------

  /** Applies an answer once, to the hold and generation it names. */
  function recoveryAnswer(runId, { questionId, generation, operationId, answer, via }) {
    text(answer, 'recoveryAnswer: answer');
    return transaction(() => {
      const run = runOf(runId);
      const { all, live } = read(runId);
      const conflict = reason => ({ state: 'conflict', reason });
      const answers = all.filter(one => one.kind === 'repair_answer');
      const equal = ({ body }) => body.questionId === questionId && body.generation === generation && body.answer === answer;
      const earlier = answers.find(one => (operationId === null ? equal(one) : one.body.operationId === operationId));
      if (earlier) return equal(earlier) ? { state: 'replayed', reason: null } : conflict('this operation already gave another answer');
      const asked = all.find(one => one.kind === 'repair_hold' && one.body.questionId === questionId);
      if (!asked) return conflict('no blocked repair asked this question');
      if (asked.body.generation !== generation) return conflict('the question belongs to another generation of the hold');
      if (answers.some(one => one.subject === asked.subject && one.body.generation === generation)) return conflict('the question is already answered');
      const chain = live.find(one => one.id === asked.subject);
      if (chain?.state !== 'held' || chain.hold.questionId !== questionId) return conflict('the question was replaced or is no longer needed');
      write(run, 'owner', 'repair_answer', chain.id, { questionId, generation, operationId, answer, via });
      update(db, 'questions', { run_id: runId, id: questionId }, { answer, answered_at: time() });
      addNote(runId, 'owner', { kind: 'owner', body: cut(`${chain.id} (${oneLine(chain.key, 200)}), one more attempt: ${answer}`, 2000), paths: [] });
      return { state: 'applied', reason: null };
    });
  }

  // ---- what others see --------------------------------------------------------------------------------

  /** Records how much of the round can go on, when that changed. Returns whether it did. */
  function observeScope(runId) {
    return transaction(() => {
      const run = runOf(runId);
      const pieces = piecesOf(run);
      const blocked = id => pieces.some(piece => piece.held && !OVER.includes(piece.status) && id(piece));
      const issues = roundIssueIds(run);
      let all;
      if (issues) {
        const links = readRows(db, 'events', { run_id: runId, kind: 'piece_issue' });
        const of = issueId => pieces.filter(piece => piece.status !== 'dropped' && links.some(one => one.subject === piece.id && one.detail === issueId));
        all = issues.filter(id => of(id).length === 0 || of(id).some(piece => piece.status !== 'merged'))
          .map(id => blocked(piece => of(id).includes(piece)));
      } else {
        const waiting = heldUnits(run);
        all = unitsOf(run).filter(unit => unit.done === 0).map(unit => waiting.includes(unit.id) || blocked(piece => piece.covers.includes(unit.id)));
      }
      const held = all.filter(Boolean).length;
      const scope = { ready: all.length - held, held, holds: scopes(rawPieces(run), read(runId).live) };
      const last = readRows(db, 'events', { run_id: runId, kind: 'recovery_scope' }).at(-1);
      if (last) {
        const { round, ready, held: before, holds } = checkedRecord(last);
        if (round === run.round && sorted({ ready, held: before, holds }) === sorted(scope)) return false;
      }
      write(run, 'service', 'recovery_scope', 'board', scope);
      return true;
    });
  }

  function openHolds(run) {
    const { live } = read(run.id);
    const where = scopes(rawPieces(run), live);
    return live.filter(chain => chain.state === 'held').map(chain => {
      const { ruleId, ...scope } = where.find(one => one.ruleId === chain.id);
      return { rule: ruleId, key: chain.key, reason: chain.hold.reason, question: chain.hold.questionId, generation: chain.hold.generation, ...scope };
    });
  }

  /** What the holder of a repair has to know about the rule's history. */
  function guidance(run, pieceId) {
    const { all, live } = read(run.id);
    const chain = live.find(one => one.pieces.includes(pieceId));
    if (!chain) return null;
    const attempts = attemptsOf(all, chain);
    const diagnosed = diagnosisOf(all, chain.id);
    const answer = chain.stage === 'owner' ? all.findLast(one => one.kind === 'repair_answer' && one.subject === chain.id)?.body.answer ?? null : null;
    return {
      rule: chain.id, key: chain.key, risk: chain.risk, stage: chain.stage, state: chain.state, attempt: attempts.at(-1)?.n ?? null,
      originalOwner: chain.originalOwner, cases: chain.cases, priorFailed: chain.priorFailed,
      attempts,
      diagnosis: diagnosed && { missed: diagnosed.missed, approach: diagnosed.approach, why: diagnosed.why, callers: diagnosed.callers, regressions: diagnosed.regressions },
      diagnosisNeeded: chain.stage !== 'repair' && (diagnosed === null || casesWithoutRegression(chain, diagnosed).length > 0), ownerAnswer: answer,
    };
  }

  return {
    takeBrief, renewHolds, asking, withChains, joinIssues, joinRule, seat, marked, claiming, demandFinishable, merged, demandKept, demandReleasable,
    outOfTurns, diagnose, unable, reconcile, reserveSpecialist, recoveryAnswer, observeScope, openHolds, guidance,
    isRepair: (run, pieceId) => chainOfPiece(run.id, pieceId) !== null,
  };
}
