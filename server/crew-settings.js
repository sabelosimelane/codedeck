/**
 * The owner's crew settings, read and saved by the crew program itself (`codedeck-crew settings`):
 * its package owns the file and every rule about it, and CodeDeck only passes them on.
 */
import { execFile as nodeExecFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROGRAM = fileURLToPath(new URL('../crew/bin/codedeck-crew.mjs', import.meta.url));
const TIMEOUT_MS = 15_000;
const REFUSALS = { invalid: 400, changed: 409, unreadable: 409 };
const REVISION = /^[0-9a-f]{64}$/;
// The launch line of a saved agent that starts a crew, whatever checkout the program is in.
const LAUNCHES = /(?:^|[\s/'"])codedeck-crew(?:\.mjs)?['"]?\s+run(?:\s|$)/;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A refusal of the program that the owner can do something about. */
export class CrewSettingsError extends Error {
  constructor(message, status, problems = []) {
    super(message);
    this.name = 'CrewSettingsError';
    this.status = status;
    this.problems = problems;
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

export function createCrewSettings({ program = PROGRAM, execFile = nodeExecFile, env = process.env, timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof program !== 'string' || !path.isAbsolute(program)) throw new Error('crew settings: program must be an absolute path');
  if (typeof execFile !== 'function') throw new Error('crew settings: execFile must be a function');
  if (!isObject(env)) throw new Error('crew settings: env must be an object');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error('crew settings: timeoutMs must be a positive whole number');

  const ask = (args, input, checked) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [program, ...args], { env, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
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
    });
    // A program that ended before it read its input is reported by its exit, above.
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(input ?? '');
  });

  const read = () => ask(['settings'], null, checkedReply);
  return {
    read,
    save: settings => ask(['settings', '--save'], JSON.stringify(settings), checkedReply),
    /** The models each CLI offers: apart from the settings, because one CLI takes seconds to list its own. */
    models: () => ask(['models'], null, checkedModels),
    /** Why a run must not start with this agent on this host, or null. Another host has settings of its own. */
    async refusalToStart({ launchCommand, host }) {
      if (typeof launchCommand !== 'string') throw new Error('crew settings: launchCommand must be text');
      if (typeof host !== 'string' || host === '') throw new Error('crew settings: host is required');
      if (host !== 'local' || !LAUNCHES.test(launchCommand)) return null;
      return (await read()).enabled ? null : 'Crews are switched off. Switch them on in Settings → Agents, or choose another agent for this step.';
    },
  };
}
