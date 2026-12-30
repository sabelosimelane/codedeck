import { describe, expect, it } from 'vitest';
import { AGENT_PRESETS, buildLaunchCommand, launchCommandAtEffort, launchCommandEfforts, parseLaunchCommand } from '../../shared/agent-presets.mjs';

const build = (provider, fields = {}) => buildLaunchCommand({ provider, model: '', effort: '', skipPermissions: false, ...fields });

describe('agent presets', () => {
  it('lists the supported workflow providers in picker order', () => {
    expect(AGENT_PRESETS.map(preset => [preset.id, preset.label])).toEqual([
      ['claude', 'Claude Code'],
      ['codex', 'Codex'],
      ['cursor', 'Cursor'],
      ['agy', 'Antigravity'],
      ['muse', 'Muse Code'],
      ['opencode', 'OpenCode'],
      ['kiro', 'Kiro CLI'],
    ]);
  });

  it('lists the effort levels each CLI accepts; Kiro has none because its command line takes no effort', () => {
    const efforts = Object.fromEntries(AGENT_PRESETS.map(preset => [preset.id, preset.efforts]));
    expect(efforts).toEqual({
      claude: ['low', 'medium', 'high', 'xhigh', 'max'],
      codex: ['low', 'medium', 'high', 'xhigh'],
      cursor: ['low', 'medium', 'high', 'xhigh', 'max'],
      agy: ['low', 'medium', 'high', 'xhigh', 'max'],
      muse: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      opencode: ['low', 'high'],
      kiro: [],
    });
  });
});

describe('buildLaunchCommand', () => {
  it.each([
    ['claude', {}, 'command claude'],
    ['claude', { model: 'opus' }, 'command claude --model opus'],
    ['claude', { effort: 'high' }, 'command claude --effort high'],
    ['claude', { model: 'claude-opus-5-5', effort: 'xhigh', skipPermissions: true }, 'command claude --model claude-opus-5-5 --effort xhigh --dangerously-skip-permissions'],
    ['codex', {}, 'command codex'],
    ['codex', { model: 'gpt-6-sol', effort: 'high' }, 'command codex --model gpt-6-sol -c model_reasoning_effort="high"'],
    ['codex', { skipPermissions: true }, 'command codex --dangerously-bypass-approvals-and-sandbox'],
    ['agy', {}, 'command agy'],
    ['agy', { model: 'gemini-4-neon-high', effort: 'high', skipPermissions: true }, 'command agy --model gemini-4-neon-high --effort high --dangerously-skip-permissions'],
    ['muse', {}, 'command muse'],
    ['muse', { model: 'muse-spark-1.3-contributor', effort: 'high', skipPermissions: true }, 'command muse --model muse-spark-1.3-contributor --effort high --yolo'],
    ['cursor', {}, 'command agent'],
    ['cursor', { model: 'gpt-5.6-sol-high', effort: 'high', skipPermissions: true }, 'command agent --model gpt-5.6-sol-high --effort high --force --trust'],
    ['cursor', { model: 'gpt-5.6-sol-high', skipPermissions: true }, 'command agent --model gpt-5.6-sol-high --force --trust'],
    ['opencode', {}, 'command opencode mini'],
    ['opencode', { model: 'openrouter/deepseek/deepseek-v4.1-flash' }, 'command opencode mini --model openrouter/deepseek/deepseek-v4.1-flash'],
    // OpenCode has no effort flag: it takes the effort as a variant on the model, provider/model#variant.
    ['opencode', { model: 'alibaba-token-plan/glm-5.3', effort: 'high' }, 'command opencode mini --model alibaba-token-plan/glm-5.3#high'],
    ['opencode', { model: 'alibaba-token-plan/qwen4-max', effort: 'low' }, 'command opencode mini --model alibaba-token-plan/qwen4-max#low'],
    ['kiro', {}, 'command kiro-cli chat'],
    ['kiro', { model: 'claude-opus-5.5', skipPermissions: true }, 'command kiro-cli chat --model claude-opus-5.5 --trust-all-tools'],
  ])('%s %j builds %s', (provider, fields, command) => {
    expect(build(provider, fields)).toEqual({ command, errors: [] });
  });

  it('trims the model', () => {
    expect(build('claude', { model: '  opus ' }).command).toBe('command claude --model opus');
  });

  // An alias such as codex='codex --yolo' would repeat the bypass flag, which Codex rejects.
  it.each(['claude', 'codex', 'cursor'])('starts %s with `command`, so a shell alias or function of that name does not change it', (provider) => {
    expect(build(provider, { skipPermissions: true }).command.startsWith('command ')).toBe(true);
  });

  it.each([
    ['a space', 'gpt 6'],
    ['a quote', "opus'"],
    ['a shell operator', 'opus;ls'],
    ['a substitution', '$(id)'],
    ['a leading dash', '-rf'],
    ['more than 128 characters', 'a'.repeat(129)],
  ])('rejects a model with %s without building a command', (_label, model) => {
    const result = build('claude', { model });
    expect(result.command).toBeNull();
    expect(result.errors).toEqual([{ field: 'model', message: 'Use letters, digits and . _ : / - only, starting with a letter or digit, at most 128 characters' }]);
  });

  it('rejects an effort the provider does not offer', () => {
    expect(build('codex', { effort: 'max' })).toEqual({
      command: null,
      errors: [{ field: 'effort', message: 'Choose an effort Codex accepts' }],
    });
    expect(build('cursor', { effort: 'none' })).toEqual({
      command: null,
      errors: [{ field: 'effort', message: 'Choose an effort Cursor accepts' }],
    });
  });

  it('rejects permission skipping for OpenCode, which has no bypass flag', () => {
    expect(build('opencode', { skipPermissions: true })).toEqual({
      command: null,
      errors: [{ field: 'skipPermissions', message: expect.stringMatching(/OpenCode.*permission-skip/) }],
    });
  });

  it('rejects an OpenCode effort without a model, because the variant is written on the model', () => {
    expect(build('opencode', { effort: 'high' })).toEqual({
      command: null,
      errors: [{ field: 'effort', message: 'OpenCode takes an effort only with a model' }],
    });
  });

  it('rejects an OpenCode model that already names a variant, so the effort is chosen in one place', () => {
    expect(build('opencode', { model: 'alibaba-token-plan/glm-5.3#high' }).errors).toEqual([
      { field: 'model', message: 'Use letters, digits and . _ : / - only, starting with a letter or digit, at most 128 characters' },
    ]);
  });

  it('rejects an effort for Kiro CLI, which takes none on its command line', () => {
    expect(build('kiro', { effort: 'high' })).toEqual({
      command: null,
      errors: [{ field: 'effort', message: 'Choose an effort Kiro CLI accepts' }],
    });
  });

  it('rejects an unknown provider', () => {
    expect(build('gemini')).toEqual({ command: null, errors: [{ field: 'provider', message: 'Choose a provider' }] });
  });

  it.each([
    ['provider', { provider: undefined }],
    ['model', { model: null }],
    ['effort', { effort: 5 }],
    ['skipPermissions', { skipPermissions: 'yes' }],
  ])('fails loudly when %s has the wrong type', (field, override) => {
    expect(() => buildLaunchCommand({ provider: 'claude', model: '', effort: '', skipPermissions: false, ...override }))
      .toThrow(new RegExp(`agent preset: ${field}`));
  });
});

describe('parseLaunchCommand', () => {
  it.each([
    ['claude', {}],
    ['claude', { model: 'opus', effort: 'max', skipPermissions: true }],
    ['claude', { effort: 'low' }],
    ['codex', { model: 'gpt-6.1-sol', effort: 'xhigh' }],
    ['codex', { skipPermissions: true }],
    ['cursor', { model: 'cursor-grok-4.6-high-fast', effort: 'xhigh' }],
    ['cursor', { skipPermissions: true }],
    ['muse', { model: 'muse-spark-1.3-contributor', effort: 'high', skipPermissions: true }],
    ['opencode', {}],
    ['opencode', { model: 'openrouter/deepseek/deepseek-v4.1-flash' }],
    ['opencode', { model: 'alibaba-token-plan/glm-5.3', effort: 'high' }],
    ['kiro', { model: 'claude-opus-5.5', skipPermissions: true }],
  ])('reads back what %s %j built', (provider, fields) => {
    const selection = { provider, model: '', effort: '', skipPermissions: false, ...fields };
    expect(parseLaunchCommand(buildLaunchCommand(selection).command)).toEqual(selection);
  });

  it.each([
    ['an alias', 'cc'],
    ['a CLI started without `command`, which the shell may alias', 'claude --model opus'],
    ['a bare CLI name', 'codex'],
    ['an extra flag', 'command claude --model opus --chrome'],
    ['a different flag order', 'command claude --effort high --model opus'],
    ['an unknown effort', 'command claude --effort extreme'],
    ['surrounding spaces', ' command claude '],
    ['a prefix match only', 'command claudette'],
    ['a codex effort in another spelling', 'command codex -c model_reasoning_effort=high'],
  ])('returns null for %s, so the command is shown as custom', (_label, command) => {
    expect(parseLaunchCommand(command)).toBeNull();
  });

  it('fails loudly when the command is not a string', () => {
    expect(() => parseLaunchCommand(undefined)).toThrow(/agent preset: command/);
  });
});

describe('team launch effort', () => {
  it.each(['claude', 'codex', 'cursor', 'agy', 'muse'])('adds and replaces effort for %s while preserving launch options', provider => {
    const fields = { model: 'test-model', skipPermissions: true };
    const bare = build(provider, fields).command;
    const medium = build(provider, { ...fields, effort: 'medium' }).command;
    const high = build(provider, { ...fields, effort: 'high' }).command;
    expect(launchCommandEfforts(bare)).toEqual(AGENT_PRESETS.find(preset => preset.id === provider).efforts);
    expect(launchCommandAtEffort(bare, 'high')).toEqual({ command: high, errors: [] });
    expect(launchCommandAtEffort(medium, 'high')).toEqual({ command: high, errors: [] });
    expect(launchCommandAtEffort(medium, '')).toEqual({ command: medium, errors: [] });
  });

  it('applies a team effort to a saved OpenCode agent as the model variant', () => {
    const saved = 'command opencode mini --model alibaba-token-plan/deepseek-v4.1-flash';
    expect(launchCommandEfforts(saved)).toEqual(['low', 'high']);
    expect(launchCommandAtEffort(saved, 'high')).toEqual({ command: `${saved}#high`, errors: [] });
    expect(launchCommandAtEffort(`${saved}#low`, 'high')).toEqual({ command: `${saved}#high`, errors: [] });
    expect(launchCommandAtEffort(saved, '')).toEqual({ command: saved, errors: [] });
    expect(launchCommandAtEffort('command opencode mini', 'high').command).toBeNull();
  });

  it.each(['claude --extra-flag', 'command agent --model fable', 'command codex'])('rejects an unsupported effort for %s', command => {
    const effort = command.includes('agent') ? 'none' : 'max';
    const result = launchCommandAtEffort(command, effort);
    expect(result.command).toBeNull();
    expect(result.errors).toEqual([{ field: 'effort', message: expect.any(String) }]);
    expect(launchCommandAtEffort(command, '')).toEqual({ command, errors: [] });
  });

  it('lists no efforts for a command that is not a preset', () => {
    expect(launchCommandEfforts('claude --extra-flag')).toEqual([]);
  });

  it('lists Cursor efforts for a saved agent command that has none of its own', () => {
    expect(launchCommandEfforts('command agent --model fable')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(launchCommandAtEffort('command agent --model fable --force --trust', 'high')).toEqual({
      command: 'command agent --model fable --effort high --force --trust',
      errors: [],
    });
  });
});
