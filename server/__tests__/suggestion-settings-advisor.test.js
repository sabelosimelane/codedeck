import { describe, expect, it } from 'vitest';
import { AGENT_PRESETS, buildLaunchCommand } from '../../shared/agent-presets.mjs';
import {
  AUTO_ADVISOR_PROVIDERS, TERMINAL_PROVIDER_LABELS, describeAdvisor,
} from '../../shared/prompt-advisor.mjs';
import { firstUseSettings, SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';

const id = '12345678-1234-4123-8123-123456789abc';
const otherId = 'abcdef01-2345-4678-8abc-def012345678';
const agent = { id, revision: 2, launchCommand: 'command claude' };
const auto = { agentId: id, agentRevision: 2, revision: 0, mode: 'auto', executable: null, args: [] };
const explicit = {
  ...auto,
  revision: 1,
  mode: 'explicit',
  executable: '/usr/local/bin/advisor',
  args: ['--fixture', 'two words'],
};
const setup = code => ({ code, message: expect.any(String) });
const unavailable = { provider: null, label: null, model: null };

const presetCases = AGENT_PRESETS.flatMap(preset =>
  ['', preset.modelExample].flatMap(model =>
    ['', ...preset.efforts].filter(effort => !preset.effortInModel || model || !effort)
      .flatMap(effort => (preset.skipPermissionsFlag === null ? [false] : [false, true])
        .map(skipPermissions => ({ preset, model, effort, skipPermissions })))));

describe('advisor setup', () => {
  it('labels exactly the supported terminals and keeps eight independent first-use switches', () => {
    expect(AUTO_ADVISOR_PROVIDERS).toEqual(['claude', 'codex']);
    expect(Object.isFrozen(TERMINAL_PROVIDER_LABELS)).toBe(true);
    expect(Object.keys(TERMINAL_PROVIDER_LABELS)).toEqual(SUGGESTION_PROVIDERS);
    expect(TERMINAL_PROVIDER_LABELS).toEqual({
      claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', agy: 'Antigravity',
      opencode: 'OpenCode', muse: 'Muse', kiro: 'Kiro', aider: 'Aider',
    });
    expect(firstUseSettings()).toEqual({
      revision: 0, agentId: null,
      enabled: { claude: false, codex: true, cursor: true, agy: true, opencode: true, muse: true, kiro: true, aider: true },
    });
  });

  it.each(presetCases)('describes $preset.id with model=$model effort=$effort permissions=$skipPermissions',
    ({ preset, model, effort, skipPermissions }) => {
      const { command, errors } = buildLaunchCommand({ provider: preset.id, model, effort, skipPermissions });
      expect(errors).toEqual([]);
      expect(describeAdvisor({
        agent: { ...agent, launchCommand: command },
        background: { ...auto, agentRevision: 1 },
      })).toEqual({
        mode: 'auto', provider: preset.id, label: preset.label, model: model || 'CLI default',
        setup: ['claude', 'codex'].includes(preset.id) ? null : setup('unsupported_provider'),
      });
    });

  it.each([
    ['custom command', '/usr/local/bin/custom private-fixture'],
    ['team launcher', 'team-launcher run --member fixture'],
    ['alias', 'claude --model opus'],
    ['extra flag', 'command claude --settings private-fixture'],
  ])('keeps a %s selectable without quoting its command', (_, launchCommand) => {
    const result = describeAdvisor({ agent: { ...agent, launchCommand }, background: auto });
    expect(result).toEqual({ mode: 'auto', ...unavailable, setup: setup('custom_command') });
    expect(result.setup.message).not.toContain(launchCommand);
    expect(result.setup.message).not.toContain('private-fixture');
  });

  it.each([null, explicit])('keeps a missing agent unavailable with background %j', background => {
    expect(describeAdvisor({ agent: null, background })).toEqual({
      mode: null, ...unavailable, setup: setup('agent_missing'),
    });
  });

  it.each([[2, null], [3, setup('review_required')]])(
    'describes the same explicit destination after a revision change to %i', (revision, expectedSetup) => {
      const savedAgent = Object.freeze({ ...agent, revision, name: 'Renamed agent' });
      const background = Object.freeze({ ...explicit, args: Object.freeze([...explicit.args]) });
      expect(describeAdvisor({ agent: savedAgent, background })).toEqual({
        mode: 'explicit', provider: null, label: explicit.executable, model: 'Set by the command',
        setup: expectedSetup,
      });
      expect(savedAgent.launchCommand).toBe(agent.launchCommand);
      expect(background.args).toEqual(explicit.args);
    });

  it.each([undefined, null, [], 'advisor'])('rejects a malformed input record %j', input => {
    expect(() => describeAdvisor(input)).toThrow(/advisor input/);
  });

  it.each([undefined, [], 'agent'])('rejects a malformed agent record %j', value => {
    expect(() => describeAdvisor({ agent: value, background: auto })).toThrow(TypeError);
    expect(() => describeAdvisor({ agent: value, background: auto })).toThrow(/agent/);
  });

  it.each([
    ['id', undefined, /agentId/], ['id', 'wrong', /agentId/],
    ['revision', undefined, /revision/], ['revision', 0, /revision/],
    ['revision', 1.5, /revision/], ['revision', Number.MAX_SAFE_INTEGER + 1, /revision/],
    ['launchCommand', null, /launchCommand/], ['launchCommand', ' ', /launchCommand/],
  ])('rejects invalid agent %s (%j)', (field, value, message) => {
    const call = () => describeAdvisor({ agent: { ...agent, [field]: value }, background: explicit });
    expect(call).toThrow(TypeError);
    expect(call).toThrow(message);
  });

  it.each([
    ['agentId', otherId, /agentId/], ['agentRevision', 0, /agentRevision/],
    ['revision', -1, /revision/], ['mode', 'manual', /mode/],
    ['executable', 'relative', /executable/], ['args', [null], /args\.0/],
  ])('rejects invalid background %s (%j)', (field, value, message) => {
    const call = () => describeAdvisor({ agent, background: { ...explicit, [field]: value } });
    expect(call).toThrow(TypeError);
    expect(call).toThrow(message);
  });

  it('requires a complete background record with an existing agent', () => {
    expect(() => describeAdvisor({ agent, background: null })).toThrow(TypeError);
    expect(() => describeAdvisor({ agent, background: null })).toThrow(/background/);
  });

  it('validates a retained background record even when its agent was removed', () => {
    const call = () => describeAdvisor({ agent: null, background: { ...explicit, args: [null] } });
    expect(call).toThrow(TypeError);
    expect(call).toThrow(/args\.0/);
  });
});
