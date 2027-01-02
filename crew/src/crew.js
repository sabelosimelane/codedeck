/**
 * A crew in one run worktree (Spec §9 to §12). It is given briefs, corrections and answers with
 * `post`, and `advance` works until there is something to tell the host: complete, continue or
 * questions. One `advance` runs at a time; what is posted meanwhile is taken between turns.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adapterOf } from './adapters/index.js';
import { createBoard, memberFolder, USAGE_REST_MS } from './board/board.js';
import { checkWorkflowGreenProofs } from './board/repair-proof.js';
import { cleanRun, processLogOf, pruneRuns, removeMemberWorktree, runningIn } from './clean.js';
import { openDatabase } from './board/db.js';
import { bootstrap, checkPreviousSetup } from './bootstrap.js';
import { roundBudget } from './budget.js';
import { internalRepair, readRows } from './board/rows.js';
import { checkedAdaptive, readUnits } from './board/units.js';
import { MOST_ANSWER, protectedKind } from './board/recovery-records.js';
import { loadProjectConfig } from './config.js';
import { canBootstrap, discoverChecks } from './discover-checks.js';
import { forScheduling } from './investigation.js';
import { gitOutput } from './git.js';
import { absolute, checkedPluginsOff, demand, isObject, text } from './guard.js';
import { createMerge, identityOf, refName } from './merge.js';
import { loadProfile, reporterConfigOf, validateProfiles } from './profiles.js';
import { demandSwitchedOn } from './settings.js';
import { firstPrompt, nextPrompt, reporterAgainPrompt, reporterPrompt } from './prompts.js';
import { createReporting } from './reporter.js';
import { clean as cleanLine } from './terminal/screen.js';
import { boardLines as ownerBoard, removeOwnerFile, writeOwnerFile } from './report.js';
import { ALL_FAILED, asksFor, FINAL_CHECK, isBareAcceptance, LIMIT_REACHED, placesQuestion, RECOVERY } from './service-questions.js';
import { createCrewServer, socketPathFor } from './service/server.js';
import { createServices } from './services/stack.js';
import { commitSnapshot } from './snapshot.js';
import { claimToSuspend, claimableOf, newMemberWanted, parallelWork, pendingMerges, slotsOf, takeoverAt, turnsToGive } from './staffing.js';
import { agentKey } from './starters.js';
import { checkedLink, repairBrief } from './turn-origin.js';
import { runTurn } from './turns.js';
import { createMemberWorktree, isReady, linkedRoot } from './worktrees.js';

const REPORTER = 'reporter';
const MOST_REPAIRS = 3;
const MOST_FAILED_TURNS = 2;
const MOST_STALLED = 2;
const REPORTER_TURNS = 2;
const MOST_QUESTIONS = 5;
const INPUTS = { brief: 'brief', correction: 'text', answer: 'text' };
const PAIR_UNAVAILABLE = 'Automatic development requires two available members';

function installed(command, searched) {
  return searched.split(path.delimiter).filter(Boolean).some(folder => {
    const file = path.join(folder, command);
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) return false;
      throw error;
    }
  });
}

/** Spec §9.1, step 1: everything that makes a crew refuse, before anything is made. */
async function checkWorktree(folder) {
  const root = await linkedRoot(folder);
  const paths = (await gitOutput(root, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply'])).trim().split('\n');
  if (paths.some(entry => existsSync(entry))) throw new Error(`a merge or a rebase is in progress in ${root}: finish or abort it first`);
  if (/^160000 /m.test(await gitOutput(root, ['ls-files', '-s']))) throw new Error(`${root} has submodules, which a crew cannot work with`);
  return root;
}

const finished = ({ units, pieces }) => units.every(unit => unit.done === 1) && pieces.every(piece => ['merged', 'dropped'].includes(piece.status));
/** The units no piece covers yet, without those that wait for the owner. */
function uncoveredOf({ units, pieces, heldUnits = [] }) {
  if (pieces.some(piece => piece.kind === 'split' && piece.status !== 'merged')) return [];
  const covered = new Set(forScheduling(pieces).filter(piece => piece.status !== 'dropped').flatMap(piece => piece.covers));
  return units.filter(unit => unit.done === 0 && !covered.has(unit.id) && !heldUnits.includes(unit.id));
}
const boardLines = pieces => pieces.map(piece => `- ${piece.id} ${piece.status}${waitsForOwner(piece) ? `, waits for ${piece.waits_for.join(', ')}` : ''}: ${piece.title}`).join('\n');
const behind = (worktree, integration) => gitOutput(worktree, ['merge-base', '--is-ancestor', integration, 'HEAD']).then(() => false, error => {
  if (error.code !== 1) throw error;
  return true;
});
/** What no text typed at the terminal answers. */
const needsMoreThanText = question => protectedKind(question.decisionKind) || question.mixed === true;
/** The questions that are put now: a reached limit or a blocked repair alone, so that the answer is about nothing else. */
const putOf = (questions, ownerDecisions) => {
  const alone = [LIMIT_REACHED, RECOVERY].map(opening => questions.find(question => asksFor(question, opening))).find(Boolean);
  if (alone) return [alone];
  if (!ownerDecisions) return questions.slice(0, MOST_QUESTIONS);
  const direct = questions.filter(question => !needsMoreThanText(question));
  if (direct.length > 0) return direct.slice(0, MOST_QUESTIONS);
  // Together, so that the decision about any of them lets its work go on. One that mixes a technical choice with
  // access can be answered by nobody, so it hides no decision.
  const bound = questions.filter(question => !question.mixed);
  return bound.length > 0 ? bound.slice(0, MOST_QUESTIONS) : questions.slice(0, 1);
};
const asksForPlace = question => asksFor(question, LIMIT_REACHED) && question.question.includes(' members ');
/** A decision of the owner's, a blocked rule or one more member: what does not wait for it goes on meanwhile. */
const leavesWorkFree = question => asksFor(question, RECOVERY) || asksForPlace(question) || (question.decisionKind !== undefined && question.decisionKind !== 'service');
const waitsForOwner = piece => (piece.waits_for?.length ?? 0) > 0;
/** What the reporter writes its REDESIGN lines from: each diagnosis of each rule once. */
const diagnosesOf = pieces => [...new Map(pieces.filter(piece => piece.recovery).map(piece => [piece.recovery.id, piece.recovery])).values()]
  .flatMap(chain => chain.diagnoses.map(diagnosis => ({ rule: chain.id, ...diagnosis })));
const shownQuestion = ({ id, question, recommended, options }, bound) => ({
  question: bound ? `[${id}] ${question}` : question, recommended, ...(options.length > 0 && { options }),
});

/** Evaluate open adaptive staffing opportunities using the board's transactional evaluateStaffing(). */
export function evaluateAdaptiveOpportunities({ board, runId, pieces, members }) {
  const requester = members.find(member => member.id !== 'reporter' && !['failed', 'retired'].includes(member.status)
    && pieces.some(piece => !piece.held && piece.claimed_by === member.id && ['claimed', 'merging'].includes(piece.status)));
  if (!requester) return [];
  const decisions = [];
  for (const piece of pieces) {
    if (piece.kind !== 'work' || piece.investigation || piece.status !== 'open' || piece.held || piece.reserved || piece.recovery) continue;
    const proposal = board.latestEstimate(runId, piece.id);
    if (!proposal) continue;
    decisions.push(board.evaluateStaffing(runId, { requester: requester.id, piece: piece.id, ...proposal }));
  }
  return decisions;
}

export async function openCrew({
  worktree, home, profileName, suppliedProfile, print, onCounts = () => {}, env = process.env, services = createServices({ home }),
  now = () => new Date(), usageRestMs = USAGE_REST_MS, autoChecks = false, adaptive = null, stopMs = 15_000, random = Math.random,
}) {
  absolute(worktree, 'openCrew: worktree');
  demand(typeof autoChecks === 'boolean', 'openCrew: autoChecks must be a boolean');
  adaptive = checkedAdaptive(adaptive, 'openCrew');
  demand(adaptive === null || autoChecks, 'openCrew: adaptive needs automatic check discovery');
  const paired = autoChecks && adaptive === null;
  absolute(home, 'openCrew: home');
  demand(typeof print === 'function', 'openCrew: print must be a function');
  demand(typeof onCounts === 'function', 'openCrew: onCounts must be a function');
  demand(isObject(env), 'openCrew: env must be an object');
  demand(typeof now === 'function', 'openCrew: now must be a function');
  demand(typeof random === 'function', 'openCrew: random must be a function');
  demand(Number.isInteger(usageRestMs) && usageRestMs >= 1, 'openCrew: usageRestMs must be a whole number of at least 1');

  demand(Number.isInteger(stopMs) && stopMs > 0 && stopMs <= 2 ** 31 - 1, 'openCrew: stopMs must be a positive timer interval');
  if (suppliedProfile !== undefined) {
    text(profileName, 'openCrew: profileName');
    validateProfiles({ version: 1, profiles: { [profileName]: suppliedProfile } });
    suppliedProfile = structuredClone(suppliedProfile);
  }
  demandSwitchedOn(home);
  const root = await checkWorktree(worktree);
  const checkAdaptiveProfile = given => demand(adaptive === null || given.staffing === 'self',
    `Adaptive development profile ${profileName} must use self staffing.`);
  const savedProfile = () => suppliedProfile ?? loadProfile(home, profileName);
  // An edit to the lineup cannot change a workflow's approved resource limits.
  const refreshedProfile = run => ({ ...savedProfile(), limits: run.profile.limits });
  async function checkProviders(given) {
    checkAdaptiveProfile(given);
    for (const provider of new Set([...given.members, reporterConfigOf(given)].map(one => one.provider))) {
      const { command, preflight } = adapterOf(provider);
      if (!installed(command, env.PATH ?? '')) throw new Error(`${command} is not installed: the profile needs it on PATH`);
      if (preflight) await preflight(env);
    }
  }
  /** Pin the repository checks for each round. */
  async function readSettings(pinnedProfile, first = false) {
    const defer = first && autoChecks && adaptive?.intent !== 'diagnose' && canBootstrap(root);
    const read = {
      profile: pinnedProfile ?? savedProfile(),
      config: defer ? null : autoChecks ? discoverChecks(root) : loadProjectConfig(root),
    };
    await checkProviders(read.profile);
    if (read.config) await services.preflight(root, { active: read.profile.limits.active, config: read.config });
    return read;
  }
  // The settings of the round under way; once it has started they are the copy the run keeps.
  let profile;
  let config;
  let slots;
  const useSettings = settings => {
    ({ profile, config } = settings);
    checkAdaptiveProfile(profile);
    slots = paired && profile.staffing === 'self' ? profile.members : slotsOf(profile);
    if (paired) {
      demand(profile.limits.active >= 2 && (profile.staffing === 'self' || slots.length >= 2),
        `Automatic development profile ${profileName} needs at least two active members. Increase the active limit and member count in Crew settings.`);
    }
  };
  if (adaptive === null) useSettings(await readSettings(undefined, true));

  const db = openDatabase(path.join(home, 'crew.db'));
  // Members that met a usage limit, and when they may be asked again.
  const resting = new Map();
  const board = createBoard({
    db, home, now, paired, adaptive, usageRestMs, onStops: stops => stops.forEach(dispatchStop), currentLink: () => workflowLink,
    resting: () => new Set([...resting].filter(([, rest]) => adaptive === null && rest.until > Date.now()).map(([id]) => id)),
  });
  const unitsOf = brief => readUnits({ brief, worktree: root, adaptive: adaptive !== null });
  // Why a member failed, for the question when none is left.
  let lastFailure = '';
  // Turns of members without a piece that changed nothing, since anything last changed.
  let stalled = 0;
  let lastPut = null;
  let changed = false;
  let wake = null;
  const notify = () => {
    changed = true;
    wake?.();
  };
  const inbox = [];
  const tokens = new Map();
  let runId = null;
  let merge = null;
  let checks = null;
  const activeTurns = new Map();
  const dispatchedStops = new Map();
  const memberChecks = new Map();
  const checkSignal = new AsyncLocalStorage();
  let reporting = null;
  let server = null;
  let processes = null;
  let currentSignal;
  // The run was left by another program, which may have been killed.
  let needsRecovery = false;
  // Members whose services this program brought up and has not taken down.
  const up = new Set();
  // Retired members whose worktree Git would not remove.
  const stays = new Set();
  let lastBrief = null;
  let workflowLink = null;
  let agentPluginsOff = [];
  // A brief that could not be taken in yet; an answer tries it again.
  let refused = null;
  let later = [];
  // Rounds whose scope has been said.
  const scopeSaid = new Set();

  const state = () => board.read(runId);
  const useStored = () => {
    const { run } = state();
    useSettings({ profile: run.profile, config: run.project_config });
  };
  const socketPath = () => socketPathFor(home, runId);
  const crewPath = () => path.join(home, 'runs', runId, 'bin', 'crew');
  const briefFile = round => path.join(home, 'runs', runId, 'briefs', `${round}.md`);

  const pendingStops = () => adaptive === null ? [] : board.pendingStops(runId);

  function dispatchStop(stop) {
    const active = activeTurns.get(stop.memberId);
    if (active?.number !== stop.turn || dispatchedStops.has(stop.id)) return;
    active.controller.abort();
    const timer = stop.unconfirmed ? null : setTimeout(() => {
      if (activeTurns.get(stop.memberId) !== active) return;
      const reason = `${stop.memberId} turn ${stop.turn} has not stopped`;
      board.stopUnconfirmed(runId, stop.id, reason);
      print(reason);
      notify();
    }, stopMs);
    dispatchedStops.set(stop.id, timer);
  }

  async function confirmStop(stop, via) {
    const member = state().members.find(one => one.id === stop.memberId);
    demand(member !== undefined, `stop ${stop.id}: the member is missing`);
    await Promise.allSettled(memberChecks.get(member.id) ?? []);
    await merge.reset(member);
    tokens.set(member.id, board.renewToken(runId, member.id));
    board.stopConfirmed(runId, stop.id, { via, tailTokens: null });
    clearTimeout(dispatchedStops.get(stop.id));
    dispatchedStops.delete(stop.id);
  }

  /** Puts the unfinished work of a claim that waits for the owner under a ref, so that its member can build something else. */
  async function putAway({ id, memberId }) {
    const member = state().members.find(one => one.id === memberId);
    const gone = ['retired', 'failed'].includes(member.status);
    if (!gone) await Promise.allSettled(memberChecks.get(memberId) ?? []);
    // Whoever left the crew has its work kept with its worktree.
    board.suspensionSettled(runId, id, gone ? null : await merge.reset(member));
  }

  function test(who, check) {
    // The shared check service asks for its signal after async identity reads.
    const active = activeTurns.get(who.memberId);
    const job = checkSignal.run(active?.signal ?? currentSignal, () => checks.test(who, check));
    const jobs = memberChecks.get(who.memberId) ?? new Set();
    jobs.add(job);
    memberChecks.set(who.memberId, jobs);
    return Promise.resolve(job).finally(() => {
      jobs.delete(job);
      if (!jobs.size) memberChecks.delete(who.memberId);
    });
  }

  function count() {
    if (!runId) return;
    const { pieces, members } = state();
    const counted = pieces.filter(piece => piece.kind !== 'split' && piece.status !== 'dropped');
    onCounts({
      members: members.filter(member => member.id !== REPORTER && !['retired', 'failed'].includes(member.status)).length,
      piecesDone: counted.filter(piece => piece.status === 'merged').length,
      piecesTotal: counted.length,
    });
  }

  /** The socket the members and the reporter speak to, and the member command they speak with. */
  async function serve() {
    if (server) return;
    mkdirSync(path.dirname(crewPath()), { recursive: true, mode: 0o700 });
    if (import.meta.portable) {
      writeFileSync(crewPath(), import.meta.crewClient, { mode: 0o700 });
      writeFileSync(crewPath() + '.proof.mjs', import.meta.crewProof, { mode: 0o600 });
    } else {
      copyFileSync(fileURLToPath(new URL('../bin/crew.cjs', import.meta.url)), crewPath());
    }
    chmodSync(crewPath(), 0o700);
    if (adaptive !== null) {
      const { createChecks } = await import('./checks.js');
      checks = createChecks({
        db, runId, now, currentLink: () => workflowLink, board, home, processes,
        environment: async member => ({ ...env, ...await services.env(member.worktree, { identity: identityOf(runId, member.id), config }) }),
        signal: () => checkSignal.getStore() ?? currentSignal,
      });
    }
    merge = createMerge({ board, runId, home, services, checks, inWorkflow: () => workflowLink !== null, onEvent: print, processes, signal: () => currentSignal });
    reporting = createReporting({ board, runId });
    let ownerToken = null;
    const commands = { ...board, ...(checks && { test }), finish: merge.finish, update: merge.update, check: merge.check, report: reporting.report, pieceAdd: reporting.pieceAdd };
    server = createCrewServer({
      board: commands,
      runId, socketPath: socketPath(), onRequest: notify,
      owner: {
        token: () => ownerToken,
        board: () => ownerBoard(db, runId),
        recoveryAnswer: ({ workflowRunId, crewRunId, ...given }) => {
          demand(crewRunId === runId, 'recovery.answer: the answer is meant for another crew run');
          const result = board.recoveryAnswer(runId, { ...given, workflowRunId, via: 'host' });
          notify();
          return result;
        },
      },
    });
    await server.listen();
    ownerToken = writeOwnerFile({ socketPath: socketPath(), worktree: root });
  }

  async function stopServing() {
    if (!server) return;
    removeOwnerFile(socketPath());
    const closing = server;
    server = null;
    await closing.close();
  }

  /** A member's services, started and initialised again if they were taken down. */
  async function bringUp(member) {
    if (up.has(member.id)) return;
    await services.up(member.worktree, { identity: identityOf(runId, member.id), config, signal: currentSignal, processes });
    up.add(member.id);
  }

  async function takeDown() {
    for (const member of state().members.filter(one => one.id !== REPORTER)) {
      const identity = identityOf(runId, member.id);
      if (services.has(identity)) await services.down(member.worktree, { identity });
      up.delete(member.id);
    }
  }

  /** A run this worktree already has: this program goes on with it, with tokens of its own. */
  async function adopt() {
    for (const run of readRows(db, 'crew_runs', { run_worktree: root })) {
      if (run.status === 'finished') continue;
      if (await runningIn(home)(run.id)) throw new Error(`a crew is already running in ${root}: use that terminal, or close it first`);
      // What a killed program left running is ended before anything else (§10.5).
      await processLogOf(home, run.id).endLeftovers();
      // It never got to work: it is cleared away, and the next brief starts afresh.
      if (run.status === 'preparing') {
        await clean(run.id);
        continue;
      }
      runId = run.id;
      processes = processLogOf(home, runId);
      useStored();
      needsRecovery = true;
      board.endUnfinishedTurns(runId);
      await takeDown();
      const reserved = adaptive === null ? [] : board.resumeStarts(runId);
      for (const member of state().members) {
        tokens.set(member.id, board.renewToken(runId, member.id));
        // Its worktree was being made when the program was killed.
        if (member.status === 'preparing') {
          if (existsSync(member.worktree)) await dismiss(member);
          if (reserved.includes(member.id)) {
            // Its start was admitted and its piece is kept for it: `work` prepares it again, as the same member.
            if (existsSync(member.worktree)) giveUpStart(member.id, 'its unfinished worktree could not be removed');
            continue;
          }
          board.endMember(runId, member.id, 'failed');
        }
      }
    }
  }

  /** An admitted peer that cannot be started: its piece is open again, and it is not tried a second time. */
  function giveUpStart(memberId, why) {
    lastFailure = `${memberId} could not be prepared: ${why}`;
    board.startFailed(runId, memberId, why.slice(0, 500));
    print(lastFailure);
  }

  /** A member on the board, with the token it speaks with; its worktree is made by `prepareMember`. */
  function addBuilder(id, config) {
    const memberId = `m${board.read(id).members.filter(member => member.id !== REPORTER).length + 1}`;
    const added = board.addMember(id, { config, worktree: memberFolder(home, id, memberId) });
    demand(added.id === memberId, 'members are numbered in the order they are added');
    tokens.set(memberId, added.token);
    return memberId;
  }

  async function prepareMember(id, memberId, commit) {
    const { config: member } = board.read(id).members.find(one => one.id === memberId);
    const { note } = adapterOf(member.provider);
    print(`Preparing ${memberId} (${member.provider}, ${member.model})${note ? `: ${note} sub-agents` : ''}`);
    await createMemberWorktree({
      runWorktree: root, commit, home, runId: id, memberId, config, services, active: profile.limits.active, signal: currentSignal, processes,
    });
    up.add(memberId);
  }

  /** The agents of the profile take turns to start: who does now, where somebody else could have. */
  function sayWhoStarts(id) {
    if (new Set(profile.members.map(agentKey)).size === 1) return;
    const { agent, reason, rotation } = board.starterOf(id);
    print(reason === 'turn' ? `${agent.name} starts this run: its turn in rotation ${rotation}.` : `${agent.name} goes on with this run, which it started.`);
  }

  async function prepare(brief) {
    if (autoChecks && workflowLink) checkPreviousSetup(root, home, workflowLink);
    useSettings(await readSettings(undefined, true));
    const gitDir = (await gitOutput(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    if (config === null) {
      demand(workflowLink, 'First setup requires a linked workflow brief with automatic checks.');
      const initial = unitsOf(brief);
      demand(adaptive === null || initial.intent === 'deliver', 'First setup needs a deliver brief.');
      await bootstrap({ root, home, profile, brief, link: workflowLink, env, signal: currentSignal, agentPluginsOff, print });
      useSettings(await readSettings(profile));
    }
    const plan = unitsOf(brief);
    const start = await commitSnapshot(root, 'crew: the run worktree at the start');
    const id = board.createRun({
      runWorktree: root, gitDir, profile, projectConfig: config, tree: start.tree, commit: start.commit, turns: { profileName, random },
    });
    // From here on the run's own copy counts: it lists whoever starts first.
    useSettings({ profile: board.read(id).run.profile, config });
    sayWhoStarts(id);
    try {
      await gitOutput(root, ['update-ref', refName(id, 'integration'), start.commit, '']);
      board.startRound(id, { brief, found: plan, link: workflowLink });
      processes = processLogOf(home, id);
      await prepareMember(id, addBuilder(id, slots[0]), start.commit);
      runId = id;
      later = plan.later;
      await serve();
    } catch (error) {
      // A run that never got to work is cleared away, so that nothing of it is left.
      runId = null;
      await clean(id).catch(failure => {
        print(`What was prepared could not be cleared away: ${failure.message}. Run \`codedeck-crew clean\`.`);
        board.setRun(id, { status: 'finished' });
      });
      throw error;
    }
  }

  const ready = member => isReady(member.worktree);
  /** The builders a round can go on with: those with a worktree first, then those whose worktree is made again. */
  const keptMembers = () => {
    // One whose unfinished worktree could not be removed cannot be made again.
    const kept = state().members.filter(one => one.id !== REPORTER && one.status !== 'retired' && (ready(one) || !existsSync(one.worktree)));
    return [...kept.filter(ready), ...kept.filter(one => !ready(one))];
  };
  /** Failed members try again; one without a worktree is prepared from the start, `setup` included. */
  function bringBack(members) {
    board.revive(runId, members.map(one => one.id));
    for (const { id } of members.filter(one => !ready(one))) {
      if (state().members.find(one => one.id === id).status === 'idle') board.setStatus(runId, id, 'preparing');
    }
  }
  /** How many of them a round has room for: the first ones, whatever their numbers are. An adaptive round begins with one. */
  const roomFor = given => {
    if (adaptive !== null) return 1;
    return given.staffing === 'self' ? given.limits.active : Math.min(given.limits.active, slotsOf(given).length);
  };

  async function takeBrief(brief) {
    lastBrief = brief;
    lastPut = null;
    if (!runId) return prepare(brief);
    refused = brief;
    await serve();
    const { run } = state();
    if (run.status === 'reported') {
      // Invalid settings refuse the round, and the last one stays reported.
      const another = board.forAnotherRun(runId, workflowLink);
      const next = await readSettings(adaptive === null || another ? undefined : refreshedProfile(run));
      // What a review step or the owner changed since is in the new round's start (§10.2).
      await merge.takeInOutsideChanges();
      const plan = unitsOf(brief);
      const kept = keptMembers();
      // Those an adaptive round does not begin with are left as they are: what they hold is kept when they go.
      const going = adaptive === null ? [] : kept.slice(1);
      // Before the round is recorded: one that cannot be put at its start refuses the round, and an answer tries it whole.
      for (const member of kept.filter(one => ready(one) && !going.includes(one))) await merge.reset(member);
      board.newRound(runId, { brief, found: plan, profile: next.profile, projectConfig: next.config, turns: { profileName, random } });
      refused = null;
      useStored();
      later = plan.later;
      // Those a lowered limit or count leaves no room for sit the round out.
      const room = roomFor(profile);
      if (adaptive !== null) for (const member of going) board.endMember(runId, member.id, 'retired');
      else for (const member of kept.slice(room).filter(one => one.status !== 'failed')) board.endMember(runId, member.id, 'failed');
      bringBack(kept.slice(0, room));
      resting.clear();
      stalled = 0;
      print(`Round ${state().run.round} starts.`);
      if (another) sayWhoStarts(runId);
    } else {
      const plan = unitsOf(brief);
      const next = adaptive === null ? undefined : refreshedProfile(run);
      if (next) await checkProviders(next);
      board.rebrief(runId, { brief, found: plan, profile: next });
      if (next) {
        useStored();
        for (const member of state().members) {
          const rest = resting.get(member.id);
          if (rest && rest.provider !== member.config.provider) resting.delete(member.id);
        }
      }
      refused = null;
      later = plan.later;
    }
    return undefined;
  }

  async function takeAnswer(answer) {
    if (!runId) {
      demand(lastBrief !== null, 'there is no round to answer: send the prompt again');
      return takeBrief(lastBrief);
    }
    await serve();
    // The answer to a refused round: it is tried again.
    if (refused !== null) return takeBrief(refused);
    const { run, questions, ownerDecisions } = state();
    const shown = ownerDecisions ? (lastPut ?? []) : putOf(questions);
    const put = ownerDecisions ? shown.filter(previous => questions.some(question =>
      question.id === previous.id && question.generation === previous.generation)) : shown;
    const unanswered = shown.filter(previous => needsMoreThanText(previous) && questions.some(question => question.id === previous.id));
    if (unanswered.length > 0 && unanswered.length < shown.length) {
      // One of them was decided: what waited for it alone goes on, and the others are put again when nothing is left.
      lastPut = null;
      stalled = 0;
      board.setRun(runId, { status: 'working' });
      return undefined;
    }
    if (unanswered.length > 0) {
      const mixed = unanswered.find(question => question.mixed);
      if (mixed) print(`${mixed.id} also asks for access or for leave to delete something, so no text answers it. Stop and resume the run: the permission has to be a question of its own.`);
      return questionsForTheOwner();
    }
    lastPut = null;
    stalled = 0;
    if (put.some(question => asksFor(question, ALL_FAILED) || (paired && asksFor(question, PAIR_UNAVAILABLE)))) {
      // Those a lowered limit or count leaves no room for go on sitting the round out.
      bringBack(keptMembers().slice(0, roomFor(profile)));
    }
    if (put.length === 1 && asksFor(put[0], RECOVERY)) return takeRecoveryAnswer(put[0], answer);
    if (put.length === 0) {
      // The answer to a failure: the round goes on.
      if (run.status !== 'reported') {
        const reporting = shown.some(question => question.asked_by === REPORTER) && finished(state());
        board.setRun(runId, { status: reporting ? 'reporting' : 'working' });
      }
      return undefined;
    }
    let given = answer;
    let note = `The owner answered "${put.map(question => question.question).join('" and "').slice(0, 500)}": ${answer}`;
    if (note.length > MOST_ANSWER) {
      const file = path.join(home, 'runs', runId, `answer-${put[0].id}.md`);
      writeFileSync(file, answer, { mode: 0o600 });
      const reference = ` (cut; the whole answer is in ${file})`;
      note = `${note.slice(0, 1800)}${reference}`;
      if (ownerDecisions && answer.length > MOST_ANSWER) given = `${answer.slice(0, MOST_ANSWER - reference.length)}${reference}`;
    }
    board.answer(runId, { ids: put.map(question => question.id), text: given, note });
    board.setRun(runId, { status: put.some(question => question.asked_by === REPORTER) && finished(state()) ? 'reporting' : 'working' });
    return undefined;
  }

  /** The owner's answer at the terminal to a blocked repair. One that only accepts leaves it to be asked again. */
  function takeRecoveryAnswer(question, answer) {
    const { run } = state();
    let given = answer.trim();
    // The host applies an answer over the socket and then sends the same words to the terminal.
    const spent = board.answeredQuestions(runId).some(one => asksFor(one, RECOVERY)
      && (one.answer === given || (given.length > 2000 && one.answer.startsWith(given.slice(0, 1800)))));
    if (!spent && !isBareAcceptance(given, question.recommended)) {
      if (given.length > 2000) {
        const file = path.join(home, 'runs', runId, `answer-${question.id}.md`);
        writeFileSync(file, answer, { mode: 0o600 });
        given = `${given.slice(0, 1800)} (cut; the whole answer is in ${file})`;
      }
      const { state: outcome, reason } = board.recoveryAnswer(runId, {
        questionId: question.id, generation: question.generation, operationId: null, answer: given, via: 'terminal',
      });
      if (outcome !== 'applied' && outcome !== 'replayed') print(`The answer to ${question.id} was not applied: ${reason}`);
    }
    if (run.status !== 'reported') board.setRun(runId, { status: 'working' });
    return undefined;
  }

  async function takeCorrection(correction) {
    demand(runId !== null, 'there is no round to correct: send the prompt again');
    await serve();
    const { run } = state();
    board.message(runId, { from: 'owner', to: REPORTER, body: correction });
    if (run.status === 'reported') board.setRun(runId, { status: 'reporting' });
    else if (run.status === 'failed') board.setRun(runId, { status: 'working' });
  }

  async function takeInputs() {
    while (inbox.length > 0) {
      const input = inbox.shift();
      if (input.type === 'brief') {
        workflowLink = Object.hasOwn(input, 'link') ? input.link : null;
        // A new brief replaces the policy. Answers, corrections and retries keep it.
        agentPluginsOff = input.agentPluginsOff;
        await takeBrief(repairBrief(root, input.brief, workflowLink));
      } else if (input.type === 'answer') {
        const result = await takeAnswer(input.text);
        if (result !== undefined) return result;
      }
      else await takeCorrection(input.text);
    }
  }

  const memberEnv = (memberId, variables) => ({
    ...env, ...variables, CREW_SOCKET: socketPath(), CREW_TOKEN: tokens.get(memberId), PATH: `${path.dirname(crewPath())}${path.delimiter}${env.PATH}`,
  });

  /** One turn of a member or of the reporter, recorded. */
  async function turn({ member, prompt, messages, cwd, variables, signal }) {
    const number = board.startTurn(runId, member.id, workflowLink, messages.map(message => message.id));
    board.observeReady(runId, { asked: [] });
    const controller = new AbortController();
    const turnSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    activeTurns.set(member.id, { number, controller, signal: turnSignal });
    print(`${member.id}: turn ${number}`);
    const conversationId = member.conversation_id;
    const adapter = adapterOf(member.config.provider);
    let result = { conversationId, outcome: 'failed', exitCode: null, tokens: null, costUsd: null };
    try {
      result = await runTurn({
        adapter, model: member.config.model, effort: member.config.effort, conversationId, prompt, cwd, agentPluginsOff,
        visible: autoChecks && member.id !== REPORTER && env.TMUX_PANE !== undefined,
        role: 'builder',
        env: memberEnv(member.id, variables),
        logFile: path.join(home, 'runs', runId, 'members', member.id, `${state().run.round}-turn-${number}.log`),
        timeoutMs: profile.limits.turnMinutes * 60_000, signal: turnSignal, processes,
        notice: said => print(`${member.id}: ${said}`),
      });
    } finally {
      activeTurns.delete(member.id);
      try {
        board.endTurn(runId, member.id, number, { ...result, totals: adapter.totals });
      } catch (endError) {
        needsRecovery = true;
        throw endError;
      }
    }
    return result;
  }

  async function memberTurn(memberId, signal) {
    let current = state();
    const member = current.members.find(one => one.id === memberId);
    const split = adaptive !== null && current.pieces.find(piece => piece.kind === 'split' && piece.status === 'open' && !waitsForOwner(piece));
    if (split) {
      board.claim({ runId, memberId }, { id: split.id });
      current = state();
    }
    const held = current.pieces.find(piece => piece.claimed_by === member.id) ?? null;
    const pending = held ? pendingMerges(held, current.pieces) : [];
    const claimable = claimableOf(current.pieces, current.run.project_config.sharedPaths).map(piece => piece.id);
    const uncovered = uncoveredOf(current);

    await bringUp(member);
    // Ports can change between turns, so the environment is read again for each (§9.5).
    const variables = await services.env(member.worktree, { identity: identityOf(runId, member.id), config });
    // A teammate can retire this member while it is prepared. It is then given no messages and no turn.
    const offDuty = () => state().members.find(one => one.id === member.id).status === 'retired'
      || pendingStops().some(stop => stop.memberId === member.id);
    if (offDuty()) return;
    const messages = board.messagesFor(runId, member.id);
    const { run, units } = current;
    // What the owner said about this rule, for the one attempt that answer allows.
    const asked = held?.recovery?.hold?.questionId;
    const direction = asked && board.answeredQuestions(runId).find(one => one.id === asked)?.answer;
    const assigned = direction ? { ...held, direction } : held;
    const selfStaffed = profile.staffing === 'self' ? { members: profile.members, active: profile.limits.active, total: profile.limits.total } : null;
    let prompt;
    if (member.conversation_id === null) {
      prompt = firstPrompt({
        pending, paired, adaptive, ownerDecisions: current.ownerDecisions, workflow: workflowLink !== null, memberId: member.id, worktree: member.worktree, runWorktree: root, crewPath: crewPath(), briefFile: briefFile(run.round),
        envNames: Object.keys(variables), phase: { source: run.phase_source, heading: run.phase_heading, later },
        units, claimable, brief: board.brief({ runId, memberId: member.id }).brief, messages, held: assigned, selfStaffed,
      });
    } else {
      prompt = nextPrompt({ adaptive, ownerDecisions: current.ownerDecisions, selfStaffed: adaptive === null ? null : selfStaffed, workflow: workflowLink !== null, pending, held: assigned, claimable, messages, uncovered, needsUpdate: await behind(member.worktree, run.integration_commit), pieces: boardLines(current.pieces) });
    }
    if (paired) {
      const work = current.pieces.filter(piece => piece.kind === 'work' && piece.status !== 'dropped');
      if (held?.kind === 'work' && !work.some(piece => piece.id !== held.id && ['merged', 'merging', 'claimed'].includes(piece.status)) && !claimable.length) {
        const waiting = work.find(piece => piece.status === 'open');
        const handoff = waiting
          ? `The other developer cannot start ${waiting.id} (${waiting.paths.join(', ')}) until you remove the overlap or dependency. Amend the existing split immediately. Do not add a duplicate.`
          : 'Then use `crew piece add --title "<title>" --goal "<goal>" --covers <unit> --paths <files>` for a real, independent implementation on untouched files, without dependencies.';
        prompt = `First split the remaining development. Keep every existing edit in your worktree. Use \`crew piece amend ${held.id} --paths <your files>\` to narrow your claim to specific files before any more coding. ${handoff}
The same unit may be covered twice. Crew starts the other developer automatically. Confirm the second claim with \`crew status\`, then build your part concurrently. If there is no safe division, use crew ask-owner and end the turn.\n\n${prompt}`;
      }
      prompt += '\n\nDevelop requires at least two independent development pieces with disjoint files. All developers write code. Leave reviews to Verify. Check `crew status` for your assignment, use `crew piece show <id>` for its goal and paths, and coordinate interfaces via `crew say`. End your turn after submitting the plan or finishing your assignment.';
    }

    const marks = async () => {
      const now_ = state();
      return JSON.stringify([now_.run.integration_commit, now_.questions.length, now_.pieces.map(piece => [piece.id, piece.status, piece.claimed_by, piece.paths]),
        now_.members.map(one => [one.id, one.status === 'retired']),
        (await gitOutput(member.worktree, ['rev-parse', 'HEAD'])).trim()]);
    };
    const before = await marks();
    // Again, after the last await before startTurn. By now its piece can also have come to wait for the owner.
    if (offDuty() || board.cooldowns(runId).has(member.config.provider)
        || state().pieces.some(piece => piece.claimed_by === member.id && waitsForOwner(piece))) return;
    let result;
    try {
      result = await turn({ member, prompt, messages, cwd: member.worktree, variables, signal });
    } finally {
      const head = (await gitOutput(member.worktree, ['rev-parse', 'HEAD'])).trim();
      await gitOutput(member.worktree, ['update-ref', refName(runId, `members/${member.id}`), head]);
    }
    // Said once, after the turn that split the work (§9.3).
    const chosen = current.run.scope === null && !scopeSaid.has(run.round) ? board.scopeOf(runId) : null;
    if (chosen) {
      scopeSaid.add(run.round);
      print(`Scope of the round: ${chosen.scope} (${chosen.reason})`);
    }
    if (result.outcome === 'stopped') return;
    // It may have retired itself, or another may have done so: then nothing more is decided for it.
    const retired = state().members.find(one => one.id === member.id).status === 'retired';
    if (result.outcome === 'usage_limit' && !retired) {
      // It waits; the others go on (§11.4).
      const until = board.cooldowns(runId).get(member.config.provider)
        ?? (result.retryAt ? Date.parse(result.retryAt) : now().getTime() + usageRestMs);
      resting.set(member.id, { until, provider: member.config.provider });
      board.setStatus(runId, member.id, 'waiting');
      print(`${member.id} reached the usage limit of ${member.config.provider}; it waits until ${new Date(until).toISOString()}`);
      return;
    }
    const after = state();
    if (!retired && after.members.find(one => one.id === member.id).failed_turns >= MOST_FAILED_TURNS) {
      lastFailure = `${member.id}: ${MOST_FAILED_TURNS} turns in a row failed (${result.outcome}); their logs are in ${path.join(home, 'runs', runId, 'members', member.id)}`;
      board.endMember(runId, member.id, 'failed');
      print(lastFailure);
    }
    const holds = after.pieces.some(piece => piece.claimed_by === member.id);
    if (await marks() !== before) stalled = 0;
    else if (result.outcome === 'ok' && !held && !holds) stalled += 1;
  }

  async function finalCheck(member) {
    if (workflowLink === null) {
      print('Every piece is merged; the final check runs.');
      await bringUp(member);
    } else print('Every piece is merged. Full verification belongs to the workflow verifier.');
    const checked = await merge.finalCheck({ runId, memberId: member.id });
    // An interrupted check has not failed.
    if (currentSignal?.aborted) return;
    if (checked.deferred || checked.passed) {
      // Start a fresh reporter for this handoff (§12).
      if (!state().members.some(one => one.id === REPORTER)) {
        const config_ = reporterConfigOf(profile);
        tokens.set(REPORTER, board.addReporter(runId, { config: config_, worktree: root }).token);
      }
      board.setConversation(runId, REPORTER, null);
      board.setRun(runId, { status: 'reporting' });
      return;
    }
    const failure = `\`${checked.command}\` ended with ${checked.ended}:\n${checked.output}`;
    const repairs = state().pieces.filter(piece => piece.kind === 'repair').length;
    const granted = board.answeredQuestions(runId).filter(question => asksFor(question, FINAL_CHECK)).length;
    if (repairs >= MOST_REPAIRS * (granted + 1)) {
      board.ask(runId, {
        question: `${FINAL_CHECK} after ${MOST_REPAIRS} repairs: ${failure}`,
        recommended: 'Look at the check in the run worktree and fix its cause.',
      });
      return;
    }
    board.addRepair(runId, `The final check failed. Find the cause and fix it.\n${failure}`.slice(0, 4000), checked);
    print('The final check failed; a repair piece was added.');
  }

  /** The reporter's turns. Returns what it reported, or null when it added a piece. */
  async function report(signal) {
    const { run } = state();
    const workflow = workflowLink !== null;
    const checks = workflow ? [] : [
      ...run.project_config.checks.piece.map(command => `\`${command}\` passed on every piece that was merged`),
      ...run.project_config.checks.final.map(command => `\`${command}\` passed on the merged work`),
    ];
    await reporting.begin();
    try {
      for (let attempt = 1; attempt <= REPORTER_TURNS;) {
        if (adaptive !== null) {
          const until = board.readyReporter(runId);
          if (until !== null) {
            if (inbox.length) return null;
            changed = false;
            await change(signal, until);
            if (signal?.aborted) return null;
            continue;
          }
        }
        const member = state().members.find(one => one.id === REPORTER);
        const messages = board.messagesFor(runId, REPORTER);
        const internalRepairs = state().pieces.filter(internalRepair).length;
        const diagnoses = adaptive === null ? [] : diagnosesOf(state().pieces);
        const currentBrief = board.brief({ runId, memberId: REPORTER }).brief;
        let workflowProof = null;
        if (workflow && member.conversation_id === null) {
          try {
            workflowProof = checkWorkflowGreenProofs(currentBrief, root);
          } catch (proofError) {
            workflowProof = { ok: false, error: proofError.message };
          }
        }
        let diffStat = null;
        if (member.conversation_id === null) {
          try {
            const from = board.firstMerge(runId);
            // Between commits, because what was merged is not committed in the run worktree and its new files are not tracked there.
            if (from) diffStat = (await gitOutput(root, ['diff', '--stat=160', '--stat-count=80', `${from}^1`, run.integration_commit])).trim() || null;
          } catch (diffError) {
            print(`Could not read diff stat for reporter: ${diffError.message}`);
          }
        }
        const prompt = member.conversation_id === null
          ? reporterPrompt({
            workflow, adaptive, ownerDecisions: state().ownerDecisions, runId, internalRepairs, diagnoses, briefFile: briefFile(run.round), brief: currentBrief, crewPath: crewPath(), runWorktree: root,
            planFile: run.phase_source, scope: board.scopeOf(runId), units: state().units, summaries: board.summaries(runId), checks, notes: board.notes(runId), messages, workflowProof, diffStat,
          })
          : reporterAgainPrompt({ workflow, adaptive, ownerDecisions: state().ownerDecisions, runId, internalRepairs, diagnoses, messages, missing: attempt > 1 });
        const ran = await turn({ member, prompt, messages, cwd: root, variables: {}, signal });
        if (signal?.aborted) return null;
        if (ran.outcome === 'usage_limit') {
          if (adaptive === null) throw new Error(`the reporter reached the usage limit of ${member.config.provider}`);
          print(`The reporter reached the usage limit of ${member.config.provider}.`);
          continue;
        }
        attempt += 1;
        if (reporting.result) return reporting.result;
        if (reporting.added) return null;
        // A question of the service's own, after a refusal, needs no report to be put.
        if (state().questions.length > 0) return { status: 'needs_input' };
      }
      throw new Error(`the reporter ended without a report twice; its logs are in ${path.join(home, 'runs', runId, 'members', REPORTER)}`);
    } finally {
      reporting.end();
    }
  }

  function questionsForTheOwner() {
    board.setRun(runId, { status: 'asking' });
    const { questions, ownerDecisions } = state();
    const put = putOf(questions, ownerDecisions);
    if (ownerDecisions) lastPut = put;
    board.observeReady(runId, { asked: put.map(question => question.id) });
    return { status: 'needs_input', questions: put.map(question => shownQuestion(question, ownerDecisions)) };
  }

  async function reported({ status, summary }) {
    await merge.applyIntegration();
    board.setRun(runId, { status: 'reported' });
    // The round is reported whether or not Docker lets go: what it holds is said, and `clean` tries again.
    await takeDown().catch(error => print(`The services could not be taken down: ${error.message}`));
    // A pause or correction can arrive while integration or service shutdown is pending.
    if (currentSignal?.aborted || inbox.length > 0) return { status };
    // The host accepts single brackets and ignores whitespace, even across lines.
    const lines = summary.split('\n').map(line => cleanLine(line.replaceAll('\t', '  ')));
    const shown = lines.join('\n').replace(/\[(?=\s*C\s*D\s*W\s*:)/g, '［');
    print(`Reporter summary\n${shown}`);
    print(status === 'complete' ? `Complete. The work is in ${root}, uncommitted.` : `Work remains. The work so far is in ${root}, uncommitted.`);
    return { status };
  }

  const budgetNow = () => roundBudget({
    db, runId, round: state().run.round, limits: profile.limits, answered: board.answeredQuestions(runId), now: now(),
  });

  /** The question for a limit the round has reached and the owner has not granted again, or null (§10.5). */
  function limitReached() {
    const { minutes, tokens: most } = budgetNow();
    for (const [unit, { limit, used }] of [['minutes of work', minutes], ['tokens', most]]) {
      if (limit !== null && used >= limit) return `${LIMIT_REACHED} ${limit} ${unit} has been reached. Grant the same again? Answer yes to go on.`;
    }
    return null;
  }

  /** Until something changes, `until` is reached or the crew is interrupted. */
  async function change(signal, until) {
    if (changed || signal?.aborted) return;
    let timer = null;
    let done;
    await new Promise(resolve => {
      done = resolve;
      wake = resolve;
      signal?.addEventListener('abort', done, { once: true });
      if (until !== undefined) timer = setTimeout(resolve, Math.min(Math.max(until - Date.now(), 0) + 1, 2 ** 31 - 1));
    });
    signal?.removeEventListener('abort', done);
    clearTimeout(timer);
    wake = null;
  }

  // Members whose worktrees are currently being prepared.
  const preparing = new Set();
  const MAX_CONCURRENT_PREPARES = 2;

  async function join(memberId) {
    preparing.add(memberId);
    // One recruited by another has a token nobody was given.
    if (!tokens.has(memberId)) tokens.set(memberId, board.renewToken(runId, memberId));
    try {
      await prepareMember(runId, memberId, state().run.integration_commit);
    } catch (error) {
      // A worktree that was not made ready is not kept: nobody is to work where `setup` did not finish.
      const member = state().members.find(one => one.id === memberId);
      if (existsSync(member.worktree)) await dismiss(member);
      // One retired meanwhile stays retired, whatever became of its worktree (§13).
      if (currentSignal?.aborted || state().members.find(one => one.id === memberId).status === 'retired') return;
      if (adaptive !== null && board.resumeStarts(runId).includes(memberId)) {
        giveUpStart(memberId, error.message);
        return;
      }
      lastFailure = `${memberId} could not be prepared: ${error.message}`;
      board.endMember(runId, memberId, 'failed');
      print(lastFailure);
      return;
    } finally {
      preparing.delete(memberId);
    }
    // It may have been retired while it was being prepared.
    if (state().members.find(one => one.id === memberId).status === 'preparing') board.setStatus(runId, memberId, 'idle');
  }

  /** A retired member's services, worktree and member ref go; what was not merged is kept (§13). */
  async function dismiss(member) {
    const identity = identityOf(runId, member.id);
    if (services.has(identity)) await services.down(member.worktree, { identity });
    up.delete(member.id);
    const { run } = state();
    try {
      const kept = await removeMemberWorktree({
        gitDir: run.git_dir, runId, member, name: board.keptAs(runId, member.id), integration: run.integration_commit,
      });
      if (kept) print(`Work of ${member.id} that was not merged is kept at ${kept}`);
      await gitOutput(run.git_dir, ['update-ref', '-d', refName(runId, `members/${member.id}`)]);
      return kept;
    } catch (error) {
      stays.add(member.id);
      print(`${member.worktree} stays: ${error.message}`);
      return member.worktree;
    }
  }

  const briefWaits = () => inbox.some(input => input.type === 'brief');
  /** The printed line tells the host that Resume may send a brief although the crew is at work. */
  async function waitForQuota(signal, until) {
    const resumable = adaptive && workflowLink;
    if (resumable) print('Waiting for quota. Resume can refresh the crew.');
    await change(signal, until);
    if (resumable) print('Quota wait ended.');
  }

  // A colleague may reset before the member whose turn parked the round.
  function quotaHandoff(member) {
    const limited = board.cooldowns(runId);
    let until = limited.get(member.config.provider);
    if (until === undefined) return { revive: true };
    if (board.startedIn(runId) < profile.limits.total) {
      for (const agent of profile.members) {
        if (!limited.has(agent.provider)) return { alternate: agent };
        until = Math.min(until, limited.get(agent.provider));
      }
    }
    return { until };
  }

  /** A builder at its usage limit leaves an adaptive round, so that its piece does not wait with it (§11.4). */
  async function relieve({ leaves, config: agent }) {
    const before = state();
    const member = before.members.find(one => one.id === leaves);
    const held = before.pieces.find(piece => piece.claimed_by === leaves);
    // The newcomer first: a run that is ended in between still has a builder to go on with.
    const next = agent === null ? null : addBuilder(runId, agent);
    if (next) board.setStatus(runId, next, 'preparing');
    board.endMember(runId, leaves, 'retired');
    print(next ? `${next} (${agent.provider}, ${agent.model}) takes over from ${leaves}` : `${leaves} leaves the round, and the others go on with its work`);
    const kept = existsSync(member.worktree) ? await dismiss(member) : null;
    if (!kept) return;
    const told = next ? [next] : state().members.filter(one => one.id !== REPORTER && !['retired', 'failed'].includes(one.status)).map(one => one.id);
    for (const to of told) {
      board.message(runId, { from: 'service', to, body: `${leaves} reached its usage limit and left the round. Its unfinished work${held ? ` on ${held.id}` : ''} is kept at ${kept}: look at it before you build the same again.` });
    }
  }

  /** The members' turns run side by side; this decides, after every change, what is next (§9.5). */
  async function work(signal) {
    const running = new Map();
    const halt = new AbortController();
    const stop = () => halt.abort();
    signal?.addEventListener('abort', stop, { once: true });
    let broken = null;
    const start = (id, job) => running.set(id, job.catch(error => { broken ??= error; }).finally(() => {
      running.delete(id);
      notify();
    }));
    try {
      for (;;) {
        if (signal?.aborted) throw new Error('interrupted: the members were ended and their work is kept');
        if (broken) throw broken;
        changed = false;
        // What a killed program or a failed DB write left is put right before anything new is taken in.
        if (runId && needsRecovery) {
          if (activeTurns.size === 0) board.endUnfinishedTurns(runId);
          await serve();
          await merge.recover();
          for (const stop of pendingStops()) await confirmStop(stop, 'restart');
          await checks?.recover();
          needsRecovery = false;
        }
        const stopping = runId === null ? [] : pendingStops();
        const leaving = runId === null || adaptive === null ? [] : board.suspensions(runId);
        const blocked = new Set([...stopping, ...leaving].map(one => one.memberId));
        for (const one of leaving) if (!running.has(one.memberId)) start(one.memberId, putAway(one));
        for (const stop of stopping) {
          dispatchStop(stop);
          if (!running.has(stop.memberId)) {
            const via = dispatchedStops.has(stop.id) ? 'turn_ended' : 'no_turn';
            start(stop.memberId, confirmStop(stop, via));
          }
        }
        // A new brief is taken first: it may bring another lineup, and would else wait for the reset.
        if (adaptive !== null && runId && !running.size && !briefWaits() && state().members.every(one =>
          one.id === REPORTER || ['failed', 'retired'].includes(one.status))) {
          const parked = board.parkedLimit(runId);
          if (parked) {
            const { revive, alternate, until } = quotaHandoff(parked);
            if (revive) bringBack([parked]);
            else if (alternate) await relieve({ leaves: parked.id, config: alternate });
            else {
              await waitForQuota(signal, until);
              continue;
            }
          }
        }
        // A new workflow brief can arrive just as a quota timer wakes a worker.
        if (adaptive && briefWaits() && running.size) {
          await change(signal);
          continue;
        }
        const waiting = await takeInputs();
        if (waiting !== undefined) return waiting;
        demand(runId !== null, 'there is no round to go on with: send a brief');
        await serve();
        count();
        let current = state();
        if (current.run.status === 'reported') throw new Error('the last round is reported: send a brief to start the next');
        const limited = board.cooldowns(runId);
        if (adaptive !== null) {
          resting.clear();
          for (const { id, config: { provider } } of current.members) {
            if (id !== REPORTER && limited.has(provider)) resting.set(id, { provider, until: limited.get(provider) });
          }
        }
        // A due specialist is reserved before any other staffing; one that was just reserved is prepared first.
        if (adaptive !== null) {
          const due = board.reserveSpecialist(runId);
          if (due?.action === 'reserved') continue;
          if (due?.action === 'capacity' && due.shortfall === 'total' && !state().questions.some(asksForPlace)) {
            const { members } = budgetNow();
            board.ask(runId, { question: placesQuestion(members.limit), recommended: 'yes' });
          }
          board.observeScope(runId);
          board.observeReady(runId);
          current = state();
        }
        const builders = () => state().members.filter(one => one.id !== REPORTER);
        for (const member of builders()) {
          if (member.status === 'retired' && !blocked.has(member.id) && !running.has(member.id) && !stays.has(member.id) && existsSync(member.worktree)) await dismiss(member);
        }
        // Members added here or recruited by another are prepared beside the turns of the rest, capped to avoid disk/CPU storms.
        for (const member of builders()) {
          if (preparing.size >= MAX_CONCURRENT_PREPARES) break;
          if (member.status === 'preparing' && !blocked.has(member.id) && !running.has(member.id)) start(member.id, join(member.id));
        }

        // Any member may wake one that waits. Two turns in a row that changed nothing end such talk.
        const quiet = stalled >= MOST_STALLED;
        const woken = autoChecks && !quiet ? board.woken(runId) : new Set();
        const toWake = current.run.status !== 'reporting'
          && builders().some(one => woken.has(one.id) && !['failed', 'retired'].includes(one.status) && !resting.has(one.id) && !blocked.has(one.id));
        if (finished(current) && !toWake) {
          // The final check takes a member's worktree: it waits for every turn to end.
          if (running.size > 0) {
            await change(signal);
            continue;
          }
          if (current.run.status !== 'reporting') {
            if (current.questions.length > 0) return questionsForTheOwner();
            const usable = builders().filter(one => isReady(one.worktree));
            const member = usable.find(one => one.status !== 'failed') ?? usable[0];
            demand(member !== undefined, 'the run has no member with a worktree for the final check');
            await finalCheck(member);
            continue;
          }
          const result = await report(signal);
          if (signal?.aborted) continue;
          // What arrived meanwhile belongs to this round, which is not over yet.
          if (result && inbox.length > 0) continue;
          if (!result) {
            board.setRun(runId, { status: 'working' });
            continue;
          }
          if (result.status === 'needs_input') return questionsForTheOwner();
          count();
          return reported(result);
        }

        if (current.run.status !== 'working') board.setRun(runId, { status: 'working' });
        if (adaptive === null) for (const [id, rest] of resting) if (rest.until <= Date.now()) resting.delete(id);
        for (const piece of current.pieces) {
          if (piece.status === 'claimed' && !piece.held && !running.has(piece.claimed_by) && piece.turns_used >= profile.limits.turnsPerPiece) {
            board.releaseByService(runId, piece.id, `it was not finished after ${piece.turns_used} ${piece.turns_used === 1 ? 'turn' : 'turns'}`);
            print(`${piece.id} was taken back from ${piece.claimed_by}`);
          }
        }
        current = state();
        const shared = current.run.project_config.sharedPaths;
        // A member that waits with its piece for the owner builds something else, when there is work nobody else is free for.
        const parked = claimToSuspend({
          pieces: current.pieces, members: current.members, sharedPaths: shared, uncovered: uncoveredOf(current).length,
          running: new Set(running.keys()), resting: new Set([...resting.keys(), ...blocked]),
        });
        if (parked) {
          board.suspendHeld(runId, parked);
          print(`${parked} takes other work while its piece waits for the owner`);
          continue;
        }
        // A submission can outlive its turn. Dispatch independent work before
        // draining the queue, but never declare a stall or ask for help mid-merge.
        const integrating = current.pieces.some(piece => piece.status === 'merging');
        const waitForProgress = () => running.size > 0 ? change(signal) : merge.idle();

        if (!integrating && running.size === 0 && claimableOf(current.pieces, shared).length === 0) {
          const stuck = current.pieces.filter(piece => piece.status === 'stuck');
          if (stuck.length > 0 && current.questions.length === 0) {
            for (const piece of stuck) {
              board.ask(runId, {
                question: `${piece.id} (${piece.title}) was released ${piece.releases} times. The last reason: ${board.releaseReason(runId, piece.id)}`,
                recommended: 'Say what was missing, and the piece is tried again.',
              });
            }
            return questionsForTheOwner();
          }
          const freeWork = current.pieces.some(piece => piece.status === 'claimed' && !piece.held) || (current.ownerDecisions === true && uncoveredOf(current).length > 0);
          if (current.questions.length > 0 && !(freeWork && current.questions.every(leavesWorkFree))) return questionsForTheOwner();
        }

        const limit = limitReached();
        if (limit) {
          // Turns in progress finish, then the owner is asked.
          if (running.size > 0 || integrating) {
            await waitForProgress();
            continue;
          }
          if (!current.questions.some(one => asksFor(one, LIMIT_REACHED))) board.ask(runId, { question: limit, recommended: 'yes' });
          return questionsForTheOwner();
        }

        const restingProviders = new Set([...resting.values()].map(rest => rest.provider));
        // Size the crew and reserve work from the same conflict-free selection.
        const capacity = profile.staffing === 'fixed' ? Math.min(slots.length, profile.limits.active) : profile.limits.active;
        const readyWork = paired ? parallelWork(current.pieces, shared, capacity, profile.limits.turnsPerPiece) : undefined;
        const slot = adaptive === null && newMemberWanted({
          paired, ready: readyWork,
          staffing: profile.staffing, started: board.startedIn(runId), members: current.members, pieces: current.pieces, sharedPaths: shared, limits: profile.limits, slots, remaining: true,
          resting: new Set(resting.keys()), restingProviders,
        });
        if (slot) {
          board.setStatus(runId, addBuilder(runId, slot), 'preparing');
          continue;
        }
        if (adaptive?.autoEval) {
          const decisions = evaluateAdaptiveOpportunities({ board, runId, pieces: current.pieces, members: current.members });
          for (const d of decisions) {
            if (d.replayed) continue;
            const timing = d.gainMs === null ? '' : ` (projected gain ${d.gainMs / 1000}s)`;
            print(`Staffing ${d.decision}: ${d.pieceId} ${d.action}${d.memberId ? ' ' + d.memberId : ''} [${d.code}]${timing}`);
          }
          if (decisions.some(d => !d.replayed && (d.action === 'recruit' || d.action === 'wake'))) continue;
        }

        const available = builders().filter(member => !['failed', 'retired', 'preparing'].includes(member.status) && !resting.has(member.id) && !blocked.has(member.id));
        if (paired && available.length < 2) {
          // Pair the first turns even when the second worktree takes longer to prepare.
          if (running.size > 0 || integrating) {
            await waitForProgress();
            continue;
          }
          board.ask(runId, {
            question: `${PAIR_UNAVAILABLE}. ${lastFailure}`.trim(),
            recommended: 'Check the profiles and usage limits, then answer to retry.',
          });
          return questionsForTheOwner();
        }
        const holding = id => current.pieces.some(piece => piece.claimed_by === id);
        let chosen = turnsToGive({
          ready: readyWork,
          members: current.members, pieces: current.pieces, sharedPaths: shared, unread: autoChecks ? woken : board.unread(runId),
          // Where decisions are pinned only a piece that waits stops its member; those are taken out below.
          asking: new Set(current.ownerDecisions ? [] : current.questions.map(one => one.asked_by)), uncovered: uncoveredOf(current).length,
          running: new Set(running.keys()), resting: new Set([...resting.keys(), ...blocked]),
        });
        // Reserve the files before the new turns see the board. The planner's existing
        // turn may still be returning when a teammate becomes available.
        const given = new Set();
        if (paired) {
          for (const memberId of chosen.filter(id => !holding(id))) {
            const piece = readyWork.shift();
            if (piece?.kind !== 'work') continue;
            board.claim({ runId, memberId }, { id: piece.id });
            given.add(memberId);
            print(`${memberId}: developing ${piece.id}`);
          }
        }
        chosen = chosen.filter(id => !current.pieces.some(piece => piece.claimed_by === id && piece.held));
        // Nothing has changed for too long: only those with a piece go on.
        if (quiet) chosen = chosen.filter(id => holding(id) || given.has(id));
        for (const member of builders()) {
          if (member.status === 'idle' && !running.has(member.id) && !chosen.includes(member.id)) board.setStatus(runId, member.id, 'waiting');
        }
        for (const id of chosen) start(id, memberTurn(id, halt.signal));
        if (running.size > 0 || integrating) {
          await waitForProgress();
          continue;
        }

        const active = builders().filter(one => one.status !== 'failed' && one.status !== 'retired');
        if (active.length === 0) {
          board.ask(runId, {
            question: `${ALL_FAILED}. ${lastFailure}`.trim(),
            recommended: 'Fix what is named, then answer here and they try again.',
          });
          return questionsForTheOwner();
        }
        // They wait for their limits to pass.
        const rests = active.flatMap(one => resting.get(one.id)?.until ?? []);
        if ((adaptive !== null || stalled < MOST_STALLED) && rests.length > 0) {
          const relief = adaptive === null ? null
            : takeoverAt({ members: state().members, agents: profile.members.filter(agent => !limited.has(agent.provider)), limits: profile.limits, started: board.startedIn(runId), resting });
          if (relief && !blocked.has(relief.leaves)) await relieve(relief);
          else await waitForQuota(signal, Math.min(...rests));
          continue;
        }
        // Whoever could go on waits for an answer.
        if (current.questions.length > 0) return questionsForTheOwner();
        const idle = active.find(one => !resting.has(one.id) && !blocked.has(one.id) && !holding(one.id));
        if (stalled < MOST_STALLED && idle) {
          // Nobody is left to move: one is woken, and after twice without a change the owner is asked.
          start(idle.id, memberTurn(idle.id, halt.signal));
          await change(signal);
          continue;
        }
        board.ask(runId, {
          question: `${builders().length === 1 ? `${builders()[0].id} did nothing` : 'The members did nothing'} in ${MOST_STALLED} turns, and nothing changed: work remains and no piece is held.`,
          recommended: 'Say what is missing, or what to do first.',
        });
        return questionsForTheOwner();
      }
    } finally {
      // Nothing of this advance is left running, however it ends.
      halt.abort();
      signal?.removeEventListener('abort', stop);
      await Promise.all(running.values());
    }
  }

  const clean = id => cleanRun({ db, home, runId: id, services, running: async () => false });

  // Spec §14.1: at every start.
  for (const gone of await pruneRuns({ db, home, services })) {
    print(`Cleaned up a run whose worktree is gone: ${[...gone.kept.map(ref => `work kept at ${ref}`), ...gone.remaining.map(one => `${one.folder} stays (${one.reason})`)].join('; ') || 'nothing was left to keep'}`);
  }
  try {
    if (adaptive !== null) {
      await adopt();
      if (runId === null) useSettings(await readSettings(undefined, true));
    }
    if (config?.services || services.any()) {
      await services.prune().catch(error => print(`Services without a crew could not be removed: ${error.message}`));
    }
    if (adaptive === null) await adopt();
  } catch (error) {
    db.close();
    throw error;
  }

  return {
    /** Only a service question for a confirmed quota turn can wake an idle terminal. */
    parkedQuotaDelay() {
      if (!adaptive || !runId || inbox.length || activeTurns.size || pendingStops().length) return null;
      const member = board.waitingAtLimit(runId);
      if (!member) return null;
      const { until } = quotaHandoff(member);
      return until === undefined ? 0 : Math.max(0, until - now().getTime());
    },
    hasPendingInput: () => inbox.length > 0,
    post(input) {
      const field = Object.hasOwn(INPUTS, input?.type) ? INPUTS[input.type] : null;
      demand(field !== null, 'post: type must be brief, correction or answer');
      text(input[field], `post: ${field}`);
      const hasPlugins = Object.hasOwn(input, 'agentPluginsOff');
      const linked = input.type === 'brief' && Object.hasOwn(input, 'link');
      demand(!hasPlugins || linked, 'workflow plugins require a linked brief');
      if (input.type === 'brief') {
        inbox.push({
          type: 'brief', brief: input.brief, ...(linked && { link: checkedLink(input.link) }),
          agentPluginsOff: hasPlugins ? checkedPluginsOff(input.agentPluginsOff) : [],
        });
      } else inbox.push(input);
      notify();
    },
    /** Puts an error on the board as a question. Null when there is no round it belongs to: then the terminal asks. */
    askFatal(error) {
      // A next round that was refused leaves the last one reported, and the answer has to start that next one.
      if (!runId || state().run.status === 'reported') return null;
      board.ask(runId, {
        question: `The crew stopped: ${error?.message || error}`.slice(0, 1000),
        recommended: 'Fix what is named, then answer here and the crew goes on.',
      });
      return questionsForTheOwner();
    },
    async advance(signal) {
      currentSignal = signal;
      try {
        return await work(signal);
      } catch (error) {
        needsRecovery = true;
        // A merge a member had asked for ends before the run is said to be paused.
        await merge?.idle();
        // A next round that was refused leaves the last one reported.
        if (runId) {
          try {
            if (refused === null || state().run.status !== 'reported') board.setRun(runId, { status: signal?.aborted ? 'paused' : 'failed' });
          } catch (setError) {
            print(`Could not update run status after error: ${setError.message}`);
          }
        }
        throw error;
      }
    },
    /**
     * The program ends (§10.5): nothing it started is left running and the services are down. After
     * a reported round the run is cleaned up too, unless it is kept for a next one: here, or by
     * `handOver`, which is given the run's id. Call it after the last `advance` has ended.
     */
    async leave({ keepRun = false, handOver = null } = {}) {
      if (!runId) return;
      await merge?.idle();
      await processes.endLeftovers();
      await takeDown();
      if (keepRun || state().run.status !== 'reported') return;
      await stopServing();
      if (handOver) {
        // Finished from here on: a crew started in this worktree meanwhile begins a run of its own.
        board.setRun(runId, { status: 'finished' });
        await handOver(runId);
        runId = null;
        return;
      }
      const done = await clean(runId);
      for (const ref of done.kept) print(`Work that was not merged is kept at ${ref}`);
      for (const one of done.remaining) print(`${one.folder} stays: ${one.reason}`);
      runId = null;
    },
    async close() {
      try {
        await stopServing();
      } finally {
        db.close();
      }
    },
  };
}
