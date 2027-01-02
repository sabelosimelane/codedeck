/**
 * The owner's crew settings, read and saved by the crew program itself (`codedeck-crew settings`):
 * its package owns the SQLite store and validation rules. CodeDeck selects the saved launcher.
 */
import { execFile as nodeExecFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { shellQuote } from './command-runner.js';
import { portableProgram } from './portable-program.js';
import { deflateRawSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADAPTIVE_POLICY, isAdaptivePolicy } from '../shared/adaptive-workflow.mjs';
import { ANSWER_ACTIONS } from '../shared/owner-questions.mjs';
import { isOwnerAnswer } from '../shared/objective-records.mjs';
import { DEVELOPMENT_PROFILE_RULE, isBranchName, isDevelopmentProfileName, isUuid } from '../shared/pipeline-definitions.mjs';
import { validateQualitySource } from '../shared/crew-quality.mjs';
import { STARTER_ROTATIONS, validateCrewStarters } from '../shared/crew-starters.mjs';
import { crewStatuses, isCrewRunId, validateCrewActivityPage, validateCrewEffortSource, validateCrewPerformancePage, validateCrewRecoveryPage, validateCrewRecoveryReply, validateCrewReusePage, validateCrewStaffingPage } from '../shared/crew-performance.mjs';

const PROGRAM = fileURLToPath(new URL('../crew/bin/codedeck-crew.mjs', import.meta.url));
const TIMEOUT_MS = 15_000;
const REFUSALS = { invalid: 400, unknown: 404, changed: 409, unreadable: 409 };
const REVISION = /^[0-9a-f]{64}$/;
// The launch line of a saved agent that starts a crew, whatever checkout the program is in.
const LAUNCHES = /(?:^|[\s/'"])codedeck-crew(?:\.mjs)?['"]?\s+run(?:\s|$)/;
// Only the interactive form accepts a step's prompt. A --brief command runs a file and exits.
const INTERACTIVE = /^--profile\s+(['"]?)([^'"\s]+)\1$/;

const INTENTS = ['deliver', 'diagnose'];
// The crew program's own ranges; a saved profile is checked again where it is pinned to a run.
const LIMIT_RANGES = { active: [1, 8], total: [1, 32], minutes: [10, 1440], turnMinutes: [5, 180], turnsPerPiece: [1, 30] };
const NO_PROFILE = 'End the crew agent command with run --profile <name> using a saved profile in Settings → Agents.';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function isCrewLaunch(launchCommand) {
  if (typeof launchCommand !== 'string' || !launchCommand.trim()) throw new Error('crew settings: launchCommand must be non-empty text');
  return LAUNCHES.test(launchCommand);
}

// The verifier gets file evidence only. An override can replace the launcher
// after a previous round delivered work, so check the earlier handoffs too.
export async function verificationDeliveries(run, notes, service) {
  const prior = run.definition.steps.slice(0, run.currentStepIndex);
  const assigned = prior.some(step => step.kind === 'node' && isCrewLaunch(step.agent.launchCommand));
  if (!assigned && !notes.developerHandoffs(run.id).some(row => prior[row.stepIndex]?.agent.id !== row.agentId))
    return [];
  const { pieces } = await service.quality({ workflowRunId: run.id, crewRunId: null });
  return pieces.filter(piece => piece.mergedAt !== null)
    .map(({ workflowRunId, crewRunId, pieceId, paths, changes, commit, mergedAt, proof }) => ({
      workflowRunId, id: crewRunId + '/' + pieceId, paths, changes, commit, mergedAt, ...(proof && { proof }),
    }));
}

/** A refusal of the program that the owner can do something about. */
export class CrewSettingsError extends Error {
  constructor(message, status, problems = []) {
    super(message);
    this.name = 'CrewSettingsError';
    this.status = status;
    this.problems = problems;
  }
}

/** The saved agents that start a crew. The store already checks every other saved field. */
function launchersOf(agents) {
  return agents.filter((agent, index) => {
    if (!isObject(agent) || typeof agent.launchCommand !== 'string' || !agent.launchCommand.trim()) {
      throw new Error(`crew settings: agents[${index}].launchCommand must be non-empty text`);
    }
    return LAUNCHES.test(agent.launchCommand);
  });
}

/**
 * The command of a launcher and the saved profile it runs, or a refusal the owner can act on.
 * `chosen`, a profile picked for one run, takes the place of the one the saved command names.
 */
function launchOf(command, profiles, chosen) {
  const launch = LAUNCHES.exec(command);
  const start = command.slice(0, launch.index + launch[0].length).trimEnd();
  const name = INTERACTIVE.exec(command.slice(start.length).trim())?.[2];
  if (!name || (chosen === undefined && !Object.hasOwn(profiles, name))) throw new CrewSettingsError(NO_PROFILE, 409);
  if (chosen === undefined) return { name, command };
  if (!Object.hasOwn(profiles, chosen)) {
    throw new CrewSettingsError(`Crew profile ${chosen} is not saved. Choose another, or add it in Settings → Agents.`, 409);
  }
  return { name: chosen, command: `${start} --profile ${chosen}` };
}

function checkChosen(selection) {
  if (Object.hasOwn(selection, 'profile') && !isDevelopmentProfileName(selection.profile)) throw new Error(`crew settings: invalid profile. ${DEVELOPMENT_PROFILE_RULE}`);
}

/** The name of a member, or an agent of its own. */
function isReporter(reporter) {
  const named = value => typeof value === 'string' && value !== '';
  return named(reporter) || (isObject(reporter) && Object.keys(reporter).length === 3
    && named(reporter.provider) && named(reporter.model) && (reporter.effort === null || named(reporter.effort)));
}

/** Refuses a profile an adaptive run cannot pin, naming every field that is wrong. */
export function checkAdaptiveProfile(name, profile) {
  const wrong = [];
  const check = (condition, field) => { if (!condition) wrong.push(field); };
  check(isObject(profile), 'profile');
  if (isObject(profile)) {
    check(['fixed', 'self'].includes(profile.staffing), 'staffing');
    check(Array.isArray(profile.members) && profile.members.length > 0 && profile.members.every(isObject), 'members');
    check(isReporter(profile.reporter), 'reporter');
    check(profile.skipPermissions === true, 'skipPermissions');
    check(isObject(profile.limits), 'limits');
    if (isObject(profile.limits)) {
      const { limits } = profile;
      for (const [field, [least, most]] of Object.entries(LIMIT_RANGES)) {
        check(Number.isInteger(limits[field]) && limits[field] >= least && limits[field] <= most, `limits.${field}`);
      }
      check(!Number.isInteger(limits.active) || !Number.isInteger(limits.total) || limits.total >= limits.active, 'limits.total');
      check(limits.tokens === null || (Number.isSafeInteger(limits.tokens) && limits.tokens >= 100_000), 'limits.tokens');
    }
  }
  if (wrong.length > 0) {
    throw new CrewSettingsError(`Profile ${name} is incomplete or invalid: ${wrong.join(', ')}. Correct it in Settings → Agents.`, 409);
  }
  if (profile.staffing !== 'self') {
    throw new CrewSettingsError(`Adaptive runs need staffing set to self. Change profile ${name} in Settings → Agents.`, 409);
  }
}

function checkedReply(reply) {
  const guard = (condition, field) => {
    if (!condition) throw new Error(`crew settings: the program answered with an invalid ${field}`);
  };
  guard(isObject(reply), 'answer');
  guard(typeof reply.enabled === 'boolean', 'enabled');
  guard(isObject(reply.profiles), 'profiles');
  guard(isObject(reply.example), 'example');
  guard(reply.revision === null || (typeof reply.revision === 'string' && REVISION.test(reply.revision)), 'revision');
  guard(Array.isArray(reply.providers) && reply.providers.length > 0 && reply.providers.every(one => isObject(one)
    && typeof one.id === 'string' && one.id !== '' && Array.isArray(one.efforts) && one.efforts.every(effort => typeof effort === 'string' && effort !== '')), 'providers');
  const { enabled, profiles, example, revision, providers } = reply;
  return { enabled, profiles, example, revision, providers };
}

function checkedModels(reply) {
  const text = value => typeof value === 'string' && value !== '';
  const valid = Array.isArray(reply) && reply.length > 0 && reply.every(one => isObject(one) && text(one.id) && Array.isArray(one.models)
    && one.models.every(text) && (one.models.length > 0 ? one.problem === null : text(one.problem)));
  if (!valid) throw new Error('crew settings: the program answered with invalid models');
  return reply.map(({ id, models, problem }) => ({ id, models, problem }));
}

// The saved command identifies the pinned assignment. Only these arguments are
// meaningful on another machine. Never pass its executable, path or shell text.
function launchArguments(launchCommand, interactive = false) {
  const refuse = () => { throw new CrewSettingsError('Expected a saved Crew launcher with a valid workflow profile.', 409); };
  if (typeof launchCommand !== 'string' || launchCommand.length > 2048 || /[\r\n\0]/.test(launchCommand)) refuse();
  const prefix = /^(?:command\s+)?(?:(?:node|\/[a-zA-Z0-9_./-]+\/node)\s+)?(?:"([^"]+)"|'([^']+)'|([^\s'"]+))\s+run\s+--profile\s+/.exec(launchCommand.trim());
  if (!prefix || !/^(?:\/[a-zA-Z0-9_. /-]+\/)?codedeck-crew(?:\.mjs)?$/.test(prefix[1] ?? prefix[2] ?? prefix[3])) refuse();
  const tail = launchCommand.trim().slice(prefix[0].length);
  const options = /^(['"]?)([a-z0-9-]{1,32})\1(?: (?:--profile-data ([A-Za-z0-9_-]+) )?--auto-checks(?: --policy ([a-z0-9-]+) --intent (deliver|diagnose))?)?$/.exec(tail);
  if (!options || (interactive && !options[3])) refuse();
  const [, , name, data, policy, intent] = options;
  if (policy !== undefined && !isAdaptivePolicy(policy)) refuse();
  const args = ['run', '--profile', name];
  if (data) args.push('--profile-data', data, '--auto-checks');
  if (intent) args.push('--policy', policy, '--intent', intent);
  return args;
}

export function createCrewSettings({
  program = PROGRAM, execFile = nodeExecFile, env = process.env, timeoutMs = TIMEOUT_MS,
  resolveHostTools, workflowRun,
} = {}) {
  if (typeof program !== 'string' || !path.isAbsolute(program)) throw new Error('crew settings: program must be an absolute path');
  if (typeof execFile !== 'function') throw new Error('crew settings: execFile must be a function');
  if (!isObject(env)) throw new Error('crew settings: env must be an object');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error('crew settings: timeoutMs must be a positive whole number');

  if (workflowRun !== undefined && typeof workflowRun !== 'function') throw new TypeError('Expected a workflowRun function');
  if (resolveHostTools !== undefined && typeof resolveHostTools !== 'function') throw new TypeError('Expected a host resolver');

  function runnerFor(host) {
    if (typeof host !== 'string' || !host.trim()) throw new TypeError('Expected a host');
    if (host === 'local') return null;
    if (resolveHostTools) {
      try {
        const tools = resolveHostTools(host);
        if (typeof tools?.host === 'string' && tools.host.toLowerCase() === host.toLowerCase()
          && tools.runner?.kind === 'ssh' && typeof tools.runner.run === 'function') return tools.runner;
      } catch (error) {
        throw new CrewSettingsError('Cannot reach the selected host. Check its connection in Settings → Hosts.', error?.status === 503 ? 503 : 409);
      }
    }
    throw new CrewSettingsError('Select a configured host in Settings → Hosts.', 409);
  }

  // Compile once per server process. Failed builds are not cached.
  let building;
  function bundle() {
    if (!building) {
      const failed = () => new CrewSettingsError('CodeDeck could not build its Crew program for remote use.', 503);
      building = new Promise((resolve, reject) => {
        execFile(process.execPath, [program, 'portable'], { env, timeout: timeoutMs, maxBuffer: 1024 * 1024 + 1 }, (error, stdout) => {
          if (error) return reject(failed());
          try {
            resolve(portableProgram(stdout));
          } catch {
            reject(failed());
          }
        });
      }).catch(() => {
        building = undefined;
        throw failed();
      });
    }
    return building;
  }

  async function terminalLaunch({ host, launchCommand }) {
    const runner = runnerFor(host);
    if (!runner) throw new TypeError('Expected a remote host for a portable terminal');
    const flags = launchArguments(launchCommand, true);
    const { input, args } = await bundle();
    const name = 'cd-' + randomUUID();
    // Only validated, single-word flags follow the quoted Node loader.
    const command = ['node', ...args.map(shellQuote), name, ...flags].join(' ');
    const release = async () => {
      try {
        await runner.run('tmux', ['delete-buffer', '-b', name], { timeout: timeoutMs });
      } catch {
        throw new CrewSettingsError(`Could not remove the temporary Crew buffer on ${host}.`, 503);
      }
    };
    const prepare = async () => {
      try {
        await runner.run('tmux', ['load-buffer', '-b', name, '-'], { input, timeout: timeoutMs });
      } catch {
        // SSH can disconnect after tmux accepted the data. Only remove our unique buffer.
        try {
          await release();
        } catch {
          throw new CrewSettingsError(`Could not confirm Crew transfer or buffer cleanup on ${host}. Check SSH and tmux.`, 503);
        }
        throw new CrewSettingsError(`Could not transfer Crew to ${host}. Check SSH and tmux.`, 503);
      }
    };
    return { command, prepare, release };
  }

  function commandFor(host, launch, profile, flags) {
    if (host === 'local') return launch.command + flags;
    if (!isDevelopmentProfileName(launch.name)) throw new CrewSettingsError(NO_PROFILE, 409);
    const data = deflateRawSync(JSON.stringify(profile)).toString('base64url');
    const line = `${launch.command} --profile-data ${data}${flags}`;
    if (line.length > 2048) throw new CrewSettingsError('The selected profile exceeds the workflow command size limit.', 409);
    return line;
  }

  // Journal access follows the assignment pinned to the run, even if the owner edits the saved agent.
  function targetFor(id) {
    if (!id || !workflowRun) return null;
    const run = workflowRun(id);
    if (!run) throw new CrewSettingsError('Workflow run not found', 404);
    if (run.host === 'local') return null;
    const pinned = run.definition.steps.flatMap(step => [step.agent, step.nextAgent])
      .find(agent => typeof agent?.launchCommand === 'string' && LAUNCHES.test(agent.launchCommand));
    return pinned ? { host: run.host, launchCommand: pinned.launchCommand } : null;
  }

  const ask = (args, input, checked, target = null) => new Promise((resolve, reject) => {
    const done = (error, stdout, stderr) => {
      let reply;
      try {
        reply = JSON.parse(stdout);
      } catch (parseError) {
        reject(new Error(`crew settings: the program failed: ${String(stderr).trim() || error?.message || parseError.message}`));
        return;
      }
      if (error && Object.hasOwn(REFUSALS, reply?.refused) && Array.isArray(reply.problems) && reply.problems.every(one => typeof one === 'string')) {
        reject(new CrewSettingsError(
          reply.refused === 'invalid' ? 'One or more fields failed validation.' : reply.problems.join('. '), REFUSALS[reply.refused],
          reply.refused === 'invalid' ? reply.problems : [],
        ));
        return;
      }
      if (error) {
        reject(new Error(`crew settings: the program failed: ${error.message}`));
        return;
      }
      try {
        resolve(checked(reply));
      } catch (invalid) {
        reject(invalid);
      }
    };
    const limits = { timeout: timeoutMs, maxBuffer: 1024 * 1024 };
    if (target) {
      if (input !== null) throw new Error('Settings are only saved on the CodeDeck machine');
      launchArguments(target.launchCommand);
      const runner = runnerFor(target.host);
      const unavailable = () => reject(new CrewSettingsError(`Cannot run Crew on ${target.host}. Check the host connection and Node installation.`, 503));
      bundle().then(({ input, args: prefix }) =>
        runner.run('node', [...prefix, ...args], { ...limits, input }),
      ).then(
        result => typeof result?.stdout === 'string' ? done(null, result.stdout, '') : unavailable(),
        error => {
          if (error instanceof CrewSettingsError) reject(error);
          else if ([126, 127, 78].includes(error?.code)) {
            reject(new CrewSettingsError(`Crew needs Node with built-in SQLite support on ${target.host}. Check the Node version on that host.`, 409));
          } else if (typeof error?.stdout === 'string' && error.stdout.trim()) {
            done(new Error('Host command failed'), error.stdout, '');
          } else unavailable();
        },
      );
      return;
    }
    const child = execFile(process.execPath, [program, ...args], { env, ...limits }, done);
    // A program that ended before it read its input is reported by its exit, above.
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(input ?? '');
  });

  async function measurements(command, query, validate) {
    if (!isObject(query)) throw new Error('crew performance: expected a query');
    const { page, size, direction } = query;
    if (!Number.isInteger(page) || page < 0 || page > 100000) throw new Error('crew performance: invalid page');
    if (!Number.isInteger(size) || size < 1 || size > 100) throw new Error('crew performance: invalid size');
    if (!['asc', 'desc'].includes(direction)) throw new Error('crew performance: invalid direction');
    const filters = {};
    if (command === 'effort') {
      const { crewRunId, workflowRunId } = query;
      if (crewRunId !== null && !isCrewRunId(crewRunId)) throw new Error('crew performance: invalid crewRunId');
      if (workflowRunId !== null && !isUuid(workflowRunId)) throw new Error('crew performance: invalid workflowRunId');
      if ((crewRunId === null) === (workflowRunId === null)) throw new Error('crew performance: expected one run ID');
      Object.assign(filters, { crewRunId, workflowRunId });
    } else {
      if (query.status !== null && !crewStatuses.includes(query.status)) throw new Error('crew performance: invalid status');
      filters.status = query.status;
    }
    const args = [command, JSON.stringify({ page, size, direction, ...filters })];
    const result = await ask(args, null, validate, targetFor(filters.workflowRunId));
    if (result.page.currentPage !== page || result.page.size !== size
        || Object.entries(filters).some(([key, value]) => value !== null && result.data.some(row => row[key] !== value))) {
      throw new Error('crew performance: program returned a different page or filter');
    }
    return result;
  }

  async function quality(query) {
    const batch = Array.isArray(query);
    const scopes = batch ? query : [query];
    if (!scopes.length || scopes.length > 10) throw new Error('quality: invalid batch size');
    const seen = new Set();
    for (const scope of scopes) {
      if (!isObject(scope) || Object.keys(scope).length !== 2) throw new Error('quality: invalid scope');
      const { crewRunId, workflowRunId } = scope;
      if (crewRunId !== null && (batch || !isCrewRunId(crewRunId))) throw new Error('quality: invalid crewRunId');
      if (workflowRunId !== null && !isUuid(workflowRunId)) throw new Error('quality: invalid workflowRunId');
      if ((crewRunId === null) === (workflowRunId === null) || seen.has(workflowRunId)) {
        throw new Error('quality: expected one distinct run per scope');
      }
      seen.add(workflowRunId);
    }
    const targets = scopes.map(scope => targetFor(scope.workflowRunId));
    if (batch && targets.some(t => t?.host !== targets[0]?.host || t?.launchCommand !== targets[0]?.launchCommand))
      return Promise.all(scopes.map(scope => quality(scope)));
    return ask(['quality', JSON.stringify(query)], null, reply => {
      if (!batch) return validateQualitySource(reply, query);
      if (!Array.isArray(reply) || reply.length !== scopes.length) throw new Error('quality: invalid batch reply');
      return reply.map((source, i) => validateQualitySource(source, scopes[i]));
    }, targets[0]);
  }

  /** One page of a journal of the program that is read on from `afterSeq`. */
  async function journalPage(command, query, validate) {
    const invalid = field => new Error(`crew ${command}: invalid ${field}`);
    if (!isObject(query)) throw new Error(`crew ${command}: expected a query`);
    const { workflowRunId, afterSeq, size } = query;
    if (!isUuid(workflowRunId)) throw invalid('workflowRunId');
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw invalid('afterSeq');
    if (!Number.isInteger(size) || size < 1 || size > 100) throw invalid('size');
    const request = { workflowRunId, afterSeq, size };
    return ask([command, JSON.stringify(request)], null, reply => validate(reply, request), targetFor(workflowRunId));
  }

  /** Hands one answer of the owner to the members that wait for it. The same operation is applied once. */
  async function recoveryAnswer(input) {
    const invalid = field => new Error(`crew recovery-answer: invalid ${field}`);
    if (!isObject(input)) throw invalid('input');
    const { workflowRunId, boardId, questionId, generation, operationId, answer, action, questionSeq } = input;
    if (!isUuid(workflowRunId)) throw invalid('workflowRunId');
    if (!isCrewRunId(boardId)) throw invalid('boardId');
    if (typeof questionId !== 'string' || !/^Q[1-9]\d*$/.test(questionId)) throw invalid('questionId');
    if (!Number.isSafeInteger(generation) || generation < 1) throw invalid('generation');
    if (!isUuid(operationId)) throw invalid('operationId');
    if (!isOwnerAnswer(answer)) throw invalid('answer');
    if (action !== undefined && !ANSWER_ACTIONS.includes(action)) throw invalid('action');
    if (questionSeq !== undefined && (!Number.isSafeInteger(questionSeq) || questionSeq < 1)) throw invalid('questionSeq');
    const request = { workflowRunId, crewRunId: boardId, questionId, generation, operationId, answer, ...(action && { action }), ...(questionSeq && { questionSeq }) };
    return ask(['recovery-answer', JSON.stringify(request)], null, validateCrewRecoveryReply, targetFor(workflowRunId));
  }

  /** The agents of a saved profile, whose turn it is to start a run, and the runs each started lately. */
  async function starters(query) {
    if (!isObject(query) || !isDevelopmentProfileName(query.profile)) throw new Error('crew starters: invalid profile');
    const request = { profile: query.profile, rotations: STARTER_ROTATIONS };
    return ask(['starters', JSON.stringify(request)], null, reply => validateCrewStarters(reply, request));
  }

  const read = () => ask(['settings'], null, checkedReply);
  return {
    read,
    terminalLaunch,
    quality,
    /** Ordered member turns of one workflow run, one page at a time. */
    activity: query => journalPage('activity', query, validateCrewActivityPage),
    /** Ordered staffing decisions of one workflow run and what came of them, one page at a time. */
    staffing: query => journalPage('staffing', query, validateCrewStaffingPage),
    /** Ordered investigation, stop and check records of one workflow run. */
    reuse: query => journalPage('reuse', query, validateCrewReusePage),
    /** Ordered records of the rules the members repair, of the questions about them and the owner's answers. */
    recovery: query => journalPage('recovery', query, validateCrewRecoveryPage),
    recoveryAnswer,
    starters,
    isCrewLaunch,
    /** The same discovery that runs in a member's checkout, without executing any commands. */
    async checkDevelopRoot(root, { host = 'local', intent = 'deliver', launchCommand, base } = {}) {
      if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) throw new Error('crew settings: root must be an absolute path');
      if (!INTENTS.includes(intent)) throw new TypeError('Expected deliver or diagnose intent');
      if (typeof host !== 'string' || !host.trim()) throw new TypeError('Expected a host');
      const args = ['checks', '--worktree', root, '--intent', intent];
      if (base !== undefined) {
        const prefix = 'refs/heads/';
        if (base !== 'HEAD' && !(typeof base === 'string' && base.startsWith(prefix) && isBranchName(base.slice(prefix.length))))
          throw new TypeError('Expected a check base of HEAD or a local branch ref');
        args.push('--base', base);
      }
      const ready = reply => {
        if (!isObject(reply) || reply.ready !== true) throw new Error('crew checks: expected ready to be true');
        if (Object.hasOwn(reply, 'bootstrap') && (reply.bootstrap !== true || intent !== 'deliver'))
          throw new Error('crew checks: invalid bootstrap');
      };
      return ask(args, null, ready, host === 'local' ? null : { host, launchCommand });
    },
    save: settings => ask(['settings', '--save'], JSON.stringify(settings), checkedReply),
    /** The models each CLI offers: apart from the settings, because one CLI takes seconds to list its own. */
    models: () => ask(['models'], null, checkedModels),
    performance: query => measurements('performance', query, validateCrewPerformancePage),
    effort: query => measurements('effort', query, validateCrewEffortSource),
    /** Only a saved, enabled configuration takes over Develop steps. */
    async developAgent(selection) {
      if (!isObject(selection)) throw new Error('crew settings: selection must be an object');
      const { host, agents } = selection;
      if (typeof host !== 'string' || !host.trim()) throw new Error('crew settings: host is required');
      if (!Array.isArray(agents)) throw new Error('crew settings: agents must be a list');
      checkChosen(selection);
      const { profile } = selection;
      // Without a crew the step keeps its own agent; a profile the owner chose is refused, not forgotten.
      const none = why => {
        if (profile !== undefined) throw new CrewSettingsError(`Crew profile ${profile} cannot be used: ${why}.`, 409);
        return null;
      };
      const launchers = launchersOf(agents);
      const { enabled, revision, profiles } = await read();
      if (!enabled || revision === null) return none('crews are switched off in Settings → Agents');
      if (launchers.length !== 1) {
        throw new CrewSettingsError('Develop needs exactly one saved crew agent. Check the custom commands in Settings → Agents.', 409);
      }
      const [agent] = launchers;
      runnerFor(host);
      const launch = launchOf(agent.launchCommand, profiles, profile);
      return { ...agent, launchCommand: commandFor(host, launch, profiles[launch.name], ' --auto-checks') };
    },
    /** The one saved agent an adaptive Develop step runs, with the profile to pin. Nothing is converted or enabled. */
    async adaptiveAgent(selection) {
      if (!isObject(selection)) throw new Error('crew settings: selection must be an object');
      const { host, agents, intent } = selection;
      if (typeof host !== 'string' || !host.trim()) throw new Error('crew settings: host is required');
      if (!Array.isArray(agents)) throw new Error('crew settings: agents must be a list');
      if (!INTENTS.includes(intent)) throw new Error('crew settings: intent must be deliver or diagnose');
      const policy = Object.hasOwn(selection, 'pinnedPolicy') ? selection.pinnedPolicy : ADAPTIVE_POLICY;
      if (!isAdaptivePolicy(policy)) throw new Error('crew settings: pinnedPolicy must be adaptive-v1 or adaptive-v2');
      checkChosen(selection);
      const launchers = launchersOf(agents);
      runnerFor(host);
      const { enabled, revision, profiles } = await read();
      if (revision === null) throw new CrewSettingsError('Save a crew profile with self staffing in Settings → Agents first.', 409);
      if (!enabled) throw new CrewSettingsError('Crews are switched off. Switch them on in Settings → Agents to use the adaptive workflow.', 409);
      if (launchers.length !== 1) {
        throw new CrewSettingsError('Adaptive runs need exactly one saved crew agent. Check the custom commands in Settings → Agents.', 409);
      }
      const [agent] = launchers;
      const launch = launchOf(agent.launchCommand, profiles, selection.profile);
      const { name } = launch;
      const profile = profiles[name];
      checkAdaptiveProfile(name, profile);
      const { active, total, minutes, turnMinutes, turnsPerPiece, tokens } = profile.limits;
      return {
        agent: { ...agent, launchCommand: commandFor(host, launch, profile, ` --auto-checks --policy ${policy} --intent ${intent}`) },
        profile: {
          name,
          revision: createHash('sha256').update(JSON.stringify(profile)).digest('hex'),
          limits: { active, total, minutes, turnMinutes, turnsPerPiece, tokens },
        },
      };
    },
    /** Why a run must not start with this agent on this host, or null. */
    async refusalToStart({ launchCommand, host }) {
      if (typeof launchCommand !== 'string') throw new Error('crew settings: launchCommand must be text');
      if (typeof host !== 'string' || host === '') throw new Error('crew settings: host is required');
      if (!LAUNCHES.test(launchCommand)) return null;
      return (await read()).enabled ? null : 'Crews are switched off. Switch them on in Settings → Agents, or choose another agent for this step.';
    },
  };
}
