import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { firstUseSettings, SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';
import { findAgentProfileById } from '../agent-profiles/index.js';
import { decideEligibility } from '../prompt-suggestions/eligibility.js';
import { createDriverPanes } from '../terminal-driver/pane.js';
import { classifyTerminalExecution } from '../terminal-execution-classifier.js';
import { agentScreen, INCARNATION, LAYOUT_NAMES } from './helpers/driver-screens.js';

// The terminal driver decides when it can submit a command independently of suggestions.
vi.mock('../terminal-driver/stop-detector.js', () => ({}));

const COMMANDS = {
  claude: '2.1.321', codex: 'codex', cursor: 'cursor-agent', agy: 'agy', opencode: 'opencode', muse: 'muse', kiro: 'kiro-cli', aider: 'aider',
};
const allOn = Object.fromEntries(SUGGESTION_PROVIDERS.map(provider => [provider, true]));
const configured = (enabled = {}) => ({
  agentId: '11111111-1111-4111-8111-111111111111', agentRevision: 1, backgroundRevision: 0, settingsRevision: 1, enabled: { ...allOn, ...enabled },
});
const INACTIVE = { state: 'inactive' };
const WAITING = { state: 'waiting' };

/** What the real pane port answers for a screen: the real classifier and input reader over it. */
async function look(screen, {
  command, dead = false, subagentPanes = [], quietSeconds = 0, history = [], styled = screen.rows.join('\n'), ...raw
}) {
  const execution = classifyTerminalExecution({
    paneCurrentCommand: command, paneDead: dead ? '1' : '0', snapshotText: screen.rows.join('\n'), subagentPanes, quietSeconds,
  });
  const panes = createDriverPanes({
    hostOf: () => 'local', monotonic: () => 0,
    runtime: {
      readDriverPane: async () => ({
        incarnationId: INCARNATION, paneId: '%3', capture: `${[...history, ...screen.rows].join('\n')}\n`, historyOmitted: false,
        cursorRow: screen.cursorRow, cursorColumn: screen.cursorColumn, inMode: false, inputDisabled: false, dead,
        foregroundCommand: execution.foregroundCommand, screenRows: screen.rows.length, screenColumns: 80, styledScreen: styled, execution, ...raw,
      }),
      identifyDriverPanes: async () => new Map(),
      typeDriverLiteral: async () => { throw new Error('nothing may be typed'); },
      pressDriverEnter: async () => { throw new Error('nothing may be sent'); },
    },
  });
  return panes.observe('demo-1');
}
const idle = (cli, over = {}) => look(agentScreen(cli), { command: COMMANDS[cli], ...over });
const facts = (observation, over = {}) => ({
  controls: true, remote: false, automated: false, configuration: configured(), observation, ...over,
});
const decide = (observation, over) => decideEligibility(facts(observation, over));
const fixture = path => {
  const rows = readFileSync(new URL(`./fixtures/agent-screens/${path}`, import.meta.url), 'utf8').replace(/\n$/, '').split('\n');
  return { rows, cursorRow: 0, cursorColumn: 0 };
};

describe.each(SUGGESTION_PROVIDERS)('a %s terminal', cli => {
  it('is eligible with an empty input, its placeholder included', async () => {
    const observation = await idle(cli);
    expect(observation.input).toEqual({ kind: 'empty' });
    expect(decide(observation)).toEqual({ state: 'eligible', provider: cli });
  });

  it('waits while a draft stands in the input', async () => {
    const observation = await idle(cli);
    const drafted = await look(agentScreen(cli, { draft: 'Compare the base' }), { command: COMMANDS[cli] });
    expect(drafted.input).toMatchObject({ kind: 'draft', text: 'Compare the base' });
    expect(decide(drafted)).toEqual(WAITING);
    // The draft alone is enough, whatever the screen's status says.
    expect(decide({ ...observation, input: drafted.input })).toEqual(WAITING);
  });

  it('waits in copy mode and with input switched off', async () => {
    expect(decide(await idle(cli, { inMode: true }))).toEqual(WAITING);
    expect(decide(await idle(cli, { inputDisabled: true }))).toEqual(WAITING);
  });

  it('is inactive once its pane is dead', async () => {
    expect(decide(await idle(cli, { dead: true }))).toEqual(INACTIVE);
  });

  it('is inactive when only its own switch is off, and not when only the others are', async () => {
    const observation = await idle(cli);
    expect(decide(observation, { configuration: configured({ [cli]: false }) })).toEqual(INACTIVE);
    const alone = Object.fromEntries(SUGGESTION_PROVIDERS.map(provider => [provider, provider === cli]));
    expect(decide(observation, { configuration: configured(alone) })).toEqual({ state: 'eligible', provider: cli });
  });

  it('follows the switches of the first use', async () => {
    const { enabled } = firstUseSettings();
    expect(decide(await idle(cli), { configuration: configured(enabled) }))
      .toEqual(cli === 'claude' ? INACTIVE : { state: 'eligible', provider: cli });
  });

  it('is inactive when its old screen stands behind a shell or another program', async () => {
    for (const command of ['zsh', 'bash', 'vim', 'node']) {
      // Kiro's own shell integration makes tmux name the shell while Kiro is live at the bottom.
      if (cli === 'kiro' && ['zsh', 'bash'].includes(command)) continue;
      expect(decide(await idle(cli, { command })), command).toEqual(INACTIVE);
    }
  });
});

describe('the other input states', () => {
  it('requires both the idle status and the prompt reason without the driver stop detector', async () => {
    const prompt = await idle('codex');
    expect(decide(prompt)).toEqual({ state: 'eligible', provider: 'codex' });
    expect(decide({ ...prompt, executionStatus: 'running' })).toEqual(WAITING);
    expect(decide({ ...prompt, executionReason: 'agent_marker_stale' })).toEqual(WAITING);
  });

  it('covers every layout an agent is drawn in', () => {
    expect(LAYOUT_NAMES.filter(name => !SUGGESTION_PROVIDERS.includes(name))).toEqual(['codexUnruled']);
  });

  it('is eligible in the Codex layout without rules', async () => {
    expect(decide(await look(agentScreen('codexUnruled'), { command: 'codex' }))).toEqual({ state: 'eligible', provider: 'codex' });
  });

  it('takes the native suggestion of Claude for an empty input, and the same words typed for a draft', async () => {
    const screen = agentScreen('claude', { placeholder: 'run the tests' });
    const styled = screen.rows.map((row, index) => (index === screen.cursorRow ? '\x1b[39m❯\u00a0\x1b[7mr\x1b[0m\x1b[2mun the tests\x1b[0m' : row)).join('\n');
    expect(decide(await look(screen, { command: 'claude', styled }))).toEqual({ state: 'eligible', provider: 'claude' });
    expect(decide(await look(screen, { command: 'claude' }))).toEqual(WAITING);
  });

  it('waits at a draft that has scrolled', async () => {
    const draft = Array.from({ length: 6 }, (_, index) => `part ${index}`);
    const observation = await look(agentScreen('claude', { draft, inputRows: 3 }), { command: 'claude' });
    expect(observation.input.kind).toBe('scrolled');
    expect(decide(observation)).toEqual(WAITING);
  });

  it('waits at an input it cannot read', async () => {
    const observation = await look(agentScreen('claude', { draft: '[Pasted text #1 +40 lines]' }), { command: 'claude' });
    expect(observation.input.kind).toBe('unreadable');
    expect(decide(observation)).toEqual(WAITING);
  });
});

describe('what an agent is doing', () => {
  it.each([
    ['agent/needs-input-trust.txt', 'agent'], ['agy/needs-input-approval.txt', 'agy'], ['claude/needs-input-permission.txt', 'claude'],
    ['codex/needs-input-approval.txt', 'codex'], ['kiro/needs-input-permission.txt', 'kiro-cli'], ['kiro/needs-input-permission.txt', 'zsh'],
    ['muse/needs-input-trust.txt', 'muse'], ['opencode/needs-input-permission.txt', 'opencode'],
  ])('waits at the approval in %s (%s)', async (path, command) => {
    const observation = await look(fixture(path), { command });
    expect(observation.needsInput).toBe(true);
    expect(decide(observation)).toEqual(WAITING);
    // No other fact has to give the approval away.
    expect(decide({ ...await idle('codex'), needsInput: true })).toEqual(WAITING);
  });

  it('waits at a question of Aider', async () => {
    const screen = { rows: ['Add files to the chat? (Y)es/(N)o [Yes]:'], cursorRow: 0, cursorColumn: 40 };
    const observation = await look(screen, { command: 'aider' });
    expect(observation.needsInput).toBe(true);
    expect(decide(observation)).toEqual(WAITING);
  });

  it.each(['claude', 'codex', 'muse'])('waits while %s works, also when its marker has gone stale', async cli => {
    const working = agentScreen(cli, { working: true });
    expect(decide(await look(working, { command: COMMANDS[cli] }))).toEqual(WAITING);
    const stale = await look(working, { command: COMMANDS[cli], quietSeconds: 60 });
    expect(stale).toMatchObject({ executionStatus: 'idle', executionReason: 'agent_marker_stale' });
    expect(decide(stale)).toEqual(WAITING);
  });

  it('waits while a sub-agent works in a pane of its own', async () => {
    const subagentPanes = [{ paneCurrentCommand: 'claude', paneDead: '0', snapshotText: agentScreen('claude', { working: true }).rows.join('\n') }];
    const observation = await idle('claude', { subagentPanes });
    expect(observation.backgroundAgents).toBe(1);
    expect(decide(observation)).toEqual(WAITING);
  });

  it('does not wait for background shells, which can run for days', async () => {
    const observation = { ...await idle('claude'), executionStatus: 'running', executionReason: 'agent_background_shells', backgroundShells: 2 };
    expect(decide(observation)).toEqual({ state: 'eligible', provider: 'claude' });
    expect(decide({ ...observation, backgroundAgents: 1 })).toEqual(WAITING);
  });

  it('waits when the status is unknown', async () => {
    expect(decide({ ...await idle('codex'), executionStatus: 'unknown', executionReason: 'missing_reading' })).toEqual(WAITING);
  });
});

describe('who runs in the pane', () => {
  it('knows Aider by its Python process and Kiro behind its shell integration', async () => {
    for (const command of ['Python', 'python3.12']) {
      expect(decide(await idle('aider', { command })), command).toEqual({ state: 'eligible', provider: 'aider' });
    }
    for (const command of ['zsh', 'bash']) {
      expect(decide(await idle('kiro', { command })), command).toEqual({ state: 'eligible', provider: 'kiro' });
    }
  });

  it('is inactive at a shell prompt, also below the old screen of an agent', async () => {
    const prompt = 'dev@example ~/work/demo %';
    const bare = { rows: ['', prompt], cursorRow: 1, cursorColumn: prompt.length + 1 };
    expect(decide(await look(bare, { command: 'zsh' }))).toEqual(INACTIVE);
    for (const cli of SUGGESTION_PROVIDERS) {
      const { rows } = agentScreen(cli);
      const left = { rows: [...rows.slice(1), prompt], cursorRow: rows.length - 1, cursorColumn: prompt.length + 1 };
      expect(decide(await look(left, { command: 'zsh' })), cli).toEqual(INACTIVE);
    }
  });

  it('is inactive when the command names another agent than the screen shows, or none is known', async () => {
    const observation = await idle('codex');
    expect(decide({ ...observation, foregroundCommand: 'claude' })).toEqual(INACTIVE);
    expect(decide({ ...observation, foregroundCommand: null })).toEqual(INACTIVE);
    expect(decide({ ...observation, agentCli: null })).toEqual(INACTIVE);
  });

  it('is inactive for every known agent without a suggestion switch', async () => {
    const known = readdirSync(new URL('../agent-profiles/', import.meta.url))
      .map(file => findAgentProfileById(file.replace(/\.js$/, ''))?.id).filter(Boolean);
    expect(known).toEqual(expect.arrayContaining(SUGGESTION_PROVIDERS));
    const unswitched = known.filter(id => !SUGGESTION_PROVIDERS.includes(id));
    expect(unswitched).not.toEqual([]);
    const observation = await idle('codex');
    for (const agentCli of unswitched) {
      expect(decide({ ...observation, foregroundCommand: 'node', agentCli }), agentCli).toEqual(INACTIVE);
    }
  });

  it('is withheld when the pane has no instance identity to bind to', async () => {
    expect(decide(await idle('codex', { incarnationId: null }))).toEqual({ state: 'withheld', reason: 'unbound_session' });
  });
});

describe('who may ask', () => {
  it.each([
    ['an observer', { controls: false }],
    ['a workflow or driver in control', { automated: true }],
    ['no advisor', { configuration: null }],
    ['a terminal that is gone', { observation: null }],
  ])('is inactive for %s', async (_name, over) => {
    expect(decide(await idle('codex'), over)).toEqual(INACTIVE);
  });

  it('is withheld on a remote terminal, which has no evidence yet', () => {
    expect(decide(null, { remote: true })).toEqual({ state: 'withheld', reason: 'unbound_session' });
  });

  it('says nothing on a remote terminal nobody may ask for', () => {
    const allOff = Object.fromEntries(SUGGESTION_PROVIDERS.map(provider => [provider, false]));
    for (const over of [{ controls: false }, { automated: true }, { configuration: null }, { configuration: configured(allOff) }]) {
      expect(decide(null, { remote: true, ...over })).toEqual(INACTIVE);
    }
  });
});

describe('malformed facts are refused by name', () => {
  it.each([undefined, null, 'facts', []])('the facts as %j', value => {
    expect(() => decideEligibility(value)).toThrow(/^suggestion eligibility field facts/);
  });

  it.each([
    ['controls', undefined], ['controls', 'yes'], ['remote', null], ['automated', 1],
    ['configuration', undefined], ['configuration', 'none'], ['observation', undefined], ['observation', 'idle'],
  ])('%s as %j', async (field, value) => {
    const given = facts(await idle('codex'), { [field]: value });
    expect(() => decideEligibility(given)).toThrow(`suggestion eligibility field ${field}`);
  });

  it.each([
    ['agentId', 'secret-agent'], ['agentRevision', 0], ['backgroundRevision', -1], ['settingsRevision', 1.5],
    ['enabled', null], ['enabled.kiro', 'yes'], ['enabled.kiro', undefined],
  ])('configuration.%s as %j', async (path, value) => {
    const configuration = configured();
    const [field, key] = path.split('.');
    if (key) configuration[field][key] = value; else configuration[field] = value;
    // Refused also where the answer would not depend on it.
    for (const over of [{}, { controls: false }]) {
      const given = facts(await idle('codex'), { configuration, ...over });
      expect(() => decideEligibility(given)).toThrow(path);
    }
  });

  it.each([
    ['incarnationId', 'secret-value'], ['paneId', '3'], ['dead', undefined], ['inMode', 1], ['inputDisabled', null],
    ['foregroundCommand', ''], ['foregroundCommand', undefined], ['agentCli', 'secret-value'], ['agentCli', undefined],
    ['executionStatus', 'secret-value'], ['executionReason', ''], ['needsInput', 'no'], ['backgroundAgents', -1],
    ['backgroundShells', undefined], ['input', undefined], ['input', null], ['input', { kind: 'secret-value' }],
  ])('observation.%s as %j', async (field, value) => {
    const observation = { ...await idle('codex'), [field]: value };
    for (const over of [{}, { controls: false }]) {
      let error;
      try { decide(observation, over); } catch (caught) { error = caught; }
      expect(error?.message).toContain(`suggestion eligibility field observation.${field}`);
      expect(error.message).not.toContain('secret-value');
    }
  });
});
