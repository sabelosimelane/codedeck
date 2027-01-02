/**
 * The board of a crew run: pieces, claims, notes and messages (Spec §7 to §9). Every operation is
 * synchronous and, when it writes, one transaction: that is what makes a claim atomic.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { absolute, demand, isObject, text } from '../guard.js';
import { PROVIDERS } from '../adapters/index.js';
import { checkBaseline, parseWorkflowRepairPlan, pinHistory, recordRule, repairPlan, repairGuidance, requireEvidencePaths, requireReview } from './repair-proof.js';
import { checkIssues, issueHistory, pinIssues, recordIssues, requireCoverage, roundIssues } from './repair-issues.js';
import { profileProblems, reporterConfigOf } from '../profiles.js';
import { Refused } from './errors.js';
import { changedFile, overlap, touches } from './paths.js';
import { MOST_PIECES, independentPair, pairedPlan, planProblems, reviewOnly, scopeUnits } from './plan.js';
import { insert, OWNER_QUESTION_DETAIL, PATTERNS, READY_KIND, readRows, update, workOf } from './rows.js';
import { checkedAdaptive, obligationsLine, readObligations } from './units.js';
import { mixesAuthority, ownerQuestions } from './owner-questions.js';
import { checkedRecord, detailOf, MOST_ITEMS, MOST_REASONS, protectedKind } from './recovery-records.js';
import { checkedRecord as checkedReuse } from './reuse-records.js';
import { changedRange, eventData, failedCheckAttribution, hasAttribution, reporterAttribution } from './accountability.js';
import { claimableOf, configFor, parallelWork, pendingMerges, reservationCheck, slotsOf, standingAt } from '../staffing.js';
import { agentKey, drawStarter, startingWith } from '../starters.js';
import { checkedStarter, PROFILE_NAME, STARTER, starterDetail } from './starter-records.js';
import { recordHandoff } from '../ancestry.js';
import { checkedLink, checkedOrigin, turnOrigin } from '../turn-origin.js';
import { checkRepairLinks, reporterEvidence } from '../repair-findings.js';
import { isReady } from '../worktrees.js';
import { admit, relatedPiece, validateEstimate } from '../admission.js';
import { validateEstimateEntry } from '../service/protocol.js';
import { forScheduling } from '../investigation.js';
import { createInvestigations } from './investigations.js';
import { activeTurnMs, createRecovery } from './recovery.js';
import { roundBudget } from '../budget.js';
import { ownerHolds } from '../owner-holds.js';
import { fittedRecord, readyItems } from '../ready-scope.js';
import { ALL_FAILED, asksFor, LIMIT_REACHED } from '../service-questions.js';
import { canonicalPaths } from './path-aliases.js';
import { DECISION, OUTCOME, checkedDecision, checkedOutcome, decisionDetail, outcomeDetail } from './staffing-records.js';

/** How many failed starts of a round are forgiven before they count towards `limits.total`. */
const MOST_PLACES_RETURNED = 2;
const RELEASES_BEFORE_STUCK = 3;
const STATUS_PIECES = 100;
const PRIOR_MERGES = 12;
const GONE = ['retired', 'failed'];
const REPORTER = 'reporter';
export const USAGE_REST_MS = 30 * 60_000;
/** The least a provider rests. One that names a reset already due has still just refused a turn. */
const LEAST_REST_MS = 60_000;
const MESSAGE = 2000;
const SUPERSEDED = 'Closed without an answer: a new brief replaced this question.';
/** The questions of the owner's a piece waits for; none where owner decisions are not pinned. */
const waitsFor = piece => piece.waits_for ?? [];
const waitingText = piece => `${piece.id} waits for the owner's answer to ${waitsFor(piece).join(', ')}`;
const cut = (value, most) => (value.length <= most ? value : `${value.slice(0, most - 6)} (cut)`);

const sha = value => createHash('sha256').update(value).digest('hex');
const digest = value => sha(JSON.stringify(value, (_key, entry) => isObject(entry)
  ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry));
const number = id => Number(id.slice(1));
const paged = (all, { page, size }, show) => ({ total: all.length, page, size, items: all.slice((page - 1) * size, page * size).map(show) });
const summary = ({ id, kind, title, status, claimed_by, covers, depends_on, merge_after, investigation, waits_for, decisions }) => ({
  id, kind, title, status, claimed_by, covers, depends_on, merge_after, ...(investigation !== undefined && { investigation }), ...(waits_for && { waits_for }), ...(decisions && { decisions: decisions.map(one => one.id) }),
});
const shown = ({ run_id, ...row }) => row;

/** Where the worktree of a run's member is (§7.1). */
export const memberFolder = (home, runId, memberId) => path.join(home, 'worktrees', runId.slice(0, 8), memberId);

/**
 * Adaptive starts with one member and reserves independent work through admission.
 * Null selects the existing standalone or paired staffing policy.
 */
export function createBoard({ db, home, now = () => new Date(), paired = false, adaptive: policy = null, currentLink = () => null, resting = () => new Set(), onStops = () => {}, usageRestMs = USAGE_REST_MS } = {}) {
  demand(isObject(db) && typeof db.prepare === 'function', 'createBoard: db must be an open database');
  demand(typeof paired === 'boolean', 'createBoard: paired must be a boolean');
  const adaptive = checkedAdaptive(policy, 'createBoard');
  demand(policy === null || !paired, 'createBoard: adaptive cannot be combined with paired');
  const autoEval = adaptive?.autoEval === true;
  const barrier = adaptive?.barrier === true;
  demand(typeof currentLink === 'function', 'createBoard: currentLink must supply the workflow at assignment');
  demand(typeof resting === 'function', 'createBoard: resting must supply member ids at a usage limit');
  demand(Number.isSafeInteger(usageRestMs) && usageRestMs >= 1, 'createBoard: usageRestMs must be a positive integer');
  absolute(home, 'createBoard: home');
  const time = () => now().toISOString();
  const transaction = work => {
    const execute = db.transaction(work);
    return adaptive ? execute.immediate() : execute();
  };

  const briefFile = (runId, round) => path.join(home, 'runs', runId, 'briefs', `${round}.md`);
  const runOf = runId => {
    const [run] = readRows(db, 'crew_runs', { id: runId });
    demand(run, 'no such crew run');
    return run;
  };
  /**
   * In an adaptive round each piece says which hypothesis it investigates and what stops it, if anything: `held`, a
   * repair rule or an open question. Where owner decisions are pinned, `waits_for` names every such question,
   * and `decisions` gives what the owner has answered about it, to whoever builds it.
   */
  const piecesOf = run => {
    if (!adaptive) return rawPieces(run);
    const marked = recovery.marked(run, rawPieces(run));
    if (!owners.pinned(run)) return marked;
    const { pieces: waiting } = heldBy(run, marked);
    const decisions = decisionsOn(run, marked);
    const unfinished = unfinishedWork(run.id);
    return marked.map(piece => {
      const waits_for = waiting.get(piece.id) ?? [];
      return { ...piece, held: piece.held ?? waits_for[0] ?? null, waits_for,
        ...(decisions.has(piece.id) && { decisions: decisions.get(piece.id) }), ...(unfinished.has(piece.id) && { unfinished_work: unfinished.get(piece.id) }) };
    });
  };
  // A brief pins its obligations by their digest, so what one brief says never changes.
  const pinnedObligations = new Map();
  function obligationsOf(run) {
    const said = readFileSync(briefFile(run.id, run.round), 'utf8');
    if (!pinnedObligations.has(said)) pinnedObligations.set(said, readObligations(run.run_worktree, said).obligations);
    return pinnedObligations.get(said);
  }
  /** What the open questions of the owner's keep waiting: pieces, and units whether or not a piece covers them. */
  function heldBy(run, pieces) {
    return placed(run, pieces, openQuestions(run).map(one => one.id));
  }
  /** Which pieces and units the questions with these ids are about. */
  function placed(run, pieces, ids) {
    const typed = owners.latest(run);
    const questions = ids.filter(id => typed.has(id)).map(id => {
      const { kind, targets, dependants } = typed.get(id);
      return { id, kind, targets, dependants, pieceId: owners.askedOver(run, id) };
    });
    if (questions.length === 0) return { pieces: new Map(), units: new Map() };
    return ownerHolds({
      units: unitsOf(run), pieces, obligations: obligationsOf(run), phase: { source: run.phase_source, heading: run.phase_heading }, questions,
    });
  }
  /** What the owner decided about each unfinished piece. */
  function decisionsOn(run, pieces) {
    const answers = owners.decided(run);
    if (answers.size === 0) return new Map();
    const typed = owners.latest(run);
    const askers = new Map(answeredQuestions(run.id).map(question => [question.id, question.asked_by]));
    // It is shown wherever it was waited for, so that a refusal is seen there too; `targets` say what it decides.
    const { pieces: about } = placed(run, pieces, [...answers.keys()]);
    const decision = id => {
      const { kind, targets, prompt } = typed.get(id);
      return { id, kind, askedBy: askers.get(id), targets, question: prompt, answer: answers.get(id) };
    };
    return new Map([...about].map(([id, ids]) => [id, ids.map(decision)]));
  }
  const heldUnits = run => (adaptive && owners.pinned(run) ? [...heldBy(run, rawPieces(run)).units.keys()] : []);
  const demandNotWaiting = (piece, then) => {
    if (waitsFor(piece).length > 0) throw new Refused(`${waitingText(piece)}. ${then}`);
  };
  /** A question also holds what depends on work that is already built, so taking a dependency away releases nothing. */
  const demandStillWaiting = (run, pieces, piece, { depends_on = piece.depends_on, merge_after = piece.merge_after }) => {
    const before = waitsFor(piece);
    if (before.length === 0) return;
    const after = heldBy(run, pieces.map(other => (other === piece ? { ...piece, depends_on, merge_after } : other))).pieces.get(piece.id) ?? [];
    const lost = before.find(id => !after.includes(id));
    if (lost) throw new Refused(`${piece.id} waits for the owner's answer to ${lost} through what it depends on: keep that until the owner has answered`);
  };
  const rawPieces = run => {
    const pieces = readRows(db, 'pieces', { run_id: run.id, round: run.round }).sort((a, b) => number(a.id) - number(b.id));
    if (!adaptive) return pieces;
    const investigated = investigations.investigationsOf(run);
    return pieces.map(piece => ({ ...piece, investigation: investigated.get(piece.id) ?? null }));
  };
  const unitsOf = run => readRows(db, 'units', { run_id: run.id, round: run.round });
  // The reporter has no number: it comes after the members.
  const membersOf = runId => readRows(db, 'members', { run_id: runId })
    .sort((a, b) => (a.id === REPORTER) - (b.id === REPORTER) || (a.id === REPORTER ? 0 : number(a.id) - number(b.id)));
  const openQuestions = run => readRows(db, 'questions', { run_id: run.id, round: run.round })
    .filter(one => one.answer === null).sort((a, b) => number(a.id) - number(b.id));
  /** `wakes`: the receiver gets a turn for it if it waits. Otherwise it is read with the next turn. */
  const post = (runId, from, to, body, { wakes = false } = {}) => insert(db, 'messages', {
    run_id: runId, from_member: from, to_member: to, body: cut(body, 2000), delivered_at: null, created_at: time(), wakes: wakes ? 1 : 0,
  });
  /** The reporter checks and reports; it builds nothing, so its worktree, the run worktree, is left as it is. */
  const demandBuilder = member => {
    if (member.id === REPORTER) throw new Refused('the reporter does not build: add a piece for what is missing, and a member builds it');
  };
  const notesOf = runId => readRows(db, 'notes', { run_id: runId });

  const found = (all, kind, id, list) => {
    const one = all.find(entry => entry.id === id);
    if (!one) throw new Refused(`there is no ${kind} ${id}: ${list} shows them`);
    return one;
  };
  /** The run and the member asking, both read and checked for every request. */
  const context = ({ runId, memberId }) => {
    const run = runOf(runId);
    const member = found(membersOf(runId), 'member', memberId, 'crew status');
    demand(!GONE.includes(member.status), `${memberId} is no longer a member`);
    if (adaptive && investigations.stopping(runId).has(memberId)) throw new Refused(`${memberId} is being stopped: its work was cancelled`);
    return { run, member };
  };

  const event = (runId, actor, kind, subject, detail = '') => insert(db, 'events', { run_id: runId, at: time(), actor, kind, subject, detail });
  function resetTime(value, field) {
    const until = typeof value === 'string' ? Date.parse(value) : NaN;
    demand(Number.isFinite(until) && new Date(until).toISOString() === value, `${field} must be an ISO reset timestamp`);
    return until;
  }
  // An agent's place and configuration can change between rounds. Pin the provider and the
  // absolute reset at turn close, and never shorten a limit on a late concurrent response.
  function cooldowns(runId) {
    const limits = new Map();
    if (!adaptive) return limits;
    const at = now().getTime();
    for (const row of readRows(db, 'events', { run_id: runId, kind: 'provider_limit' })) {
      demand(PROVIDERS.includes(row.subject), `provider_limit ${row.id} must name a provider`);
      const until = resetTime(row.detail, `provider_limit ${row.id}`);
      if (until > (limits.get(row.subject) ?? at)) limits.set(row.subject, until);
    }
    // A reset that a CLI announced holds for every run on this machine. `codedeck-crew limits` shows and clears them.
    for (const row of readRows(db, 'provider_cooldowns')) {
      const until = Date.parse(row.until);
      if (until > (limits.get(row.provider) ?? at)) limits.set(row.provider, until);
    }
    return limits;
  }
  function shareLimit(provider, until, runId) {
    const row = { until, source_run_id: runId, updated_at: time() };
    const [known] = readRows(db, 'provider_cooldowns', { provider });
    if (!known) insert(db, 'provider_cooldowns', { provider, ...row });
    else if (Date.parse(until) > Date.parse(known.until)) update(db, 'provider_cooldowns', { provider }, row);
  }
  function restingMembers(runId) {
    const ids = resting();
    demand(ids instanceof Set, 'resting must return a Set of member ids');
    const limits = cooldowns(runId);
    if (!limits.size) return ids;
    return new Set([...ids, ...membersOf(runId).filter(one => limits.has(one.config.provider)).map(one => one.id)]);
  }
  function requireAvailable(runId, provider) {
    const until = cooldowns(runId).get(provider);
    if (until !== undefined) throw new Refused(`${provider} reached its usage limit until ${new Date(until).toISOString()}`);
  }
  // A previously parked service question may outlive the quota turn that caused it.
  // Only that recorded result permits retiring the question. Ordinary failed turns,
  // repair holds and owner decisions still require their usual answers.
  function failedAtLimit(run, questions) {
    const members = membersOf(run.id);
    if (run.status === 'reported' || members.some(isActive) || questions.some(one => !asksFor(one, ALL_FAILED))) return null;
    return members.find(one => one.id !== REPORTER && one.status === 'failed'
      && readRows(db, 'turns', { run_id: run.id, round: run.round, member_id: one.id }).at(-1)?.outcome === 'usage_limit') ?? null;
  }
  // Inspecting an idle terminal must leave every question intact until the handoff begins.
  function waitingAtLimit(runId) {
    const run = runOf(runId);
    const questions = openQuestions(run);
    return run.status === 'asking' && questions.length ? failedAtLimit(run, questions) : null;
  }
  const parkedLimit = runId => transaction(() => {
    const run = runOf(runId);
    const questions = openQuestions(run);
    const member = failedAtLimit(run, questions);
    if (!member) return null;
    for (const question of questions) {
      const reason = 'Closed without an answer: an exhausted provider can wait or hand over.';
      owners.supersede(run, question, reason, owners.latest(run).get(question.id));
      update(db, 'questions', { run_id: runId, id: question.id }, { answer: reason, answered_at: time() });
    }
    return member;
  });
  /** Ids are never given twice, so that the history of a deleted note stays its own. */
  const nextNumber = (runId, name, first) => {
    const [counter] = readRows(db, 'counters', { run_id: runId, name });
    if (!counter) insert(db, 'counters', { run_id: runId, name, next: first + 1 });
    else update(db, 'counters', { run_id: runId, name }, { next: counter.next + 1 });
    return counter?.next ?? first;
  };
  const setPiece = (run, id, changes) => update(db, 'pieces', { run_id: run.id, id }, changes);
  const pieceNow = (run, id) => shown(found(piecesOf(run), 'piece', id, 'crew piece list'));
  const comparable = (run, paths) => adaptive ? canonicalPaths(run.run_worktree, paths) : paths;
  const comparablePieces = (run, pieces) => adaptive
    ? forScheduling(pieces).map(piece => ({ ...piece, paths: comparable(run, piece.paths) })) : pieces;

  const demandTurns = (turns, what) => demand(turns === null
    || (isObject(turns) && typeof turns.profileName === 'string' && PROFILE_NAME.test(turns.profileName) && typeof turns.random === 'function'),
  `${what}: turns must be null or have a profileName and a random function`);
  const startsBy = where => readRows(db, 'events', { kind: STARTER, ...where }).map(checkedStarter);
  /** Who started the workflow run this crew run is at work for, or null for one from before agents took turns. */
  const starterOf = runId => startsBy({ run_id: runId }).at(-1) ?? null;
  const recordStarter = (runId, profileName, start) => event(runId, 'service', STARTER, profileName, starterDetail(start));

  /**
   * Who starts a workflow run: the agent that has already started it, or else the one drawn from those
   * whose turn it is. Call it in the write transaction that records the answer.
   */
  function whoStarts({ profileName, random }, { members }, workflowRunId) {
    const starts = startsBy({ subject: profileName });
    const before = workflowRunId === null ? undefined : starts.findLast(start => start.workflowRunId === workflowRunId);
    const same = before && members.find(member => agentKey(member) === agentKey(before.agent));
    if (same) return { workflowRunId, rotation: before.rotation, reason: 'kept', agent: same };
    const { rotation, agent } = drawStarter({ members, turns: starts.filter(start => start.reason === 'turn'), random });
    return { workflowRunId, rotation, reason: 'turn', agent };
  }

  /** With `turns` the agents of the profile take turns to start. The run's own copy of the profile lists its starter first. */
  function createRun({ runWorktree, gitDir, profile, projectConfig, tree, commit, turns = null, link = currentLink() }) {
    absolute(runWorktree, 'createRun: runWorktree');
    absolute(gitDir, 'createRun: gitDir');
    demand(isObject(profile), 'createRun: profile must be an object');
    demand(isObject(projectConfig), 'createRun: projectConfig must be an object');
    text(tree, 'createRun: tree');
    text(commit, 'createRun: commit');
    demandTurns(turns, 'createRun');
    const id = randomUUID();
    const at = time();
    // It holds the write lock from its first read: two crews that begin at once never take the same turn.
    db.transaction(() => {
      const start = turns && whoStarts(turns, profile, link?.workflowRunId ?? null);
      insert(db, 'crew_runs', {
        id, run_worktree: runWorktree, git_dir: gitDir, round: 1, status: 'preparing', phase_source: null, phase_heading: null, scope: null,
        profile: start ? startingWith(profile, start.agent) : profile,
        project_config: projectConfig, last_applied_tree: tree, integration_commit: commit, reopened: 0, worked_ms: 0, created_at: at, updated_at: at,
      });
      if (start) recordStarter(id, turns.profileName, start);
    }).immediate();
    return id;
  }

  const demandPlan = (brief, plan, what) => {
    text(brief, `${what}: brief`);
    demand(isObject(plan) && Array.isArray(plan.units) && plan.units.length > 0, `${what}: found must hold units`);
    demand(adaptive === null || plan.intent === adaptive.intent, `${what}: the obligations have another intent than the round was started for`);
  };
  const keepBrief = (runId, round, brief) => {
    mkdirSync(path.dirname(briefFile(runId, round)), { recursive: true, mode: 0o700 });
    writeFileSync(briefFile(runId, round), brief, { mode: 0o600 });
  };
  /** The units and the split piece of a round that begins. */
  function begin(run, plan, brief, link) {
    pinIssues(db, run, brief, link, event);
    pinHistory(db, run, brief, link, event);
    if (adaptive) recovery.takeBrief(run, brief, link);
    owners.pin(run, plan.decisions);
    const { id: runId, round } = run;
    keepBrief(runId, round, brief);
    for (const unit of plan.units) insert(db, 'units', { run_id: runId, round, ...unit, done: 0 });
    insert(db, 'pieces', {
      run_id: runId, id: `P${nextNumber(runId, 'piece', 0)}`, round, kind: 'split', title: 'Split the work into pieces',
      goal: 'Read the brief and the phase, then add every piece in one `crew plan add`.', covers: [], paths: ['./'], depends_on: [],
      status: 'open', claimed_by: null, turns_used: 0, releases: 0, summary: null, merged_commit: null, created_by: 'service',
    });
    update(db, 'crew_runs', { id: runId }, { status: 'working', phase_source: plan.source, phase_heading: plan.heading, scope: null, updated_at: time() });
  }

  /** Keeps the brief, records the units and creates the round's split piece (§9.1). */
  function startRound(runId, { brief, found: plan, link = currentLink() }) {
    demandPlan(brief, plan, 'startRound');
    transaction(() => {
      const run = runOf(runId);
      demand(piecesOf(run).length === 0, 'startRound: this round has already started');
      if (link !== null) recordHandoff(db, run, link, record);
      begin(run, plan, brief, link);
    });
  }

  /** Whether a brief comes from another workflow run than what the crew run last worked for. */
  function forAnotherRun(runId, link) {
    if (link === null) return false;
    const last = readRows(db, 'events', { run_id: runId, kind: 'turn_origin' }).at(-1);
    return !last || checkedOrigin(eventData(last)).workflowRunId !== link.workflowRunId;
  }

  /**
   * The round after a reported one: notes and earlier pieces stay, conversations and counts start again (§10.2).
   * Whoever started keeps the first place. Another workflow run has a starter of its own, and seats the members anew.
   */
  function newRound(runId, { brief, found: plan, profile: saved, projectConfig, link = currentLink(), turns = null }) {
    demandPlan(brief, plan, 'newRound');
    demand(isObject(saved), 'newRound: profile must be an object');
    demand(isObject(projectConfig), 'newRound: projectConfig must be an object');
    demandTurns(turns, 'newRound');
    db.transaction(() => {
      const run = runOf(runId);
      demand(run.status === 'reported', 'newRound: the last round must be reported');
      const start = turns && forAnotherRun(runId, link) ? whoStarts(turns, saved, link.workflowRunId) : null;
      const profile = startingWith(saved, start?.agent ?? run.profile.members[0]);
      if (start) recordStarter(runId, turns.profileName, start);
      const round = run.round + 1;
      update(db, 'crew_runs', { id: runId }, { round, reopened: 0, worked_ms: 0, profile, project_config: projectConfig, updated_at: time() });
      let room = profile.limits.active;
      // The places of the profile go to those that can work, in the order the crew chooses them.
      const kept = membersOf(runId).filter(member => member.id !== REPORTER && member.status !== 'retired'
        && (isReady(member.worktree) || !existsSync(member.worktree)));
      const places = [...kept.filter(one => isReady(one.worktree)), ...kept.filter(one => !isReady(one.worktree))].map(one => one.id);
      const limited = cooldowns(runId);
      const first = profile.members.find(agent => !limited.has(agent.provider));
      for (const member of membersOf(runId)) {
        const place = places.indexOf(member.id);
        // An adaptive round begins with one member: that is the agent that starts the run, whoever sat there before.
        const seated = start ? place >= 0 : adaptive && place === 0;
        const config = adaptive && place === 0 && first ? first
          : seated ? standingAt(profile, place) : configFor(member, profile, place);
        setMember(runId, member.id, { config, conversation_id: null, failed_turns: 0 });
        // Those it starts with count towards the round's limit, as the recruited ones do.
        const starts = adaptive ? member.id === places[0]
          : member.id !== REPORTER && member.status !== 'retired' && isReady(member.worktree) && room > 0;
        if (starts) {
          room -= 1;
          joined(runId, member.id, round);
        }
      }
      begin({ ...run, round, scope: null }, plan, brief, link);
      if (adaptive) recovery.renewHolds({ ...run, round });
      record(runId, 'round', String(round));
    }).immediate();
  }

  // Rebind existing worktrees in place. A conversation belongs to its CLI, model and effort.
  function refreshLineup(run, saved) {
    const problems = profileProblems(saved);
    demand(!problems.length, problems.join('. '));
    demand(adaptive && saved.staffing === 'self', 'rebrief: Adaptive needs self staffing');
    const profile = startingWith({ ...saved, limits: run.profile.limits }, run.profile.members[0]);
    if (isDeepStrictEqual(profile, run.profile)) return;
    const turns = readRows(db, 'turns', { run_id: run.id, round: run.round });
    demand(!turns.some(turn => turn.ended_at === null), 'rebrief: cannot change crew during an open turn');
    update(db, 'crew_runs', { id: run.id }, { profile });
    record(run.id, 'lineup_changed', String(run.round));
    const retry = [];
    for (const member of membersOf(run.id)) {
      if (member.status === 'retired') continue;
      const same = profile.members.find(one => agentKey(one) === agentKey(member.config));
      const config = member.id !== REPORTER && same ? same : configFor(member, profile);
      const changed = agentKey(config) !== agentKey(member.config);
      if (changed && member.status === 'failed' && member.failed_turns > 0 && isReady(member.worktree)) retry.push(member.id);
      setMember(run.id, member.id, { config, ...(changed && { conversation_id: null, failed_turns: 0 }) });
    }
    if (retry.length) revive(run.id, retry);
  }

  /**
   * A new brief for a round that is not over (§10.2). Units are matched by digest, so that a kept
   * one keeps its id and whether it is done. A follow-up's one unit stays, and so does a phase that
   * is wholly done: its tasks are ticked, so the plan no longer shows them.
   */
  function rebrief(runId, { brief, found: plan, link = currentLink(), profile }) {
    demandPlan(brief, plan, 'rebrief');
    transaction(() => {
      const run = runOf(runId);
      if (profile !== undefined) refreshLineup(run, profile);
      pinIssues(db, run, brief, link, event);
      pinHistory(db, run, brief, link, event);
      if (adaptive) recovery.takeBrief(run, brief, link);
      const sameRequest = plan.decisions !== undefined && obligationsLine(brief) === obligationsLine(readFileSync(briefFile(runId, run.round), 'utf8'));
      owners.pin(run, plan.decisions, sameRequest);
      // Another workflow run that takes over an unfinished round goes on under whoever leads it.
      const starter = starterOf(runId);
      if (starter && link !== null && starter.workflowRunId !== link.workflowRunId) {
        recordStarter(runId, starter.profile, { ...starter, workflowRunId: link.workflowRunId, reason: 'kept' });
      }
      keepBrief(runId, run.round, brief);
      const units = unitsOf(run);
      if (run.scope !== 'follow_up' && units.some(unit => unit.done === 0)) {
        let next = Math.max(0, ...[...units.map(unit => unit.id), ...piecesOf(run).flatMap(piece => piece.covers)]
          .filter(id => id.startsWith('T')).map(number));
        const byDigest = new Map(units.map(unit => [unit.digest, unit]));
        for (const unit of units) {
          if (unit.done === 0 && !plan.units.some(one => one.digest === unit.digest)) {
            db.prepare('DELETE FROM units WHERE run_id = ? AND round = ? AND id = ?').run(runId, run.round, unit.id);
          }
        }
        for (const unit of plan.units) {
          const kept = byDigest.get(unit.digest);
          if (kept) update(db, 'units', { run_id: runId, round: run.round, id: kept.id }, { line: unit.line });
          else insert(db, 'units', { run_id: runId, round: run.round, ...unit, id: plan.source === null ? unit.id : `T${next += 1}`, done: 0 });
        }
        update(db, 'crew_runs', { id: runId }, { phase_source: plan.source, phase_heading: plan.heading });
      }
      // The owner still has to answer for a blocked repair, whatever the brief says now.
      const kept = adaptive ? recovery.asking(runId) : new Map();
      const typed = owners.pinned(run) ? owners.latest(run) : new Map();
      // So do they for a decision about the same request: only another request leaves it behind.
      const stays = one => kept.has(one.id) || (sameRequest && typed.has(one.id) && typed.get(one.id).kind !== 'service');
      for (const question of openQuestions(run).filter(one => !stays(one))) {
        owners.supersede(run, question, SUPERSEDED, typed.get(question.id));
        update(db, 'questions', { run_id: runId, id: question.id }, { answer: SUPERSEDED, answered_at: time() });
      }
      for (const member of membersOf(runId).filter(one => !GONE.includes(one.status))) {
        post(runId, 'service', member.id, 'The brief changed: read it again with `crew brief`, and check the units with `crew status`.');
      }
      setRun(runId, { status: 'working' });
      record(runId, 'brief_changed', String(run.round));
    });
  }

  const joined = (runId, id, round) => event(runId, 'service', 'joined', id, String(round));
  /** How many members were started in the round, retired ones included (§13). */
  const startedIn = runId => new Set(readRows(db, 'events', { run_id: runId, kind: 'joined', detail: String(runOf(runId).round) }).map(one => one.subject)).size;
  /** Places of the round given back to ordinary recruits: a start that failed before any turn, at most twice, so that a lasting cause ends. */
  const placesReturned = run => {
    const joined = new Set(readRows(db, 'events', { run_id: run.id, kind: 'joined', detail: String(run.round) }).map(one => one.subject));
    const worked = new Set(readRows(db, 'turns', { run_id: run.id, round: run.round }).map(one => one.member_id));
    const failed = membersOf(run.id).filter(one => one.status === 'failed' && joined.has(one.id) && !worked.has(one.id));
    return Math.min(failed.length, MOST_PLACES_RETURNED);
  };

  const newMember = (runId, id, config, worktree, recruited = { by: null, reason: null }) => {
    const token = randomBytes(32).toString('hex');
    const at = time();
    insert(db, 'members', {
      run_id: runId, id, config, status: 'idle', worktree, conversation_id: null, token_hash: sha(token),
      recruited_by: recruited.by, recruit_reason: recruited.reason, failed_turns: 0, created_at: at, updated_at: at,
    });
    if (id !== REPORTER) joined(runId, id, runOf(runId).round);
    return { id, token };
  };

  function addReporter(runId, { config, worktree }) {
    demand(isObject(config), 'addReporter: config must be an object');
    absolute(worktree, 'addReporter: worktree');
    return transaction(() => {
      runOf(runId);
      return newMember(runId, REPORTER, config, worktree);
    });
  }

  /** A new token for a member of a run that another program goes on with; the old one stops working. */
  function renewToken(runId, memberId) {
    const token = randomBytes(32).toString('hex');
    transaction(() => {
      found(membersOf(runId), 'member', memberId, 'crew status');
      setMember(runId, memberId, { token_hash: sha(token) });
    });
    return token;
  }

  function addMember(runId, { config, worktree }) {
    demand(isObject(config), 'addMember: config must be an object');
    absolute(worktree, 'addMember: worktree');
    return transaction(() => {
      runOf(runId);
      requireAvailable(runId, config.provider);
      return newMember(runId, `m${nextNumber(runId, 'member', 1)}`, config, worktree);
    });
  }

  /** The member a token belongs to, or null. A retired member's token no longer works. */
  function memberOfToken(runId, token) {
    text(token, 'memberOfToken: token');
    const given = Buffer.from(sha(token), 'hex');
    const owner = membersOf(runId).find(member => timingSafeEqual(Buffer.from(member.token_hash, 'hex'), given));
    return owner && !GONE.includes(owner.status) ? owner.id : null;
  }

  function endMember(runId, memberId, status) {
    demand(GONE.includes(status), 'endMember: status must be retired or failed');
    transaction(() => {
      const run = runOf(runId);
      found(membersOf(runId), 'member', memberId, 'crew status');
      update(db, 'members', { run_id: runId, id: memberId }, { status, updated_at: time() });
      // One in the merge queue stays there: the queue merges it, or gives it back (refuseFinish).
      for (const piece of piecesOf(run).filter(one => one.claimed_by === memberId && one.status === 'claimed')) {
        observeStaffing(run, piece, 'released');
        setPiece(run, piece.id, { status: 'open', claimed_by: null });
      }
      event(runId, 'service', status, memberId);
    });
  }

  const isActive = member => member.id !== REPORTER && !GONE.includes(member.status);
  /** The commands by which members change the crew are for `self` staffing alone (§13). */
  const selfStaffed = who => {
    const found_ = context(who);
    if (paired) throw new Refused('The scheduler assigns developers automatically. Split the work into independent pieces.');
    if (found_.run.profile.staffing !== 'self') {
      throw new Refused('this crew has fixed staffing: the service adds members, and members neither recruit, wake nor retire');
    }
    demandBuilder(found_.member);
    return found_;
  };
  const other = (runId, id) => found(membersOf(runId).filter(isActive), 'member', id, 'crew status');

  const projections = Object.freeze({ withoutMs: null, withMs: null, gainMs: null, addedAgentMs: null });
  const nextStaffing = {
    recruit: 'Continue your piece while the service prepares the new owner.',
    wake: 'Continue your piece while the reserved owner takes its next turn.',
    keep: 'Continue with the existing assignment and reconsider when the board changes.',
    attach: 'Continue with the existing piece as the owner of this work.',
  };
  function staffingReply({ id, detail }, replayed, next = nextStaffing[detail.action]) {
    const { action, code, pieceId, memberId, withoutMs, withMs, gainMs, addedAgentMs } = detail;
    const projection = action === 'attach' ? {} : { withoutMs, withMs, gainMs, addedAgentMs };
    return { decision: id, action, code, pieceId, memberId, ...projection, replayed, next };
  }

  /** The stored answer again. A reservation that has an outcome is over, so nobody is on the way for it. */
  function replayReply(run, decision) {
    const [ended] = readRows(db, 'events', { run_id: run.id, kind: OUTCOME, subject: decision.id });
    if (!ended) return staffingReply(decision, true);
    const { result } = checkedOutcome(ended);
    const piece = pieceNow(run, decision.detail.pieceId);
    const holder = piece.claimed_by ? ` by ${piece.claimed_by}` : '';
    return staffingReply(decision, true, `This reservation has ended (${result}) and nobody is started for it. ${piece.id} is ${piece.status}${holder}. Only a changed request is decided anew.`);
  }

  function staffingDecisions(run, actor) {
    const conditions = { run_id: run.id, kind: DECISION };
    if (actor !== undefined) conditions.actor = actor;
    return readRows(db, 'events', conditions).map(row => ({ id: row.subject, actor: row.actor, at: row.at, detail: checkedDecision(row) }))
      .filter(row => row.detail.round === run.round);
  }

  function staffingFacts(run) {
    const all = comparablePieces(run, piecesOf(run));
    // Blocked work is no part of what can be finished now, and neither is a unit only it covers.
    const pieces = all.filter(piece => !piece.held);
    const blocked = new Set(all.filter(piece => piece.held).flatMap(piece => piece.covers));
    const going = new Set(pieces.flatMap(piece => (piece.status === 'dropped' ? [] : piece.covers)));
    const rested = restingMembers(run.id);
    const asking = owners.pinned(run) ? new Set(all.filter(piece => piece.held && piece.claimed_by).map(piece => piece.claimed_by))
      : new Set(openQuestions(run).map(question => question.asked_by));
    const waiting = new Set(heldUnits(run));
    const stops = adaptive ? investigations.stopping(run.id) : new Set();
    const members = membersOf(run.id).filter(isActive).map(({ id, status }) => ({
      id, status, resting: rested.has(id) || asking.has(id) || stops.has(id),
    }));
    const { limits } = run.profile;
    const started = startedIn(run.id) - placesReturned(run);
    const units = unitsOf(run).filter(unit => !unit.done && !waiting.has(unit.id) && (going.has(unit.id) || !blocked.has(unit.id))).map(unit => unit.id);
    const sharedPaths = comparable(run, run.project_config.sharedPaths);
    const budget = roundBudget({ db, runId: run.id, round: run.round, limits, answered: answeredQuestions(run.id), now: now() });
    const { minutes, tokens } = budget;
    const ceilings = {
      minutes: [minutes.limit, minutes.used >= minutes.limit],
      tokens: [tokens.limit, tokens.limit !== null && tokens.unknownTurns > 0, tokens.limit !== null && tokens.used >= tokens.limit],
    };
    const boardDigest = digest({ pieces, members, limits, started, units, sharedPaths, ceilings, limited: [...cooldowns(run.id).keys()] });
    return { pieces, members, limits, started, units, sharedPaths, budget, boardDigest };
  }

  function replayStaffing(run, actor, requestDigest, boardDigest) {
    return staffingDecisions(run, actor).reverse().find(({ detail }) => detail.requestDigest === requestDigest
      && (detail.action !== 'keep' || detail.boardDigest === boardDigest));
  }

  function recordStaffing(run, actor, fields) {
    const id = `D${nextNumber(run.id, 'decision', 1)}`;
    const detail = { version: 1, link: currentLink(), round: run.round, ...fields };
    event(run.id, actor, DECISION, id, decisionDetail(detail));
    return staffingReply({ id, detail }, false);
  }

  function observeStaffing(run, piece, result) {
    if (!adaptive) return null;
    const observed = new Set(readRows(db, 'events', { run_id: run.id, kind: OUTCOME }).map(row => row.subject));
    const decision = staffingDecisions(run).reverse().find(({ id, detail }) => !observed.has(id)
      && ['recruit', 'wake'].includes(detail.action) && detail.pieceId === piece.id && detail.memberId === piece.claimed_by);
    if (!decision) return null;
    const elapsedMs = Math.max(0, now().getTime() - Date.parse(decision.at));
    event(run.id, 'service', OUTCOME, decision.id, outcomeDetail({ version: 1, result, elapsedMs }));
    return decision;
  }

  function sendHandoff(run, sender, memberId, body, wakes) {
    for (let from = 0; from < body.length; from += MESSAGE) {
      post(run.id, sender, memberId, body.slice(from, from + MESSAGE), { wakes });
    }
  }

  function recruitAdaptive(run, member, config, { reason, piece, handoff, estimate, abstain = false }, actor = member.id) {
    if (piece === undefined || (estimate === undefined && !abstain)) throw new Refused('Adaptive recruitment requires a piece and estimate');
    const resolvedEstimate = abstain ? null : estimate;
    if (resolvedEstimate !== null) validateEstimate(resolvedEstimate);
    if (recovery.isRepair(run, piece)) throw new Refused(`${piece} repairs a rule that failed before: the crew decides who takes it`);
    const allPieces = piecesOf(run);
    const wanted = allPieces.find(one => one.id === piece);
    if (wanted) demandNotWaiting(wanted, 'Recruit for a piece that can be built now.');
    if (wanted?.held) throw new Refused(`${piece} waits for ${wanted.held}, which is blocked until the owner answers`);
    const { boardDigest, ...facts } = staffingFacts(run);
    const requestDigest = digest({ command: actor === 'service' ? 'evaluate' : 'recruit', config: config.name, reason, piece, handoff, estimate: resolvedEstimate });
    const replay = replayStaffing(run, actor, requestDigest, boardDigest);
    if (replay) return replayReply(run, replay);
    found(facts.pieces, 'piece', piece, 'crew piece list');
    let result = admit({ ...facts, request: { requester: member.id, pieceId: piece }, estimate: resolvedEstimate, barrier });
    if (actor === 'service' && result.action === 'recruit' && cooldowns(run.id).has(config.provider))
      result = { ...result, action: 'keep', code: 'usage_limit' };
    // Availability can turn an expensive start into a profitable wake. Recompute on
    // board changes, but don't repeat the same refusal just because a turn ended.
    if (actor === 'service' && result.action === 'keep') {
      const last = staffingDecisions(run, actor).findLast(row => row.detail.pieceId === piece);
      if (last?.detail.requestDigest === requestDigest && last.detail.code === result.code
        && last.detail.withMs === result.withMs && last.detail.withoutMs === result.withoutMs) return staffingReply(last, true);
    }
    let memberId = result.memberId;
    if (result.action === 'recruit') {
      requireAvailable(run.id, config.provider);
      memberId = `m${nextNumber(run.id, 'member', 1)}`;
      newMember(run.id, memberId, config, memberFolder(home, run.id, memberId), { by: actor, reason });
      setMember(run.id, memberId, { status: 'preparing' });
      event(run.id, actor, 'recruit', memberId, reason);
    }
    if (result.action !== 'keep') {
      reservePiece(run, piece, memberId, result.action === 'recruit' ? config : other(run.id, memberId).config);
      sendHandoff(run, actor, memberId, `Reserved piece: ${piece}\nOutput: ${resolvedEstimate.output}\nStop: ${resolvedEstimate.stop}\n${handoff}`, result.action === 'wake');
    }
    return recordStaffing(run, actor, { ...result, config: config.name, pieceId: piece, memberId, requestDigest, boardDigest, estimate: resolvedEstimate });
  }

  function recordEstimate(run, member, pieceId, entry) {
    const config = run.profile.members.find(one => one.name === entry.config);
    if (!config) throw new Refused('staffing config must name a member of the chosen profile');
    const abstain = entry.abstain === true;
    const estimate = abstain ? null : entry.estimate;
    const revision = nextNumber(run.id, 'estimate', 1);
    const payload = { version: 1, round: run.round, revision, config: config.name, reason: entry.reason, handoff: entry.handoff, abstain, estimate };
    event(run.id, member.id, 'staffing_estimate', pieceId, JSON.stringify(payload));
    return { piece: pieceId, revision, abstain };
  }

  function submitEstimate(who, entry) {
    return transaction(() => {
      const { run, member } = context(who);
      demandBuilder(member);
      if (!autoEval) throw new Refused('In-turn estimates require adaptive-v2');
      validateEstimateEntry(entry);
      const piece = found(piecesOf(run), 'piece', entry.piece, 'crew piece list');
      if (piece.kind === 'split' || ['merged', 'dropped'].includes(piece.status)) {
        throw new Refused(`${entry.piece} is ${piece.status}: submit estimates for unfinished work pieces`);
      }
      return recordEstimate(run, member, piece.id, entry);
    });
  }

  function latestEstimate(runId, pieceId) {
    const run = runOf(runId);
    const rows = readRows(db, 'events', { run_id: run.id, kind: 'staffing_estimate', subject: pieceId });
    if (!rows.length) return null;
    // Keep the estimate history, but never dispatch based on an earlier lineup.
    const refresh = readRows(db, 'events', { run_id: run.id, kind: 'lineup_changed', subject: String(run.round) }).at(-1);
    const authors = new Set(membersOf(runId).filter(member => member.id !== REPORTER).map(member => member.id));
    let latest = null;
    let previous = 0;
    for (const row of rows) {
      const label = `events row ${row.id}: staffing_estimate`;
      demand(authors.has(row.actor), `${label} actor must be a builder`);
      const data = eventData(row);
      demand(isObject(data), `${label} detail must be an object`);
      const { version, round, revision, ...proposal } = data;
      demand(version === 1, `${label} version must be 1`);
      demand(Number.isSafeInteger(round) && round > 0 && round <= run.round, `${label} round is invalid`);
      demand(Number.isSafeInteger(revision) && revision > previous, `${label} revision must increase`);
      previous = revision;
      demand(Object.hasOwn(proposal, 'abstain') && typeof proposal.abstain === 'boolean', `${label} abstain must be boolean`);
      demand(Object.hasOwn(proposal, 'estimate'), `${label} estimate must be present`);
      demand(!Object.hasOwn(proposal, 'piece'), `${label} piece must be the event subject`);
      validateEstimateEntry({ piece: row.subject, ...proposal }, label);
      if (round !== run.round || (refresh && row.id < refresh.id)) continue;
      demand(run.profile.members.some(m => m.name === proposal.config), `${label} config must be in the pinned profile`);
      latest = proposal;
    }
    return latest;
  }

  function evaluateStaffing(runId, { requester, config: name, reason, piece, handoff, estimate, abstain = false }) {
    return transaction(() => {
      if (!autoEval) throw new Refused('evaluateStaffing requires adaptive autoEval');
      const run = runOf(runId);
      if (run.status !== 'working') throw new Refused('Adaptive evaluation requires a working round');
      const member = found(membersOf(runId), 'member', requester, 'crew status');
      const config = run.profile.members.find(one => one.name === name);
      if (!config) throw new Refused(`there is no configuration ${name}: the profile has ${run.profile.members.map(one => one.name).join(', ')}`);
      return recruitAdaptive(run, member, config, { reason, piece, handoff, estimate, abstain }, 'service');
    });
  }

  function recruit(who, { config: name, reason, piece, handoff, estimate }) {
    return transaction(() => {
      const { run, member } = selfStaffed(who);
      if (adaptive && run.status !== 'working') throw new Refused('Adaptive recruitment requires a working round');
      if (!adaptive && estimate !== undefined) throw new Refused('An estimate is only accepted in an Adaptive round');
      const { members: configs, limits } = run.profile;
      const config = configs.find(one => one.name === name);
      if (!config) throw new Refused(`there is no configuration ${name}: the profile has ${configs.map(one => one.name).join(', ')}`);
      if (adaptive) return recruitAdaptive(run, member, config, { reason, piece, handoff, estimate });
      const active = membersOf(run.id).filter(isActive).length;
      if (active >= limits.active) throw new Refused(`${active} members are active, the most at once: wait until one retires`);
      const started = startedIn(run.id);
      if (started >= limits.total) throw new Refused(`${started} members were started in this round, the most there may be: build with those there are`);
      const pieces = piecesOf(run);
      if (!pieces.some(one => one.kind !== 'split' && one.status === 'open')) throw new Refused('no piece is open, so a newcomer would have nothing to do');
      if (piece !== undefined) {
        const suggested = found(pieces, 'piece', piece, 'crew piece list');
        if (suggested.status !== 'open') throw new Refused(`${piece} is ${suggested.status}: suggest an open piece`);
      }
      const id = `m${nextNumber(run.id, 'member', 1)}`;
      newMember(run.id, id, config, memberFolder(home, run.id, id), { by: member.id, reason });
      setMember(run.id, id, { status: 'preparing' });
      const first = piece === undefined ? handoff : `Suggested piece: ${piece}\n${handoff}`;
      // A message holds less than a handoff may.
      for (let from = 0; from < first.length; from += MESSAGE) post(run.id, member.id, id, first.slice(from, from + MESSAGE));
      event(run.id, member.id, 'recruit', id, reason);
      return { recruited: id };
    });
  }

  const resumeStarts = runId => {
    if (!adaptive) return [];
    const run = runOf(runId);
    const holders = new Set(piecesOf(run).filter(piece => piece.status === 'claimed').map(piece => piece.claimed_by));
    return membersOf(runId).filter(member => member.status === 'preparing' && holders.has(member.id)).map(member => member.id);
  };

  function startFailed(runId, memberId, reason) {
    text(reason, 'startFailed: reason');
    transaction(() => {
      const run = runOf(runId);
      const member = found(membersOf(runId), 'member', memberId, 'crew status');
      if (member.status !== 'preparing') return;
      const piece = piecesOf(run).find(one => one.claimed_by === memberId && one.status === 'claimed');
      const decision = piece && observeStaffing(run, piece, 'start_failed');
      // The service itself reserves a specialist. Its place is due again and no attempt is used.
      demand(decision || (piece && adaptive && recovery.isRepair(run, piece.id)), 'startFailed: preparing member must hold a staffing reservation');
      setMember(runId, memberId, { status: 'failed' });
      setPiece(run, piece.id, { status: 'open', claimed_by: null });
      event(runId, 'service', 'failed', memberId);
      if (decision && decision.actor !== 'service') post(runId, 'service', decision.actor, `${memberId} could not start ${piece.id}: ${reason}`);
    });
  }

  function wake(who, { id, text: body }) {
    return transaction(() => {
      // Under automatic staffing the scheduler starts and ends members, but any of them may wake another.
      const { run, member } = paired ? context(who) : selfStaffed(who);
      demandBuilder(member);
      if (id === member.id) throw new Refused('you cannot wake yourself');
      const target = other(run.id, id);
      requireAvailable(run.id, target.config.provider);
      const pieces = piecesOf(run);
      const held = pieces.find(piece => piece.claimed_by === id);
      if (adaptive && !held) throw new Refused(`${id} holds no piece: use crew recruit to propose a reservation`);
      if (adaptive && investigations.stopping(run.id).has(id)) throw new Refused(`${id} is being stopped: wake it once that is confirmed`);
      if (target.status !== 'waiting') throw new Refused(`${id} is ${target.status}, not waiting: \`crew say\` sends a message to any member`);
      const pending = held ? pendingMerges(held, pieces) : [];
      if (pending.length > 0) throw new Refused(`${id} waits for ${pending.join(', ')} to merge and goes on by itself then: \`crew say\` leaves it a message`);
      post(run.id, member.id, id, body, { wakes: true });
      return { woken: id };
    });
  }

  function retireMember(run, actor, id, reason, held = id) {
    setMember(run.id, id, { status: 'retired' });
    event(run.id, actor, 'retired', id, reason);
    // The name its work is kept under (§14.1).
    event(run.id, 'service', 'kept_as', id, held);
  }

  function retire(who, { id, reason }) {
    return transaction(() => {
      const { run, member } = selfStaffed(who);
      const target = other(run.id, id ?? member.id);
      const held = piecesOf(run).find(piece => piece.claimed_by === target.id) ?? null;
      if (held && target.id !== member.id) throw new Refused(`${target.id} holds ${held.id}: only a member that holds no piece can be retired by another`);
      if (held?.status === 'merging') throw new Refused(`${held.id} is being merged: retire once it is`);
      // One that is still being prepared has no worktree yet for the final check.
      if (!membersOf(run.id).some(one => one.id !== target.id && isActive(one) && one.status !== 'preparing')) {
        throw new Refused(`${target.id} is the last active member, and the round is open until its final check has passed`);
      }
      if (held && adaptive) recovery.demandReleasable(run, held);
      if (held) giveBack(run, held, target.id, reason);
      retireMember(run, member.id, target.id, reason, held?.id);
      return { retired: target.id, released: held?.id ?? null };
    });
  }

  const keptAs = (runId, memberId) => readRows(db, 'events', { run_id: runId, kind: 'kept_as', subject: memberId }).at(-1)?.detail ?? memberId;

  /** The last turn of a member, and for how long it has been waiting (§13). */
  const activity = (run, one) => {
    const last = readRows(db, 'turns', { run_id: run.id, round: run.round, member_id: one.id }).at(-1);
    return {
      last_turn: last ? { number: last.number, started_at: last.started_at, ended_at: last.ended_at, outcome: last.outcome } : null,
      waiting_seconds: one.status === 'waiting' ? Math.max(0, Math.round((now().getTime() - Date.parse(one.updated_at)) / 1000)) : null,
    };
  };

  const canStaff = run => autoEval && run.profile.limits.active > 1 && run.profile.limits.total > 1;

  function staffingReady(run, pieces) {
    return claimableOf(comparablePieces(run, pieces), comparable(run, run.project_config.sharedPaths))
      .filter(piece => piece.kind === 'work' && !piece.investigation && !recovery.isRepair(run, piece.id)
        && (barrier || !pendingMerges(piece, pieces).length)).map(piece => piece.id);
  }

  function mergeTiming(runId, round, id, claim, landed) {
    demand(claim && landed && claim.id < landed.id && claim.actor === landed.actor, `staffing: ${id} needs a matching claim and merge`);
    const since = Date.parse(claim.at);
    const until = Date.parse(landed.at);
    const elapsedMs = until - since;
    demand(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0, `staffing: ${id} needs a valid elapsed time`);
    const activeMs = activeTurnMs(db, runId, round, claim.actor, since, until);
    // A merge without any measured work cannot establish how quickly a worker could do it.
    return { piece: id, elapsedMs, activeMs: activeMs > 0 ? activeMs : null };
  }

  // A board can serve several workflows. Only the final claim pins a completed piece to one of them.
  function priorTimings(run) {
    if (run.round === 1) return [];
    const link = currentLink();
    if (link === null) return [];
    const { workflowRunId } = checkedLink(link);
    const candidates = new Map(readRows(db, 'pieces', { run_id: run.id, kind: 'work', status: 'merged' })
      .filter(piece => piece.round < run.round && workOf(piece) === 'piece').map(piece => [piece.id, piece]));
    if (!candidates.size) return [];

    // Piece IDs are unique across rounds. Include resolved repair chains in the exclusions.
    const events = kind => readRows(db, 'events', { run_id: run.id, kind });
    for (const row of events('hypothesis')) candidates.delete(checkedReuse(row).pieceId);
    for (const kind of ['repair_rule', 'piece_activity']) {
      for (const row of events(kind)) candidates.delete(row.subject);
    }
    for (const row of events('repair_link')) {
      const { type, value } = checkedRecord(row);
      if (type === 'piece') candidates.delete(value);
    }
    for (const row of events('repair_attempt')) {
      for (const id of checkedRecord(row).pieces) candidates.delete(id);
    }

    const claims = new Map(events('claim').map(row => [row.subject, row]));
    const timings = [];
    for (const landed of events('merged_by').reverse()) {
      const piece = candidates.get(landed.subject);
      if (!piece) continue;
      const { id, round, title } = piece;
      candidates.delete(id);
      const claim = claims.get(id);
      if (!claim || claim.detail === '' || checkedOrigin(eventData(claim)).workflowRunId !== workflowRunId) continue;
      timings.push({ ...mergeTiming(run.id, round, id, claim, landed), round, title });
      if (timings.length === PRIOR_MERGES) break;
    }
    return timings;
  }

  function staffingStatus(run, pieces) {
    const ready = staffingReady(run, pieces);
    const decisions = new Map();
    for (const { id, detail } of staffingDecisions(run, 'service')) {
      decisions.set(detail.pieceId, { decision: id, piece: detail.pieceId, action: detail.action, code: detail.code });
    }
    const merged = pieces.filter(piece => piece.kind === 'work' && !piece.investigation && piece.status === 'merged').map(({ id }) => {
      const claim = readRows(db, 'events', { run_id: run.id, kind: 'claim', subject: id }).at(-1);
      const landed = readRows(db, 'events', { run_id: run.id, kind: 'merged_by', subject: id }).at(-1);
      return mergeTiming(run.id, run.round, id, claim, landed);
    });
    const priorMerged = priorTimings(run);
    return { ready, decisions: [...decisions.values()], merged, ...(priorMerged.length && { priorMerged }) };
  }

  function status(who) {
    const { run, member } = context(who);
    const pieces = piecesOf(run);
    const held = pieces.find(piece => piece.claimed_by === member.id);
    const pin = roundIssues(db, run);
    return {
      ...(pin && { repairIssues: [...pin.issues].map(([issueId, checkId]) => ({ issueId, checkId })) }),
      you: member.id, round: run.round, state: run.status, scope: run.scope,
      ...(member.id === REPORTER ? { evidence: reporterEvidence(db, run) } : {}),
      phase: run.phase_source === null ? null : { source: run.phase_source, heading: run.phase_heading },
      units: unitsOf(run).map(unit => ({ id: unit.id, text: unit.text, done: unit.done === 1 })),
      pieces: { total: pieces.length, items: pieces.slice(0, STATUS_PIECES).map(summary) },
      members: membersOf(run.id).map(one => ({
        id: one.id, name: one.config.name, provider: one.config.provider, model: one.config.model, status: one.status,
        piece: pieces.find(piece => piece.claimed_by === one.id)?.id ?? null, ...activity(run, one),
      })),
      limits: run.profile.limits ?? null,
      holds: held ? shown(held) : null,
      ...(held && (held.kind === 'repair' || held.created_by === REPORTER) && repairGuidance(db,held,home)),
      ...(adaptive && held && { recovery: recovery.guidance(run, held.id) }),
      ...(adaptive && { blocked: recovery.openHolds(run) }),
      ...(canStaff(run) && member.id !== REPORTER && { staffing: staffingStatus(run, pieces) }),
      unread: readRows(db, 'messages', { run_id: run.id, to_member: member.id }).filter(message => message.delivered_at === null).length,
    };
  }

  function brief(who) {
    const { run } = context(who);
    return { round: run.round, brief: readFileSync(briefFile(run.id, run.round), 'utf8') };
  }

  // One member that held a piece it cannot merge yet would wait for itself.
  const capacity = ({ profile }) => adaptive && !barrier ? 1 : profile.staffing === 'fixed'
    ? Math.min(profile.limits.active, slotsOf(profile).length) : profile.limits.active;

  function checkReservations(run, pieces, extra = []) {
    if (run.profile.limits.turnsPerPiece === 1 && (extra.length || pieces.some(piece =>
      piece.status === 'claimed' && pendingMerges(piece, pieces).length))) {
      throw new Refused('Early development requires a second turn to update and finish. Wait for the prerequisite to merge.');
    }
    if (!reservationCheck(comparablePieces(run, pieces), comparable(run, run.project_config.sharedPaths), capacity(run))(comparablePieces(run, extra))) {
      throw new Refused('Leave a developer and the files needed for each merge prerequisite available. Narrow the paths or use a development dependency.');
    }
  }

  /** The rules of the whole plan, over every piece that still counts. */
  function demandSound(run, pieces, before = null) {
    const units = unitsOf(run).map(unit => unit.id);
    const covered = list => new Set(list.filter(piece => piece.status !== 'dropped' && !piece.investigation).flatMap(piece => piece.covers));
    const counted = pieces.filter(piece => piece.kind !== 'split' && piece.status !== 'dropped' && !piece.investigation).map(piece => {
      const covers = piece.covers.filter(unit => units.includes(unit));
      const orphaned = covers.length === 0 && piece.covers.length > 0;
      return { ref: piece.id, kind: orphaned ? 'repair' : piece.kind, covers, depends_on: piece.depends_on, merge_after: piece.merge_after };
    });
    const problems = planProblems({ pieces: counted, units, known: pieces.filter(piece => piece.kind === 'split').map(piece => piece.id) })
      // A unit a new brief added is uncovered until a member adds its piece: only a change that
      // takes a cover away is refused for it.
      .filter(problem => !problem.startsWith('no piece covers '));
    const lost = before === null ? [] : units.filter(unit => covered(before).has(unit) && !covered(pieces).has(unit));
    if (lost.length > 0) problems.push(`no piece covers ${lost.join(', ')}: every unit must be covered`);
    if (problems.length > 0) throw new Refused(problems.join('; '));
    checkReservations(run, pieces);
  }

  const demandSplit = (run, pieces) => {
    if (pieces.some(piece => piece.kind === 'split' && piece.status !== 'merged')) {
      throw new Refused('the split piece is not finished: claim it and add every piece with `crew plan add`');
    }
  };

  const newPiece = (run, member, id, { title, goal, covers, paths, depends_on, merge_after = [] }) => ({
    run_id: run.id, id, round: run.round, kind: 'work', title, goal, covers, paths,
    depends_on, merge_after, status: 'open', claimed_by: null, turns_used: 0, releases: 0, summary: null, merged_commit: null, created_by: member.id,
  });

  function insertWork(piece, input) {
    const units = JSON.stringify([...new Set(piece.covers)]);
    demand(units.length <= 6500, 'original piece coverage exceeds event capacity');
    insert(db, 'pieces', piece);
    event(piece.run_id, piece.created_by, 'piece_units', piece.id, units);
    if (input) recordIssues(piece, input, event);
  }

  function planAdd(who, { scope, reason, pieces: given, staffing = [], serialReason }) {
    return transaction(() => {
      const { run, member } = context(who);
      demandBuilder(member);
      demand(Array.isArray(staffing) && staffing.length <= MOST_PIECES, 'plan.staffing must be a bounded array');
      if (!autoEval && staffing.length) throw new Refused('Plan staffing requires adaptive-v2');
      if (serialReason !== undefined) {
        if (!canStaff(run) || adaptive.intent !== 'deliver' || scope !== 'phase') {
          throw new Refused('serialReason requires an adaptive-v2 delivery phase with room for a peer');
        }
        demand(text(serialReason, 'plan.serialReason').trim() && serialReason.length <= 500,
          'plan.serialReason must be 1 to 500 characters of non-blank text');
      }
      staffing.forEach((entry, i) => validateEstimateEntry(entry, `plan.staffing[${i}]`, true));
      const split = piecesOf(run).find(piece => piece.kind === 'split');
      if (split?.claimed_by !== member.id) throw new Refused(`plan add finishes the split piece: claim ${split?.id} first`);
      demandNotWaiting(split, 'Plan nothing before it: end your turn.');
      if (currentLink() !== null) checkBaseline(readFileSync(briefFile(run.id,run.round),'utf8'),run.run_worktree);
      const pin = roundIssues(db, run);
      if (pin && scope !== 'follow_up') throw new Refused('Repair issues require scope follow_up and unit B1.');
      for (const piece of given) checkIssues(pin, piece);
      requireCoverage(pin, given);
      const units = scopeUnits({ scope, units: unitsOf(run) });
      const problems = planProblems({
        pieces: given.map(({ key, covers, depends_on, merge_after }) => ({ ref: key, covers, depends_on, merge_after })),
        units: units.map(unit => unit.id), least: 1, most: MOST_PIECES,
      });
      if (problems.length > 0) throw new Refused(`the plan is refused whole: ${problems.join('; ')}`);
      const ordered = paired ? pairedPlan(given, run.project_config.sharedPaths) : given;

      if (scope === 'follow_up') {
        db.prepare('DELETE FROM units WHERE run_id = ? AND round = ?').run(run.id, run.round);
        for (const unit of units) insert(db, 'units', { run_id: run.id, round: run.round, id: unit.id, text: unit.text, line: unit.line, digest: unit.digest, done: 0 });
      }
      const ids = Object.fromEntries(ordered.map(piece => [piece.key, `P${nextNumber(run.id, 'piece', 0)}`]));
      for (const { merge_after = [], ...piece } of ordered) {
        insertWork(newPiece(run, member, ids[piece.key], {
          ...piece, depends_on: piece.depends_on.map(key => ids[key]), merge_after: merge_after.map(key => ids[key]),
        }), piece);
        if (adaptive) recovery.joinIssues(run, member.id, ids[piece.key], piece.issueIds);
      }
      setPiece(run, split.id, { status: 'merged', claimed_by: null, summary: reason });
      if (paired && given.some(piece => piece.merge_after?.length) &&
          parallelWork(piecesOf(run), run.project_config.sharedPaths, capacity(run), run.profile.limits.turnsPerPiece).length < 2) {
        throw new Refused('Plan at least two independent development pieces without locking the files needed for a merge prerequisite.');
      }
      update(db, 'crew_runs', { id: run.id }, { scope, updated_at: time() });
      event(run.id, member.id, 'scope', scope, reason);
      // The split can finish in the same millisecond as the planner's turn.
      // Pin that decision to its original turn, independent of later claims.
      const active = readRows(db, 'turns', { run_id: run.id, round: run.round, member_id: member.id })
        .filter(turn => turn.ended_at === null);
      demand(active.length <= 1, 'plan: a member cannot have multiple active turns');
      event(run.id, member.id, 'plan', split.id, JSON.stringify({ count: given.length, turn: active[0]?.number ?? null }));
      if (!adaptive) return { scope, pieces: ids };
      const pieces = piecesOf(run);
      const next = nextInOrder(run, pieces, member.id);
      const waits = pieces.some(piece => piece.held || piece.reserved || piece.takers);
      demand(next || waits, 'plan add: a plan without a cycle has a piece to begin with');
      // Make the planner's claim inside this transaction. The remaining opportunities
      // then use the same reservations, canonical paths and holds as crew status.
      const claimed = next ? claim(who, { id: next.id }) : null;
      const seenStaffing = new Set();
      for (const entry of staffing) {
        if (!Object.hasOwn(ids, entry.piece)) throw new Refused(`staffing entry references unknown plan piece ${entry.piece}`);
        if (ids[entry.piece] === claimed?.id) throw new Refused(`staffing entry must not target the claimed first piece ${entry.piece}`);
        if (seenStaffing.has(entry.piece)) throw new Refused(`duplicate staffing entry for plan piece ${entry.piece}`);
        seenStaffing.add(entry.piece);
      }
      if (canStaff(run)) {
        const ready = new Set(staffingReady(run, piecesOf(run)));
        const missing = Object.keys(ids).filter(key => ready.has(ids[key]) && !seenStaffing.has(key));
        if (missing.length > 0) {
          throw new Refused(`Each eligible piece needs an estimate or abstain:true in plan.staffing, missing: ${missing.join(', ')}`);
        }
        // A chain of folder locks can hide every candidate before admission gets a vote.
        // Only the builder knows whether the pieces can start from a shared contract.
        const serial = adaptive.intent === 'deliver' && scope === 'phase' && units.length > 1
          && claimed && !waits && ready.size === 0;
        if (serial && serialReason === undefined) {
          throw new Refused('No peer can start. Narrow paths to specific files, separate shared wiring and use merge_after for work that can start now. If no safe split exists, give plan.serialReason naming the unavoidable prerequisite.');
        }
        if (serialReason !== undefined) {
          if (!serial) throw new Refused('Omit serialReason unless a multi-unit phase has no independent work and no holds');
          event(run.id, member.id, 'serial_plan', split.id, serialReason);
        }
      }
      for (const entry of staffing) recordEstimate(run, member, ids[entry.piece], entry);
      return { scope, pieces: ids, claimed };
    });
  }

  function pieceAdd(who, given) {
    return transaction(() => {
      const { run, member } = context(who);
      const pieces = piecesOf(run);
      demandSplit(run, pieces);
      if (paired && reviewOnly(given)) throw new Refused('Assign implementation work. Leave reviews to Verify.');
      // The first handoff from a legacy one-piece round must be immediately claimable.
      const work = pieces.filter(piece => piece.kind === 'work' && piece.status !== 'dropped');
      if (paired && work.length === 1 && work[0].status === 'claimed') {
        const held = work[0];
        if (given.depends_on.length) throw new Refused('The second developer needs a piece without dependencies.');
        const conflict = overlap(held.paths, given.paths, run.project_config.sharedPaths);
        if (conflict) {
          throw new Refused(`The second developer would be blocked by ${conflict}. Run \`crew piece amend ${held.id} --paths <specific files you own>\` before retrying \`crew piece add\`. Keep all your edits.`);
        }
      }
      checkIssues(roundIssues(db, run), given);
      if (member.id !== REPORTER && hasAttribution(given)) throw new Refused('Only the reporter can add repair evidence.');
      const assumed = given.assumes;
      if (assumed !== undefined) {
        demandAdaptive();
        investigations.assumable(run, assumed);
      }
      // Work that stands on a hypothesis is its own piece, so that it can be cancelled with it.
      if (adaptive && assumed === undefined && member.id !== REPORTER && !Object.hasOwn(given, 'issueIds') && !Object.hasOwn(given, 'activity')) {
        const attached = attachStaffing(run, member, given);
        if (attached) return attached;
      }
      const id = `P${nextNumber(run.id, 'piece', 0)}`;
      const added = newPiece(run, member, id, given);
      if (Object.hasOwn(given, 'findings')) checkRepairLinks(db, run, given);
      const attribution = member.id === REPORTER ? reporterAttribution(given) : null;
      if (Object.hasOwn(given, 'repairs')) checkRepairLinks(db, run, given);
      demandSound(run, [...pieces, added]);
      insertWork(added, given);
      const detail = given.findings ? { findingCount: given.findings.length, attribution } : attribution;
      event(run.id, member.id, 'piece_add', id, detail === null ? '' : JSON.stringify(detail));
      for (const item of given.findings ?? []) event(run.id, member.id, 'repair_finding', id, JSON.stringify(item));
      for (const ref of given.repairs ?? []) event(run.id, member.id, 'repair_of', id, ref);
      if (given.premise !== undefined) {
        // The workflow's own plan already asks for the proof of its rules, in the run worktree.
        const planned = parseWorkflowRepairPlan(readFileSync(briefFile(run.id, run.round), 'utf8'))?.rules.some(rule => rule.key === given.premise.key);
        if (planned) requireReview(db,added,given.premise,currentLink());
        else recordRule(db,added,member.id,given.premise,currentLink(),event);
        if (adaptive) recovery.joinRule(run, member.id, added, given.premise, given);
      } else if (adaptive) recovery.joinIssues(run, member.id, id, given.issueIds);
      if (assumed !== undefined) investigations.assume(run, member.id, id, assumed);
      return pieceNow(run, id);
    });
  }

  function attachStaffing(run, member, given) {
    const requestDigest = digest({ command: 'piece.add', given });
    const replay = replayStaffing(run, member.id, requestDigest);
    if (replay) return staffingReply(replay, true);
    const facts = staffingFacts(run);
    const related = relatedPiece({
      given: { ...given, paths: comparable(run, given.paths) }, pieces: facts.pieces, sharedPaths: facts.sharedPaths,
    });
    if (!related) return null;
    // The piece keeps its own units and paths, so what this work asked for is named with it.
    const addition = `${given.title}: ${given.goal}\nUnits: ${given.covers.join(', ')}\nPaths: ${given.paths.join(', ')}\n`
      + `Paths outside ${related.id} need \`crew piece amend\` before they are changed.`;
    if (related.status === 'open') {
      const goal = `${related.goal}\n\n${addition}`;
      if (goal.length > 4000) throw new Refused(`${related.id} cannot hold another discovery within its 4000-character goal. Amend its goal first.`);
      setPiece(run, related.id, { goal });
    } else {
      sendHandoff(run, member.id, related.claimed_by, `Related work for ${related.id}: ${addition}`, true);
    }
    return recordStaffing(run, member.id, {
      action: 'attach', code: 'related_piece', config: null, pieceId: related.id, memberId: related.claimed_by,
      requestDigest, boardDigest: facts.boardDigest, estimate: null, ...projections,
    });
  }

  // A failing final check has a command, not a known cause. Only the member
  // holding it can declare the diagnosis. A retry cannot narrow the contract.
  function premise(who, input) {
    return transaction(() => {
      const {run,member} = context(who);
      demandBuilder(member);
      const held = piecesOf(run).find(piece => piece.claimed_by === member.id && piece.status === 'claimed');
      if (held?.kind !== 'repair') throw new Refused('Claim a final-check repair first.');
      if (repairPlan(db,held)) throw new Refused('The premise is already recorded. See crew status.');
      recordRule(db,held,member.id,input.premise,currentLink(),event);
      if (adaptive) {
        recovery.joinRule(run, member.id, held, input.premise);
        if (!recovery.seat(run, member, held)) {
          return { released: held.id, next: 'This rule failed before, and its next attempt is not yours. End your turn; crew status shows who goes on.' };
        }
      }
      return repairGuidance(db,held,home);
    });
  }

  /** The claimed piece whose paths these overlap, described for the refusal. */
  function inTheWay(run, pieces, id, paths) {
    const comparablePaths = comparable(run, paths);
    const sharedPaths = comparable(run, run.project_config.sharedPaths);
    for (const other of pieces) {
      if (other.id === id || other.investigation || !['claimed', 'merging'].includes(other.status)) continue;
      const at = overlap(comparablePaths, comparable(run, other.paths), sharedPaths);
      if (at) return `its paths overlap those of ${other.id} (claimed by ${other.claimed_by}) at ${paths[comparablePaths.indexOf(at)] ?? at}`;
    }
    return null;
  }

  function pieceAmend(who, { id, ...changes }) {
    return transaction(() => {
      const { run, member } = context(who);
      demandBuilder(member);
      const pieces = piecesOf(run);
      demandSplit(run, pieces);
      const piece = found(pieces, 'piece', id, 'crew piece list');
      if (piece.kind === 'split') throw new Refused('the split piece cannot be changed');
      if (piece.investigation) throw new Refused(`${id} investigates ${piece.investigation} and cannot be changed: claim it and conclude it`);
      if (Object.hasOwn(changes, 'issueIds') || Object.hasOwn(changes, 'activity')) {
        throw new Refused('The issueIds and activity are pinned. Add a replacement before dropping an open piece.');
      }
      if (!['open', 'claimed', 'stuck'].includes(piece.status)) throw new Refused(`${id} is ${piece.status}: only an open, claimed or stuck piece can be amended`);
      if (piece.status === 'claimed') {
        const blocker = changes.paths && inTheWay(run, pieces, id, changes.paths);
        if (blocker) throw new Refused(`${id} cannot take those paths: ${blocker}`);
        const unmerged = (changes.depends_on ?? []).find(other => pieces.find(one => one.id === other)?.status !== 'merged');
        if (unmerged) throw new Refused(`${id} is claimed, so it can depend only on merged pieces, and ${unmerged} is not merged`);
      }
      if (changes.paths && piece.created_by === REPORTER && readRows(db, 'events', { run_id: run.id, kind: 'piece_activity', subject: id })
        .some(row => eventData(row).activity === 'evidence')) requireEvidencePaths(changes.paths);
      if (adaptive) recovery.demandKept(run, piece, changes);
      demandStillWaiting(run, pieces, piece, changes);
      if (paired && reviewOnly({ ...piece, ...changes })) throw new Refused('Assign implementation work. Leave reviews to Verify.');
      demandSound(run, pieces.map(other => other === piece ? { ...piece, ...changes } : other), pieces);
      setPiece(run, id, changes);
      event(run.id, member.id, 'piece_amend', id, Object.keys(changes).join(', '));
      return pieceNow(run, id);
    });
  }

  function pieceDrop(who, { id }) {
    return transaction(() => {
      const { run, member } = context(who);
      demandBuilder(member);
      const pieces = piecesOf(run);
      const piece = found(pieces, 'piece', id, 'crew piece list');
      if (piece.kind === 'split') throw new Refused('the split piece cannot be dropped');
      if (piece.investigation) throw new Refused(`${id} investigates ${piece.investigation}: claim it and conclude it`);
      demandSplit(run, pieces);
      if (piece.status !== 'open') throw new Refused(`${id} is ${piece.status}: only an open piece can be dropped`);
      const dependent = pieces.find(other => other.status !== 'dropped' && (other.depends_on.includes(id) || other.merge_after.includes(id)));
      if (dependent) throw new Refused(`${dependent.id} depends on ${id}: amend or drop ${dependent.id} first`);
      if (adaptive) recovery.demandKept(run, piece);
      const pin = roundIssues(db, run);
      if (pin) {
        const all = new Map(readRows(db, 'pieces', { run_id: run.id }).map(p => [p.id, p]));
        const { links } = issueHistory(readRows(db, 'events', { run_id: run.id }), all);
        requireCoverage(pin, pieces.filter(p => p.id !== id && p.kind === 'work' && p.status !== 'dropped').map(p => links.get(p.id)));
      }
      setPiece(run, id, { status: 'dropped' });
      demandSound(run, piecesOf(run), pieces);
      event(run.id, member.id, 'piece_drop', id);
      return pieceNow(run, id);
    });
  }

  const pieceList = (who, page) => paged(piecesOf(context(who).run), page, summary);
  const pieceShow = (who, { id }) => pieceNow(context(who).run, id);

  /** The first piece of the plan its one member can build and merge. Investigations are not bound to the order. */
  const nextInOrder = (run, pieces, memberId) => claimableOf(comparablePieces(run, pieces), comparable(run, run.project_config.sharedPaths))
    .find(piece => !piece.investigation && pendingMerges(piece, pieces).length === 0 && (!piece.takers || piece.takers.includes(memberId)));

  function reservePiece(run, id, holder, config) {
    setPiece(run, id, { status: 'claimed', claimed_by: holder });
    event(run.id, holder, 'claim', id, JSON.stringify(turnOrigin(currentLink(), config)));
  }

  function claim(who, { id }) {
    return transaction(() => {
      const { run, member } = context(who);
      demandBuilder(member);
      const pieces = piecesOf(run);
      const piece = found(pieces, 'piece', id, 'crew piece list');
      const against = [];
      const held = pieces.find(other => other.claimed_by === member.id);
      if (held) against.push(`you already hold ${held.id}: finish or release it first`);
      if (piece.status !== 'open') against.push(`${id} is ${piece.status}${piece.claimed_by ? ` by ${piece.claimed_by}` : ''}, not open`);
      for (const other of piece.depends_on) {
        const needed = pieces.find(one => one.id === other);
        if (needed?.status !== 'merged') against.push(`${id} waits for ${other} (${needed?.status ?? 'unknown'}), which must be merged`);
      }
      const blocker = !piece.investigation && inTheWay(run, pieces, id, piece.paths);
      if (blocker) against.push(blocker);
      const repair = waitsFor(piece).length > 0 ? { problem: waitingText(piece) } : adaptive ? recovery.claiming(run, member, piece) : null;
      if (repair?.problem) against.push(repair.problem);
      if (adaptive) {
        const pending = pendingMerges(piece, pieces);
        if (pending.length > 0) against.push(`it merges after ${pending.join(', ')}: build that first`);
        const next = !piece.investigation && nextInOrder(run, pieces, member.id);
        if (next && number(next.id) < number(id)) against.push(`${next.id} comes before it in the plan: claim ${next.id} first`);
      }
      if (against.length > 0) throw new Refused(`${id} cannot be claimed: ${against.join('; ')}`);
      if (pendingMerges(piece, pieces).length) checkReservations(run, pieces, [piece]);
      // A planner can claim a piece before the scheduler gets a turn. Protect that first pair.
      if (paired && piece.kind === 'work' && !pieces.some(one => one.kind === 'work' && ['claimed', 'merging', 'merged'].includes(one.status))) {
        const ready = pieces.filter(one => one.status === 'open' && one.depends_on.length === 0);
        const shared = run.project_config.sharedPaths;
        const pair = independentPair(ready, shared);
        if (pair && !ready.some(other => other !== piece && !overlap(piece.paths, other.paths, shared))) {
          throw new Refused(`${id} blocks parallel development. Claim ${pair[0].id} or ${pair[1].id} first.`);
        }
      }
      reservePiece(run, id, member.id, member.config);
      repair?.begins();
      observeReady(run.id);
      return pieceNow(run, id);
    });
  }

  function release(who, { reason }) {
    return transaction(() => {
      const { run, member } = context(who);
      demandBuilder(member);
      const piece = piecesOf(run).find(one => one.claimed_by === member.id && one.status === 'claimed');
      if (!piece) throw new Refused('you hold no piece to release');
      if (adaptive) recovery.demandReleasable(run, piece);
      giveBack(run, piece, member.id, reason);
      return pieceNow(run, piece.id);
    });
  }

  /** The turns are counted anew for whoever takes it next; the third time it is given back it is stuck. */
  function giveBack(run, piece, actor, reason) {
    const releases = piece.releases + 1;
    observeStaffing(run, piece, 'released');
    setPiece(run, piece.id, { status: releases >= RELEASES_BEFORE_STUCK ? 'stuck' : 'open', claimed_by: null, releases, turns_used: 0 });
    event(run.id, actor, 'release', piece.id, reason);
  }

  /** A piece the service takes back, such as one that used all its turns (§9.5). */
  const releaseByService = (runId, id, reason) => transaction(() => {
    const run = runOf(runId);
    const piece = found(piecesOf(run), 'piece', id, 'crew piece list');
    demand(piece.status === 'claimed', 'releaseByService: the piece must be claimed');
    // An attempt that used all its turns has failed; it is not a piece to try again as it is.
    if (adaptive && recovery.outOfTurns(run, piece, reason)) return;
    giveBack(run, piece, 'service', reason);
  });

  /**
   * Failed members that may try again: a new round, or the owner's answer (§10.2, §11.4). No more
   * of them than `limits.active` leaves room for.
   */
  const revive = (runId, ids) => transaction(() => {
    const members = membersOf(runId);
    const room = Math.max(0, runOf(runId).profile.limits.active - members.filter(isActive).length);
    const limited = cooldowns(runId);
    for (const member of members.filter(one => ids.includes(one.id) && one.status === 'failed' && !limited.has(one.config.provider)).slice(0, room)) {
      setMember(runId, member.id, { status: 'idle', failed_turns: 0 });
      event(runId, 'service', 'revived', member.id);
      joined(runId, member.id, runOf(runId).round);
    }
  });

  /** The members with a message they have not been given. */
  const unread = runId => new Set(readRows(db, 'messages', { run_id: runId }).filter(message => message.delivered_at === null).map(message => message.to_member));

  /** Those with a message that was sent to wake them and that they have not seen. */
  const woken = runId => new Set(readRows(db, 'messages', { run_id: runId, wakes: 1 }).filter(message => message.delivered_at === null).map(message => message.to_member));

  const setStatus = (runId, id, status) => setMember(runId, id, { status });

  /**
   * Called by the merge queue: the piece is merged, and notes about its files may be out of date
   * (§8.4). The new integration commit and the units it completes are recorded in the same
   * transaction, so that a killed crew never holds only some of them.
   */
  function merged(runId, { piece: id, changedFiles, commit, submitted, changes, proof, summary: told, done = [] }) {
    demand(Array.isArray(changedFiles) && changedFiles.every(changedFile) && new Set(changedFiles).size === changedFiles.length,
      'merged: changedFiles must be a list of distinct repository files');
    demand(typeof commit === 'string' && PATTERNS.git.test(commit), 'merged: integration commit must be a Git SHA');
    demand(typeof submitted === 'string' && PATTERNS.git.test(submitted), 'merged: submitted commit must be a Git SHA');
    demand(Array.isArray(changes), 'merged: changes must be a list of line ranges');
    const indexes = new Map(changedFiles.map((file, index) => [file, index]));
    const ranges = changes.map(change => {
      demand(isObject(change) && Object.keys(change).length === 3, 'merged: a change must identify its path and range');
      const range = [indexes.get(change.path), change.from, change.to];
      changedRange(range, changedFiles, 'merged');
      return range;
    });
    text(told, 'merged: summary');
    return transaction(() => {
      const run = runOf(runId);
      const pieces = piecesOf(run);
      const piece = found(pieces, 'piece', id, 'crew piece list');
      demand(['claimed', 'merging'].includes(piece.status), 'merged: the piece must be claimed');
      demandMergeReady(piece, pieces);
      demandNotWaiting(piece, 'It cannot be merged before that.');
      observeStaffing(run, piece, 'merged');
      setPiece(run, id, { status: 'merged', claimed_by: null, summary: told, merged_commit: commit });
      setRun(runId, { integration_commit: commit });
      for (const unit of done) update(db, 'units', { run_id: runId, round: run.round, id: unit }, { done: 1 });
      const marked = notesOf(runId).filter(note => note.paths.some(entry => changedFiles.some(file => touches(entry, file))));
      for (const note of marked) update(db, 'notes', { run_id: runId, id: note.id }, { possibly_outdated_by: id });
      if (adaptive) recovery.merged(run, id);
      // Persist attribution before the transaction makes the cleared claim visible.
      event(runId, piece.claimed_by, 'merged_by', id, String(changedFiles.length));
      for (const file of changedFiles) event(runId, piece.claimed_by, 'merged_path', id, file);
      event(runId, piece.claimed_by, 'submitted', id, submitted);
      if (proof) {
        const {cases,...header} = proof;
        event(runId,piece.claimed_by,'repair_proof',id,JSON.stringify({...header,count:cases.length}));
        for (const result of cases) event(runId,piece.claimed_by,'repair_result',id,JSON.stringify(result));
      }
      for (const range of ranges) event(runId, piece.claimed_by, 'changed_lines', id, JSON.stringify(range));
      // The queue advances its ref from this exact integration SHA. Capture
      // it before later deliveries or outside edits can move the baseline.
      event(runId, 'service', 'merged', id, JSON.stringify({ parentCommit: run.integration_commit, count: ranges.length }));
      observeReady(runId);
      return marked.map(note => shown({ ...note, possibly_outdated_by: id }));
    });
  }

  function addNote(runId, author, { kind, body, paths }) {
    const id = `N${nextNumber(runId, 'note', 1)}`;
    const at = time();
    insert(db, 'notes', { run_id: runId, id, kind, body, paths, author, possibly_outdated_by: null, revision: 1, created_at: at, updated_at: at });
    return shown(found(notesOf(runId), 'note', id, 'crew note search'));
  }

  const noteAdd = (who, given) => transaction(() => {
    const { run, member } = context(who);
    if (given.kind === 'owner') throw new Refused('only the owner writes owner notes: use another kind');
    return addNote(run.id, member.id, given);
  });

  /** An answer of the owner's, kept for every member (§11.4). */
  const ownerNote = (runId, { body }) => transaction(() => {
    runOf(runId);
    return addNote(runId, 'owner', { kind: 'owner', body, paths: [] });
  });

  /** A change to an existing note; the owner's answers are theirs alone. */
  const onNote = (who, id, work) => transaction(() => {
    const { run, member } = context(who);
    return work(run, member, found(notesOf(run.id), 'note', id, 'crew note search'));
  });
  const demandNotOwner = note => { if (note.kind === 'owner') throw new Refused(`${note.id} holds the owner's answer: add a note of your own instead`); };
  const changeNote = (run, id, changes) => {
    update(db, 'notes', { run_id: run.id, id }, changes);
    return shown(found(notesOf(run.id), 'note', id, 'crew note search'));
  };

  const noteEdit = (who, { id, ...changes }) => onNote(who, id, (run, member, note) => {
    demandNotOwner(note);
    if (changes.kind === 'owner') throw new Refused('only the owner writes owner notes: use another kind');
    event(run.id, member.id, 'note_edit', id, note.body);
    return changeNote(run, id, { ...changes, revision: note.revision + 1, possibly_outdated_by: null, updated_at: time() });
  });

  const noteDelete = (who, { id }) => onNote(who, id, (run, member, note) => {
    demandNotOwner(note);
    event(run.id, member.id, 'note_delete', id, note.body);
    db.prepare('DELETE FROM notes WHERE run_id = ? AND id = ?').run(run.id, id);
    return { id, deleted: true };
  });

  const noteConfirm = (who, { id }) => onNote(who, id, run => changeNote(run, id, { possibly_outdated_by: null, updated_at: time() }));

  /** Current notes first, then the possibly outdated ones; the newest first in each. */
  function noteSearch(who, { text: wanted, ...page }) {
    const { run } = context(who);
    const needle = wanted?.toLowerCase();
    const matching = notesOf(run.id)
      .filter(note => !needle || [note.body, ...note.paths].some(value => value.toLowerCase().includes(needle)))
      .sort((a, b) => (a.possibly_outdated_by === null ? 0 : 1) - (b.possibly_outdated_by === null ? 0 : 1) || number(b.id) - number(a.id));
    return paged(matching, page, shown);
  }

  function say(who, { to, text: body }) {
    return transaction(() => {
      const { run, member } = context(who);
      const others = membersOf(run.id).filter(one => !GONE.includes(one.status));
      if (to === member.id) throw new Refused('a message to yourself reaches nobody: name another member, or all');
      if (to !== 'all' && !others.some(one => one.id === to)) throw new Refused(`there is no member ${to} to hear it: crew status shows them`);
      const receivers = to === 'all' ? others.filter(one => one.id !== member.id && one.id !== 'reporter').map(one => one.id) : [to];
      for (const receiver of receivers) {
        post(run.id, member.id, receiver, body, { wakes: to !== 'all' });
      }
      return { sent: receivers };
    });
  }

  /** Newest first; what a page shows is delivered. */
  function inbox(who, page) {
    return transaction(() => {
      const { run, member } = context(who);
      const mine = readRows(db, 'messages', { run_id: run.id, to_member: member.id }).reverse();
      const listed = paged(mine, page, message => ({
        id: message.id, from: message.from_member, text: message.body, at: message.created_at, new: message.delivered_at === null,
      }));
      for (const message of listed.items) if (message.new) update(db, 'messages', { id: message.id }, { delivered_at: time() });
      return listed;
    });
  }

  const wait = who => transaction(() => {
    const { run, member } = context(who);
    update(db, 'members', { run_id: run.id, id: member.id }, { status: 'waiting', updated_at: time() });
    return { waiting: true };
  });

  /** Everything of a run the service process decides on. */
  function read(runId) {
    const run = runOf(runId);
    const found_ = { run, units: unitsOf(run), pieces: piecesOf(run), members: membersOf(runId), questions: openQuestions(run) };
    if (!adaptive) return found_;
    const asking = recovery.asking(runId);
    const pinned = owners.pinned(run);
    const typed = pinned ? owners.latest(run) : new Map();
    return {
      ...found_, pieces: recovery.withChains(run, found_.pieces), holds: recovery.openHolds(run),
      ...(pinned && { ownerDecisions: true, heldUnits: heldUnits(run) }),
      questions: found_.questions.map(one => {
        const current = typed.get(one.id);
        if (current) return { ...one, decisionKind: current.kind, generation: current.generation, mixed: mixesAuthority(current) };
        return asking.has(one.id) ? { ...one, generation: asking.get(one.id) } : one;
      }),
    };
  }

  function askOwner(who, given) {
    return transaction(() => {
      const { run, member } = context(who);
      const waiting = () => (owners.pinned(run) ? piecesOf(run).filter(piece => waitsFor(piece).length > 0) : []);
      const before = new Set(waiting().map(piece => piece.id));
      const asked = owners.ask(run, member, given, piecesOf(run).find(piece => piece.claimed_by === member.id)?.id ?? null);
      // Whoever builds what must wait now learns it with the next turn; until then nothing of it can be merged.
      for (const piece of waiting().filter(one => one.claimed_by && one.claimed_by !== member.id && !before.has(one.id))) {
        post(run.id, 'service', piece.claimed_by, `${waitingText(piece)}. Commit what you have and end your turn.`);
      }
      observeReady(run.id);
      return { asked };
    });
  }

  /**
   * Records what goes on, what waits and why, and what the round has used of its limits, when one of the first two changed.
   * `asked` names the questions that were just put, and is empty when a turn starts; without it those still open stay as they
   * were. A round that only waits therefore writes nothing, and neither does one that is taken up again with nothing new.
   */
  function observeReady(runId, { asked } = {}) {
    return transaction(() => {
      const run = runOf(runId);
      if (!adaptive || !owners.pinned(run)) return false;
      const questions = new Map(openQuestions(run).map(question => [question.id, question]));
      for (const id of asked ?? []) demand(questions.has(id), `observeReady: ${id} is not an open question`);
      const link = currentLink();
      const row = readRows(db, 'events', { run_id: runId, kind: READY_KIND }).at(-1);
      const last = row ? checkedRecord(row) : null;
      const same = last?.round === run.round && digest(last.link) === digest(link);
      const put = (asked ?? (same ? last.asked.filter(id => questions.has(id)) : [])).slice(0, MOST_REASONS);
      const typed = owners.latest(run);
      const waiting = put.length === 0 ? null
        : put.some(id => asksFor(questions.get(id), LIMIT_REACHED)) ? 'limit'
          : put.every(id => typed.get(id)?.kind === 'service') ? 'service' : 'answers';
      const pieces = piecesOf(run);
      const all = readyItems({ units: unitsOf(run), pieces, heldUnits: heldBy(run, rawPieces(run)).units });
      const items = all.slice(0, MOST_ITEMS).map(item => ({
        ...item, questionIds: item.questionIds.slice(0, MOST_REASONS), ruleIds: item.ruleIds.slice(0, MOST_REASONS), after: item.after.slice(0, MOST_REASONS),
      }));
      const whole = { waiting, asked: put, total: all.length, items };
      // Measured as it is stored. The last record is compared as cut for its own budget, so an unchanged board writes nothing.
      const cut = budget => fittedRecord(whole, candidate => JSON.stringify({ version: 1, link, round: run.round, ...candidate, budget }).length <= OWNER_QUESTION_DETAIL);
      if (same && digest({ waiting: last.waiting, asked: last.asked, total: last.total, items: last.items }) === digest(cut(last.budget))) return false;
      const { minutes, tokens } = roundBudget({ db, runId, round: run.round, limits: run.profile.limits, answered: answeredQuestions(runId), now: now() });
      const budget = { minutesUsed: Math.floor(minutes.used), minutesLimit: minutes.limit, tokensUsed: tokens.used, tokensLimit: tokens.limit, unknownTurns: tokens.unknownTurns };
      const record = cut(budget);
      event(runId, 'service', READY_KIND, 'board', detailOf(READY_KIND, { link, round: run.round, ...record, budget }));
      return true;
    });
  }

  // ---- a claim that waits for the owner ----------------------------------------------------------

  const suspended = runId => {
    const settled = new Map(readRows(db, 'events', { run_id: runId, kind: 'hold_settled' }).map(row => [Number(row.subject), row.detail]));
    return readRows(db, 'events', { run_id: runId, kind: 'hold_suspended' }).map(row => ({ id: row.id, pieceId: row.subject, memberId: row.detail, kept: settled.get(row.id) }));
  };
  /** Claims given back whose worktree still holds their work. Its member gets no turn before that is put away. */
  const suspensions = runId => suspended(runId).filter(one => one.kept === undefined).map(({ id, memberId, pieceId }) => ({ id, memberId, pieceId }));
  /** The refs with what was built of a piece before it had to wait. */
  function unfinishedWork(runId) {
    const refs = new Map();
    for (const { pieceId, kept } of suspended(runId)) if (kept) refs.set(pieceId, [...refs.get(pieceId) ?? [], kept]);
    return refs;
  }

  /** Opens a claimed piece that waits for the owner, so that its member can build something else. No release and no attempt is counted. */
  function suspendHeld(runId, memberId) {
    return transaction(() => {
      const run = runOf(runId);
      const piece = piecesOf(run).find(one => one.claimed_by === memberId && one.status === 'claimed');
      if (!piece) throw new Refused(`${memberId} holds no piece to give back`);
      if (waitsFor(piece).length === 0) throw new Refused(`${piece.id} waits for no answer`);
      observeStaffing(run, piece, 'released');
      setPiece(run, piece.id, { status: 'open', claimed_by: null });
      event(runId, 'service', 'hold_suspended', piece.id, memberId);
      return readRows(db, 'events', { run_id: runId, kind: 'hold_suspended', subject: piece.id }).at(-1).id;
    });
  }

  /** `kept` is the ref its unfinished work is under, or null when there was none. */
  function suspensionSettled(runId, id, kept) {
    demand(kept === null || (typeof kept === 'string' && kept.trim() !== ''), 'suspensionSettled: kept must be a ref or null');
    transaction(() => {
      const one = suspended(runId).find(entry => entry.id === id);
      demand(one, `suspensionSettled: there is no suspended claim ${id}`);
      if (one.kept !== undefined) return;
      event(runId, 'service', 'hold_settled', String(id), kept ?? '');
      post(runId, 'service', one.memberId, `${one.pieceId} waits for the owner and is open again. ${kept ? `Your unfinished work on it is kept at ${kept}, and y` : 'Y'}our worktree is back at the merged work. Take a piece that can be built now.`);
    });
  }

  function addQuestion(run, asker, { question, recommended, options }) {
    const id = `Q${nextNumber(run.id, 'question', 1)}`;
    insert(db, 'questions', {
      run_id: run.id, round: run.round, id, asked_by: asker, question, options, recommended, answer: null, created_at: time(), answered_at: null,
    });
    event(run.id, asker, 'question', id);
    return id;
  }

  /**
   * The owner's answer to the questions that were put (§11.4): given to whoever asked, kept as an
   * owner note, and stuck pieces are open again with their counts started afresh.
   */
  function answer(runId, { ids, text: given, note }) {
    demand(Array.isArray(ids) && ids.length > 0, 'answer: ids must name the questions that were put');
    text(given, 'answer: text');
    text(note, 'answer: note');
    transaction(() => {
      const run = runOf(runId);
      demand(!adaptive || !ids.some(id => recovery.asking(runId).has(id)), 'answer: a blocked repair is answered with recoveryAnswer');
      const asked = openQuestions(run).filter(question => ids.includes(question.id));
      const typed = owners.pinned(run) ? owners.latest(run) : new Map();
      demand(!asked.some(question => protectedKind(typed.get(question.id)?.kind)), 'answer: a protected owner question requires a bound host answer');
      demand(!asked.some(question => typed.has(question.id) && mixesAuthority(typed.get(question.id))),
        'answer: a technical question also asks for access or for leave to delete something or for leave to pass data on, or would let more people see or use something. Ask for permission in a question of its own');
      for (const question of asked) {
        const current = typed.get(question.id);
        if (current) {
          owners.settle(run, question, current, { operationId: null, action: 'answer', answer: given, via: 'terminal' });
          continue;
        }
        update(db, 'questions', { run_id: runId, id: question.id }, { answer: cut(given, 4000), answered_at: time() });
        if (question.asked_by !== 'service') post(runId, 'owner', question.asked_by, `The owner answered your question "${cut(question.question, 500)}": ${given}`, { wakes: true });
      }
      if (asked.length > 0 && asked.every(question => typed.get(question.id)?.kind === 'technical')) return;
      addNote(runId, 'owner', { kind: 'owner', body: cut(note, 2000), paths: [] });
      for (const piece of piecesOf(run).filter(one => one.status === 'stuck')) setPiece(run, piece.id, { status: 'open', releases: 0, turns_used: 0 });
      setRun(runId, { reopened: 0 });
    });
  }

  /** Why a piece was last given back. */
  const releaseReason = (runId, id) => readRows(db, 'events', { run_id: runId, kind: 'release', subject: id }).at(-1)?.detail ?? '';
  const answeredQuestions = runId => readRows(db, 'questions', { run_id: runId, round: runOf(runId).round }).filter(one => one.answer !== null);
  /** What the split called the round's work, and why; null while it is not split. */
  const scopeOf = runId => {
    const { scope } = runOf(runId);
    if (scope === null) return null;
    return { scope, reason: readRows(db, 'events', { run_id: runId, kind: 'scope' }).at(-1)?.detail ?? '' };
  };
  const summaries = runId => piecesOf(runOf(runId)).filter(piece => piece.status === 'merged' && piece.kind !== 'split')
    .map(({ id, title, summary: told }) => ({ id, title, summary: told }));
  const notes = runId => notesOf(runId).map(shown);
  const message = (runId, { from, to, body }) => transaction(() => {
    runOf(runId);
    post(runId, from, to, body);
  });
  const setConversation = (runId, id, conversationId) => setMember(runId, id, { conversation_id: conversationId });
  function readyReporter(runId) {
    const { profile } = runOf(runId);
    const limits = cooldowns(runId);
    const preferred = reporterConfigOf(profile);
    const agent = (preferred && !limits.has(preferred.provider) ? preferred : null)
      ?? profile.members.find(one => !limits.has(one.provider));
    if (!agent) return Math.min(...[...(preferred ? [preferred] : []), ...profile.members].map(one => limits.get(one.provider)));
    const current = found(membersOf(runId), 'member', REPORTER, 'crew status');
    if (current.config.name !== agent.name || current.config.provider !== agent.provider || current.config.model !== agent.model || current.config.effort !== agent.effort) {
      setMember(runId, REPORTER, { config: agent, conversation_id: null });
    }
    return null;
  }

  const setRun = (runId, changes) => {
    const write = () => update(db, 'crew_runs', { id: runId }, { ...changes, updated_at: time() });
    if (!Object.hasOwn(changes, 'last_applied_tree')) return write();
    transaction(() => {
      write();
      const run = runOf(runId);
      record(runId, 'applied_tree', run.integration_commit, run.last_applied_tree);
    });
  };
  const setMember = (runId, id, changes) => update(db, 'members', { run_id: runId, id }, { ...changes, updated_at: time() });
  /** The commit of the first piece that was merged in this round, or null. */
  function firstMerge(runId) {
    const commits = new Map(piecesOf(runOf(runId)).filter(piece => piece.merged_commit !== null).map(piece => [piece.id, piece.merged_commit]));
    const first = readRows(db, 'events', { run_id: runId, kind: 'merged' }).find(row => commits.has(row.subject));
    return first ? commits.get(first.subject) : null;
  }

  const record = (runId, kind, subject, detail = '') => event(runId, 'service', kind, subject, detail.slice(0, 2000));

  function demandMergeReady(piece, pieces) {
    const pending = pendingMerges(piece, pieces);
    if (pending.length) throw new Refused(`${piece.id} must merge after ${pending.join(', ')}. Keep your claim, commit your work, and end your turn. The scheduler will resume you when ready.`);
  }

  /** Takes the member's claimed piece into the merge queue. */
  function beginFinish(who) {
    return transaction(() => {
      const { run, member } = context(who);
      demandBuilder(member);
      const pieces = piecesOf(run);
      const piece = pieces.find(one => one.claimed_by === member.id);
      if (!piece) throw new Refused('you hold no piece to finish: claim one first');
      if (piece.kind === 'split') throw new Refused('the split piece is finished by `crew plan add`');
      if (piece.investigation) throw new Refused(`${piece.id} is an investigation and merges nothing: publish \`crew evidence\`, then \`crew conclude\``);
      if (piece.status === 'merging') throw new Refused(`${piece.id} is already being merged`);
      demandNotWaiting(piece, 'Keep your claim, commit what you have and end your turn. The crew says when to go on.');
      demandMergeReady(piece, pieces);
      if (adaptive) recovery.demandFinishable(run, member, piece);
      if (paired && piece.kind === 'work') {
        const others = pieces.filter(other => other.id !== piece.id && other.kind === 'work');
        if (!others.some(other => ['claimed', 'merging', 'merged'].includes(other.status))) {
          throw new Refused('Two developers must build in parallel. Use `crew piece add` to split off independent work and `crew piece amend` to narrow your paths. Check `crew status` for the other developer’s claim before finishing.');
        }
      }
      setPiece(run, piece.id, { status: 'merging' });
      return { run, member, piece: pieceNow(run, piece.id), paired, generation: investigations.generationOf(run.id, piece.id),
        plan: piece.kind === 'repair' || piece.created_by === REPORTER ? repairPlan(db,piece) : null };
    });
  }

  /** A refused piece goes back to its member, or is open again when that member is gone. */
  function refuseFinish(runId, id, reason) {
    transaction(() => {
      const run = runOf(runId);
      const piece = found(piecesOf(run), 'piece', id, 'crew piece list');
      if (piece.status !== 'merging') return;
      const gone = GONE.includes(membersOf(runId).find(member => member.id === piece.claimed_by)?.status);
      if (gone) observeStaffing(run, piece, 'released');
      setPiece(run, id, gone ? { status: 'open', claimed_by: null } : { status: 'claimed' });
      record(runId, 'finish_refused', id, reason);
    });
  }

  /** A piece over the whole repository, so that nothing is claimed beside it (§11.2). */
  function addRepair(runId, goal, check) {
    const attribution = failedCheckAttribution(check);
    return transaction(() => {
      const run = runOf(runId);
      const id = `P${nextNumber(runId, 'piece', 0)}`;
      insertWork({ ...newPiece(run, { id: 'service' }, id, { title: 'Repair the final check', goal, covers: [], paths: ['./'], depends_on: [] }), kind: 'repair' });
      event(runId, 'service', 'repair', id, JSON.stringify(attribution));
      return id;
    });
  }

  /** A question of the service's own for the owner (§11.4). */
  const ask = (runId, { question, recommended }) => transaction(() => owners.service(runOf(runId), {
    question: cut(question, 1000), recommended: cut(recommended, 1000), options: [],
  }));

  /** The messages a member has not seen, oldest first; the turn that carries them delivers them (§8.5). */
  const messagesFor = (runId, memberId) => readRows(db, 'messages', { run_id: runId, to_member: memberId }).filter(message => message.delivered_at === null);

  /** Records a turn, with the ids of the messages its prompt carries, and counts it against the piece held. Returns its number. */
  function startTurn(runId, memberId, link = null, messageIds = []) {
    return transaction(() => {
      const run = runOf(runId);
      const { status: now_, config } = found(membersOf(runId), 'member', memberId, 'crew status');
      demand(!GONE.includes(now_), `startTurn: ${memberId} is ${now_}, and a turn would bring it back`);
      requireAvailable(runId, config.provider);
      const turns = readRows(db, 'turns', { run_id: runId, round: run.round, member_id: memberId });
      demand(!turns.some(turn => turn.ended_at === null), `startTurn: ${memberId} already has an open turn`);
      demand(!adaptive || !investigations.stopping(runId).has(memberId), `startTurn: ${memberId} has a stop that is not confirmed`);
      const held = piecesOf(run).find(piece => piece.claimed_by === memberId);
      demand(held?.status !== 'merging', `startTurn: ${memberId} is merging ${held?.id}`);
      const number_ = turns.length + 1;
      insert(db, 'turns', {
        run_id: runId, round: run.round, member_id: memberId, number: number_, started_at: time(), ended_at: null, exit_code: null, outcome: null,
        input_tokens: null, output_tokens: null, cost_usd: null,
      });
      // The turn and its attribution must survive a crash together, including open turns.
      record(runId, 'turn_origin', [run.round, memberId, number_].join(':'), JSON.stringify(turnOrigin(link, config)));
      const work = memberId === REPORTER ? REPORTER : held && workOf(held);
      if (work) record(runId, 'turn_work', [run.round, memberId, number_].join(':'), work);
      if (held) setPiece(run, held.id, { turns_used: held.turns_used + 1 });
      for (const id of messageIds) {
        const [message] = readRows(db, 'messages', { id });
        demand(message?.run_id === runId && message.to_member === memberId, `startTurn: message ${id} is not for ${memberId}`);
        if (message.delivered_at === null) update(db, 'messages', { id }, { delivered_at: time() });
      }
      setMember(runId, memberId, { status: 'working' });
      return number_;
    });
  }

  /**
   * What one turn used, where its CLI gives the total of the conversation. The last totals are kept as
   * an event, so that a crew started again still knows them. After one that fell, or that is not
   * given, the turn's own use is unknown.
   */
  function usedSince(runId, memberId, conversationId, { tokens, costUsd }, totals) {
    const last = readRows(db, 'events', { run_id: runId, kind: 'conversation_used', subject: memberId })
      .map(one => JSON.parse(one.detail)).findLast(one => one.conversationId === conversationId) ?? { input: 0, output: 0, costUsd: 0 };
    const now_ = { conversationId, input: tokens?.input ?? last.input, output: tokens?.output ?? last.output, costUsd: costUsd ?? last.costUsd };
    record(runId, 'conversation_used', memberId, JSON.stringify(now_));
    const fell = now_.input < last.input || now_.output < last.output;
    return {
      tokens: !totals.tokens || tokens === null ? tokens : fell ? null : { input: tokens.input - last.input, output: tokens.output - last.output },
      costUsd: !totals.cost || costUsd === null ? costUsd : costUsd < last.costUsd ? null : costUsd - last.costUsd,
    };
  }

  const turnKey = row => [row.round, row.member_id, row.number].join(':');

  /**
   * Ends a turn and records that it did, in the caller's transaction: the one place that does, so
   * that a turn is never closed twice or without its event. The conversation is kept as a digest.
   * A turn from before turns were linked has no opening either, and gets no closing.
   */
  function closeTurn(turn, conversationId, changes) {
    const { run_id, round, member_id, number: number_ } = turn;
    demand(turn.ended_at === null, 'closeTurn: the turn has ended');
    update(db, 'turns', { run_id, round, member_id, number: number_ }, { ended_at: time(), ...changes });
    const of = kind => readRows(db, 'events', { run_id, kind, subject: turnKey(turn) })[0];
    const origin = of('turn_origin');
    if (!origin) return;
    // One that began with nothing in hand worked on what it claimed first. A lone member splits and
    // builds in one turn: that turn is counted as the building it was for.
    const claims = readRows(db, 'events', { run_id, kind: 'claim' }).filter(one => one.actor === member_id && one.id > origin.id)
      .map(one => workOf(readRows(db, 'pieces', { run_id, id: one.subject })[0]));
    const begun = of('turn_work')?.detail ?? claims[0] ?? null;
    const work = adaptive && begun === 'split' ? claims.find(one => one !== 'split') ?? begun : begun;
    record(run_id, 'turn_closed', turnKey(turn), JSON.stringify({ sessionKey: conversationId === null ? null : sha(conversationId), work }));
  }

  // A cumulative reading after a gap still belongs in the run total. Only
  // credit it to one attempt if every intervening turn has the same origin.
  function markSharedUsage(turn, totals, usage) {
    let tokens = totals.tokens && usage.tokens != null;
    let cost = totals.cost && usage.costUsd != null;
    if (!tokens && !cost) return;
    const { run_id, member_id } = turn;
    const eventFor = (row, kind) => readRows(db, 'events', { run_id, kind, subject: turnKey(row) })[0];
    const prior = readRows(db, 'turns', { run_id, member_id }).filter(row => row.ended_at !== null);
    for (const row of prior.reverse()) {
      tokens &&= (row.input_tokens === null || row.output_tokens === null) && !eventFor(row, 'tokens_reset');
      cost &&= row.cost_usd === null && !eventFor(row, 'cost_reset');
      if (!tokens && !cost) return;
      if (row.round !== turn.round || eventFor(row, 'turn_origin')?.detail !== eventFor(turn, 'turn_origin')?.detail) {
        record(run_id, 'shared_usage', turnKey(turn), tokens && cost ? 'both' : tokens ? 'tokens' : 'cost');
        return;
      }
    }
  }

  /** `totals` says which of `tokens` and `costUsd` are those of the conversation so far, and not of this turn alone. */
  function endTurn(runId, memberId, number_, { outcome, exitCode, conversationId, totals, ...figures }) {
    demand(typeof totals?.tokens === 'boolean' && typeof totals.cost === 'boolean', 'endTurn: totals must say whether tokens and cost are the conversation\'s');
    transaction(() => {
      const run = runOf(runId);
      const key = { run_id: runId, round: run.round, member_id: memberId, number: number_ };
      const [turn] = readRows(db, 'turns', key);
      demand(turn?.ended_at === null, `endTurn: ${memberId} turn ${number_} is not open in round ${run.round}`);
      const { tokens, costUsd } = (totals.tokens || totals.cost) && conversationId !== null
        ? usedSince(runId, memberId, conversationId, figures, totals) : figures;
      const member = found(membersOf(runId), 'member', memberId, 'crew status');
      if (adaptive && outcome === 'usage_limit') {
        const at = now().getTime();
        const until = figures.retryAt === null ? at + usageRestMs
          : Math.max(resetTime(figures.retryAt, `endTurn: ${memberId} retryAt`), at + Math.min(LEAST_REST_MS, usageRestMs));
        const untilIso = new Date(until).toISOString();
        event(runId, memberId, 'provider_limit', member.config.provider, untilIso);
        // Without an announced reset the time is a guess, which is no reason to hold up other runs.
        if (figures.retryAt !== null) shareLimit(member.config.provider, untilIso, runId);
      }
      // Falling counters supplied a new baseline even though this delta is unknown.
      if (figures.tokens != null && tokens === null) record(runId, 'tokens_reset', turnKey(turn));
      if (figures.costUsd != null && costUsd === null) record(runId, 'cost_reset', turnKey(turn));
      if (conversationId !== null && member.conversation_id === conversationId) markSharedUsage(turn, totals, { tokens, costUsd });
      closeTurn(turn, conversationId, {
        outcome, exit_code: exitCode, input_tokens: tokens?.input ?? null, output_tokens: tokens?.output ?? null, cost_usd: costUsd,
      });
      // An interrupted turn and one that met a usage limit are nobody's failure.
      const failed = ['failed', 'timed_out'].includes(outcome) ? member.failed_turns + 1 : member.failed_turns;
      // A late result records usage without reviving a departed member.
      const next = GONE.includes(member.status) ? member.status : 'idle';
      setMember(runId, memberId, { status: next, conversation_id: conversationId, failed_turns: outcome === 'ok' ? 0 : failed });
    });
  }

  /** Turns a killed crew never saw end. */
  function endUnfinishedTurns(runId) {
    transaction(() => {
      const members = membersOf(runId);
      const turns = readRows(db, 'turns', { run_id: runId });
      // Older crews persisted the outcome and origin but not the reset. Use the same
      // untimed limit measured from turn end, never from the timestamp of this restart.
      if (adaptive && !readRows(db, 'events', { run_id: runId, kind: 'provider_limit' }).length) {
        for (const turn of turns.filter(one => one.outcome === 'usage_limit')) {
          const until = Date.parse(turn.ended_at) + usageRestMs;
          if (until <= now().getTime()) continue;
          const [origin] = readRows(db, 'events', { run_id: runId, kind: 'turn_origin', subject: turnKey(turn) });
          const { provider } = checkedOrigin(eventData(origin));
          event(runId, turn.member_id, 'provider_limit', provider, new Date(until).toISOString());
        }
      }
      for (const turn of turns.filter(one => one.ended_at === null)) {
        // The conversation it resumed. One it began is unknown: its CLI never got to name it.
        closeTurn(turn, found(members, 'member', turn.member_id, 'crew status').conversation_id, { outcome: 'stopped' });
        record(runId, 'turn_unseen', turnKey(turn));
      }
      for (const member of members.filter(one => one.status === 'working')) setMember(runId, member.id, { status: 'idle' });
    });
  }

  const demandAdaptive = () => {
    if (!adaptive) throw new Refused('investigations are part of an Adaptive round only');
  };
  const investigations = createInvestigations({
    db, now, transaction, currentLink, onStops, context, piecesOf, unitsOfRun: unitsOf, membersOf, comparable, demandBuilder,
    hasRepairIssues: run => Boolean(roundIssues(db, run)), demandSplit,
    insertWork, newPiece, setPiece, setMember, observeStaffing, post, nextNumber,
  });
  const recovery = createRecovery({
    db, now, transaction, currentLink, resting: restingMembers, cooldowns, context, runOf, rawPieces, piecesOf, comparable, unitsOf, membersOf, demandBuilder,
    roundIssueIds: run => { const pin = roundIssues(db, run); return pin ? [...pin.issues.keys()] : null; },
    addQuestion, setPiece, setMember, post, newMember, reservePiece, nextNumber, event, startedIn, answeredQuestions, observeStaffing, addNote,
    heldUnits, retireMember: (run, id, reason) => retireMember(run, 'service', id, reason), folderOf: (runId, id) => memberFolder(home, runId, id),
  });
  const owners = ownerQuestions({
    db, currentLink, event, addQuestion, openQuestions, post, time,
    buildersOf: (run, id) => piecesOf(run).filter(piece => waitsFor(piece).includes(id) && piece.claimed_by).map(piece => piece.claimed_by),
    obligationIds: run => [
      ...obligationsOf(run).map(one => one.id),
      ...unitsOf(run).map(one => one.id),
    ],
  });
  const ofRecovery = (name, operation = recovery[name]) => (...given) => {
    if (!adaptive) throw new Refused('the repair ledger is part of an Adaptive round only');
    return operation(...given);
  };
  const inAdaptive = name => (who, given) => {
    demandAdaptive();
    return investigations[name](who, given);
  };

  /** What a member must still hold to run a check: a claim, and no stop. */
  function authoriseCheck(who) {
    const { run, member } = context(who);
    demandBuilder(member);
    const piece = piecesOf(run).find(one => one.claimed_by === member.id && one.status === 'claimed');
    if (!piece) throw new Refused('you hold no claim: claim a piece before running a check for it');
    return { run, member, piece: shown(piece) };
  }

  /** Whether this claim of the piece may still reach the integration branch. */
  function landable(runId, pieceId, generation) {
    const piece = found(piecesOf(runOf(runId)), 'piece', pieceId, 'crew piece list');
    return ['claimed', 'merging'].includes(piece.status) && waitsFor(piece).length === 0 && investigations.generationOf(runId, pieceId) === generation;
  }

  return {
    investigate: inAdaptive('investigate'), evidence: inAdaptive('evidence'), conclude: inAdaptive('conclude'),
    pendingStops: investigations.pendingStops, stopConfirmed: investigations.stopConfirmed, stopUnconfirmed: investigations.stopUnconfirmed,
    authoriseCheck, landable,
    diagnose: ofRecovery('diagnose'), unable: ofRecovery('unable'), reconcile: ofRecovery('reconcile'),
    reserveSpecialist: ofRecovery('reserveSpecialist'),
    recoveryAnswer: ofRecovery('recoveryAnswer', (runId, given) =>
      transaction(() => {
        const reply = owners.host(runOf(runId), given, recovery.recoveryAnswer);
        if (reply.state === 'applied') observeReady(runId);
        return reply;
      })),
    observeScope: ofRecovery('observeScope'), observeReady,
    suspendHeld, suspensions, suspensionSettled,
    adaptive, read, setRun, beginFinish, refuseFinish, endUnfinishedTurns, addRepair, ask, messagesFor, startTurn, endTurn, record, cooldowns, readyReporter, parkedLimit, waitingAtLimit,
    askOwner, answer, message, releaseByService, revive, unread, woken, setStatus, releaseReason, answeredQuestions, scopeOf, summaries, notes, setConversation,
    createRun, starterOf, forAnotherRun, startRound, newRound, rebrief, addReporter, renewToken, addMember, memberOfToken, endMember, merged, ownerNote,
    status, brief, planAdd, premise, pieceAdd, pieceAmend, pieceDrop, pieceList, pieceShow, claim, release,
    noteAdd, noteEdit, noteDelete, noteConfirm, noteSearch, say, inbox, wait, recruit, submitEstimate, latestEstimate, evaluateStaffing, wake, retire, keptAs, startedIn, firstMerge, startFailed, resumeStarts,
  };
}
