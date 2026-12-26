import { AGENT_PRESETS, parseLaunchCommand } from './agent-presets.mjs';
import { decisionProviders } from './naming-providers.mjs';
import { backgroundKey, requireBackground } from './prompt-suggestions.mjs';

export const AUTO_ADVISOR_PROVIDERS = Object.freeze(decisionProviders.map(({ id }) => id));

export const TERMINAL_PROVIDER_LABELS = Object.freeze({
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  agy: 'Antigravity',
  opencode: 'OpenCode',
  muse: 'Muse',
  kiro: 'Kiro',
  aider: 'Aider',
});

const unavailable = Object.freeze({ provider: null, label: null, model: null });

function requireRecord(value, field) {
  if (!value || typeof value !== 'object'
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError(`${field}: Expected an object`);
  }
}

export function describeAdvisor(input) {
  requireRecord(input, 'advisor input');
  const { agent, background } = input;

  if (agent !== null) {
    requireRecord(agent, 'agent');
    backgroundKey(agent.id);
    if (!Number.isSafeInteger(agent.revision) || agent.revision < 1) {
      throw new TypeError('agent.revision: Expected a positive safe integer');
    }
    if (typeof agent.launchCommand !== 'string' || !agent.launchCommand.trim()) {
      throw new TypeError('agent.launchCommand: Expected a nonblank command');
    }
  }

  if (background !== null || agent !== null) {
    requireRecord(background, 'background');
    requireBackground(background, { agentId: agent === null ? background.agentId : agent.id });
  }

  if (agent === null) {
    return {
      mode: null, ...unavailable,
      setup: { code: 'agent_missing', message: 'Select another saved agent. This agent was removed.' },
    };
  }

  if (background.mode === 'explicit') {
    return {
      mode: 'explicit', provider: null, label: background.executable, model: 'Set by the command',
      setup: background.agentRevision === agent.revision ? null : {
        code: 'review_required', message: 'This agent changed. Review and save its background command.',
      },
    };
  }

  const selection = parseLaunchCommand(agent.launchCommand);
  if (!selection) {
    return {
      mode: 'auto', ...unavailable,
      setup: { code: 'custom_command', message: 'Set a background command for this custom agent.' },
    };
  }

  const { provider, model } = selection;
  const preset = AGENT_PRESETS.find(({ id }) => id === provider);
  return {
    mode: 'auto', provider, label: preset.label, model: model || 'CLI default',
    setup: AUTO_ADVISOR_PROVIDERS.includes(provider) ? null : {
      code: 'unsupported_provider', message: 'Set a background command for this provider.',
    },
  };
}
