import { isAbsolute, join } from 'node:path';
import { parseLaunchCommand } from '../../shared/agent-presets.mjs';
import { decisionProviders } from '../../shared/naming-providers.mjs';
import { describeAdvisor } from '../../shared/prompt-advisor.mjs';
import { checkLocalExecutable } from './settings-store.js';

// What a background command of the owner's gets: enough to run. API keys and proxy addresses,
// which can hold a password, are credentials and need the owner's own authorization.
const EXPLICIT_ENV = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
];
const MODEL = '{model}';

const failed = (reason, message) => ({ status: 'failed', reason, message });

function requirePart(passes, field, expected) {
  if (!passes) throw new TypeError(`advisor resolver: ${field} must be ${expected}`);
}

/** The profile's arguments with the saved model, or without the option when the CLI chooses. */
function argsFor(profile, model) {
  const at = profile.args.indexOf(MODEL);
  if (at < 1 || profile.args[at - 1] !== '--model' || profile.args.lastIndexOf(MODEL) !== at) {
    throw new Error(`advisor resolver: the ${profile.id} profile must have one --model ${MODEL} pair`);
  }
  return model === ''
    ? [...profile.args.slice(0, at - 1), ...profile.args.slice(at + 1)]
    : profile.args.with(at, model);
}

/**
 * Says which one command would be asked for advice, from the selected agent alone. It runs nothing,
 * and a selection that cannot be used never leads to another agent or to the interactive command.
 */
export function createAdvisorResolver({
  agentStore, settingsStore, environment, checkExecutable = checkLocalExecutable,
}) {
  requirePart(typeof agentStore?.get === 'function', 'agentStore', 'the saved agent store');
  requirePart(typeof settingsStore?.settings === 'function' && typeof settingsStore.background === 'function',
    'settingsStore', 'the suggestion settings store');
  requirePart(environment !== null && typeof environment === 'object', 'environment', 'an object');
  requirePart(environment.PATH === undefined || typeof environment.PATH === 'string',
    'environment.PATH', 'a string when it is set');
  requirePart(typeof checkExecutable === 'function', 'checkExecutable', 'a function');

  // A relative entry would depend on the folder the backend happens to run in.
  const findOnPath = name => (environment.PATH ?? '').split(':')
    .filter(isAbsolute)
    .map(folder => join(folder, name))
    .find(file => checkExecutable(file) === null);

  function automatic(agent, label) {
    const { provider, model } = parseLaunchCommand(agent.launchCommand);
    const profile = decisionProviders.find(({ id }) => id === provider);
    const command = findOnPath(profile.command);
    if (command === undefined) {
      return failed('agent_unavailable',
        `${label} was not found on this computer. Install it or set a background command.`);
    }
    return {
      provider, command, args: argsFor(profile, model), envNames: [...profile.env],
      output: profile.output, isolation: 'provider',
    };
  }

  function explicit(background) {
    if (checkExecutable(background.executable) !== null) {
      return failed('agent_unavailable',
        'The background command of this agent cannot be run. Review its executable.');
    }
    return {
      provider: null, command: background.executable, args: [...background.args], envNames: [...EXPLICIT_ENV],
      output: 'json', isolation: 'sandbox',
    };
  }

  return {
    resolve() {
      const settings = settingsStore.settings();
      if (settings.agentId === null) return { status: 'inactive' };

      const agent = agentStore.get(settings.agentId);
      const background = agent === null ? null : settingsStore.background(agent.id);
      const { mode, label, setup } = describeAdvisor({ agent, background });
      if (setup !== null) {
        return failed(setup.code === 'agent_missing' ? 'agent_unavailable' : 'setup_required', setup.message);
      }

      const resolved = mode === 'explicit' ? explicit(background) : automatic(agent, label);
      if (resolved.status === 'failed') return resolved;
      return {
        status: 'ready',
        invocation: Object.freeze({
          agentId: agent.id,
          agentRevision: agent.revision,
          backgroundRevision: background.revision,
          settingsRevision: settings.revision,
          mode,
          ...resolved,
          args: Object.freeze(resolved.args),
          envNames: Object.freeze(resolved.envNames),
        }),
      };
    },
  };
}
