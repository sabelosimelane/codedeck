import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backgroundKey, settingsKey, SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';
import { createAgentStore } from '../pipelines/agent-store.js';
import { createAdvisorResolver } from '../prompt-suggestions/advisor-resolver.js';
import { createSuggestionSettingsStore, SuggestionRecordError } from '../prompt-suggestions/settings-store.js';

const RUNTIME_ENV = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
];
const CLAUDE_ISOLATION = [
  '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands',
  '--no-session-persistence', '--setting-sources', '', '--settings', '{"disableAllHooks":true}',
];
const CODEX_START = [
  'exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check',
  '--sandbox', 'read-only', '--json',
];
const CODEX_ISOLATION = [
  '-c', 'features.shell_tool=false', '-c', 'web_search="disabled"', '-',
  ...['apps', 'plugins', 'hooks', 'memories', 'image_generation', 'goals', 'unified_exec', 'browser_use',
    'computer_use', 'tool_suggest', 'multi_agent'].flatMap(name => ['-c', `features.${name}=false`]),
  '-c', 'skills.include_instructions=false',
];

let directory;
let bin;
let marker;
let db;
let agents;
let settings;
let resolver;

/** A real program that would leave the marker behind if anything ever started it. */
function program(name, folder = bin) {
  const file = join(folder, name);
  writeFileSync(file, `#!/bin/sh\necho started > '${marker}'\n`);
  chmodSync(file, 0o755);
  return file;
}

function select(agent) {
  const current = settings.settings();
  return settings.saveSettings({
    ...current,
    agentId: agent.id,
    // All off, so that an agent that still needs setup can be the selection.
    enabled: Object.fromEntries(SUGGESTION_PROVIDERS.map(provider => [provider, false])),
  });
}

function saved(launchCommand, name = 'Advisor') {
  const agent = agents.create({ name, launchCommand, resetCommand: '/clear' });
  select(agent);
  return agent;
}

function explicit(agent, executable, args = []) {
  return settings.saveBackground(agent.id, {
    agentId: agent.id, agentRevision: agent.revision, revision: settings.background(agent.id).revision,
    mode: 'explicit', executable, args,
  });
}

const resolverWith = environment => createAdvisorResolver({ agentStore: agents, settingsStore: settings, environment });

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'suggestion-resolver-')));
  bin = join(directory, 'bin');
  mkdirSync(bin);
  marker = join(directory, 'started');
  db = new Database(join(directory, 'config.sqlite'));
  db.exec('CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  agents = createAgentStore(db);
  settings = createSuggestionSettingsStore(db, { agentStore: agents });
  resolver = resolverWith({ PATH: bin });
});

afterEach(() => {
  const started = existsSync(marker);
  db.close();
  rmSync(directory, { recursive: true, force: true });
  expect(started, 'resolving must start no program').toBe(false);
});

describe('selection', () => {
  it('is inactive while no advisor is selected', () => {
    program('claude');
    expect(resolver.resolve()).toEqual({ status: 'inactive' });
  });

  it('reports a removed agent and takes no other one, not even one with the same name', () => {
    program('claude');
    const agent = saved('command claude --model opus');
    agents.remove(agent.id);
    agents.create({ name: 'Advisor', launchCommand: 'command claude', resetCommand: '/clear' });

    expect(resolver.resolve()).toEqual({
      status: 'failed', reason: 'agent_unavailable',
      message: 'Select another saved agent. This agent was removed.',
    });
  });

  it('reads the selection, the agent and its command again on every call', () => {
    const claude = program('claude');
    const codex = program('codex');
    const first = saved('command claude --model opus');
    expect(resolver.resolve().invocation).toMatchObject({ agentId: first.id, command: claude, settingsRevision: 1 });

    agents.update(first.id, {
      name: 'Advisor', launchCommand: 'command claude --model sonnet', resetCommand: '/clear', revision: 1,
    });
    const changed = resolver.resolve().invocation;
    expect(changed).toMatchObject({ agentRevision: 2, settingsRevision: 1 });
    expect(changed.args).toContain('sonnet');

    const second = saved('command codex', 'Second');
    expect(resolver.resolve().invocation).toMatchObject({ agentId: second.id, command: codex, settingsRevision: 2 });
  });
});

describe('recognized presets', () => {
  it('derives the text-only Claude command with the saved model alias', () => {
    const command = program('claude');
    const agent = saved('command claude --model opus --dangerously-skip-permissions');

    expect(resolver.resolve()).toEqual({
      status: 'ready',
      invocation: {
        agentId: agent.id, agentRevision: 1, backgroundRevision: 0, settingsRevision: 1,
        mode: 'auto', provider: 'claude', command,
        args: ['--print', '--output-format', 'json', '--model', 'opus', ...CLAUDE_ISOLATION],
        envNames: [...RUNTIME_ENV, 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
          'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN'],
        output: 'json-result', isolation: 'provider',
      },
    });
  });

  it('derives the read-only Codex command with the saved model', () => {
    const command = program('codex');
    const agent = saved('command codex --model example-model --dangerously-bypass-approvals-and-sandbox');

    expect(resolver.resolve()).toEqual({
      status: 'ready',
      invocation: {
        agentId: agent.id, agentRevision: 1, backgroundRevision: 0, settingsRevision: 1,
        mode: 'auto', provider: 'codex', command,
        args: [...CODEX_START, '--model', 'example-model', ...CODEX_ISOLATION],
        envNames: [...RUNTIME_ENV, 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'CODEX_HOME'],
        output: 'codex-jsonl', isolation: 'provider',
      },
    });
  });

  it.each([
    ['claude', ['--print', '--output-format', 'json', ...CLAUDE_ISOLATION]],
    ['codex', [...CODEX_START, ...CODEX_ISOLATION]],
  ])('leaves the model of %s to the CLI default when none is saved', (name, args) => {
    program(name);
    saved(`command ${name}`);
    expect(resolver.resolve().invocation.args).toEqual(args);
  });

  it('gives an invocation nobody can change, and a new one each time', () => {
    program('claude');
    saved('command claude');
    const { invocation } = resolver.resolve();
    expect([invocation, invocation.args, invocation.envNames].every(Object.isFrozen)).toBe(true);
    expect(resolver.resolve().invocation).toEqual(invocation);
  });

  it('refuses a stored preset with an effort as a damaged record, never as a command', () => {
    program('claude');
    const agent = saved('command claude --model opus');
    db.prepare('UPDATE pipeline_agents SET launch_command = ? WHERE id = ?')
      .run('command claude --model opus --effort high', agent.id);
    expect(() => resolver.resolve()).toThrow(`pipeline_agents row ${agent.id} field launch_command`);
  });

  it.each([
    ['cursor', 'agent', 'command agent --model example-model'],
    ['agy', 'agy', 'command agy --model example-model'],
    ['muse', 'muse', 'command muse --model example-model'],
    ['opencode', 'opencode', 'command opencode mini --model example/model'],
  ])('asks for setup when %s has no verified background path', (_provider, name, launchCommand) => {
    program(name);
    program('claude');
    program('codex');
    saved(launchCommand);
    expect(resolver.resolve()).toEqual({
      status: 'failed', reason: 'setup_required', message: 'Set a background command for this provider.',
    });
  });

  it.each([
    ['is absent', () => {}],
    ['is not executable', () => chmodSync(program('claude'), 0o644)],
    ['is a folder', () => mkdirSync(join(bin, 'claude'))],
  ])('fails when the CLI %s, although another one is there', (_case, arrange) => {
    program('codex');
    arrange();
    saved('command claude');
    expect(resolver.resolve()).toEqual({
      status: 'failed', reason: 'agent_unavailable',
      message: 'Claude Code was not found on this computer. Install it or set a background command.',
    });
  });

  it('takes the first usable file of the absolute PATH entries only', () => {
    const later = join(directory, 'later');
    mkdirSync(later);
    chmodSync(program('claude'), 0o644);
    const command = program('claude', later);
    saved('command claude');

    const original = process.cwd();
    try {
      process.chdir(later);
      expect(resolverWith({ PATH: ['', '.', 'later'].join(':') }).resolve())
        .toMatchObject({ status: 'failed', reason: 'agent_unavailable' });
    } finally {
      process.chdir(original);
    }
    expect(resolverWith({ PATH: ['.', bin, later].join(':') }).resolve().invocation.command).toBe(command);
    expect(resolverWith({}).resolve()).toMatchObject({ status: 'failed', reason: 'agent_unavailable' });
  });
});

describe('custom definitions', () => {
  it.each([
    ['a shell alias', () => 'claude --model opus'],
    ['a custom launcher that would start work', () => `${program('start-work')} --go`],
    ['a preset with something added', () => `command claude --model opus; ${program('start-work')}`],
  ])('asks for setup for %s and starts nothing', (_case, launchCommand) => {
    program('claude');
    saved(launchCommand());
    expect(resolver.resolve()).toEqual({
      status: 'failed', reason: 'setup_required', message: 'Set a background command for this custom agent.',
    });
  });
});

describe('explicit configuration', () => {
  it.each([
    ['a custom agent', 'start-work --go'],
    ['a recognized preset', 'command claude --model opus'],
  ])('uses the literal command of %s', (_case, launchCommand) => {
    program('claude');
    const executable = program('advise me');
    const agent = saved(launchCommand);
    const args = ['--model', '{model}', '$(touch started)', 'two words', '*'];
    explicit(agent, executable, args);

    expect(resolver.resolve()).toEqual({
      status: 'ready',
      invocation: {
        agentId: agent.id, agentRevision: 1, backgroundRevision: 1, settingsRevision: 1,
        mode: 'explicit', provider: null, command: executable, args,
        envNames: ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
          'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'],
        output: 'json', isolation: 'sandbox',
      },
    });
    const { invocation } = resolver.resolve();
    expect([invocation, invocation.args, invocation.envNames].every(Object.isFrozen)).toBe(true);
  });

  it('asks for a review after the agent was renamed, and never uses the preset instead', () => {
    program('claude');
    const agent = saved('command claude');
    explicit(agent, program('advise'));
    agents.update(agent.id, {
      name: 'Renamed', launchCommand: 'command claude', resetCommand: '/clear', revision: 1,
    });

    expect(resolver.resolve()).toEqual({
      status: 'failed', reason: 'setup_required',
      message: 'This agent changed. Review and save its background command.',
    });
  });

  it.each([
    ['gone', file => rmSync(file)],
    ['no longer executable', file => chmodSync(file, 0o644)],
  ])('fails when the executable is %s since it was saved, and never uses the preset', (_case, change) => {
    program('claude');
    const executable = program('advise');
    explicit(saved('command claude'), executable);
    change(executable);

    expect(resolver.resolve()).toEqual({
      status: 'failed', reason: 'agent_unavailable',
      message: 'The background command of this agent cannot be run. Review its executable.',
    });
  });
});

describe('faults', () => {
  it('throws for damaged settings', () => {
    db.prepare('INSERT INTO configs (key, value) VALUES (?, ?)').run(settingsKey, '{"revision":1}');
    expect(() => resolver.resolve()).toThrow(SuggestionRecordError);
  });

  it('throws for a damaged background command', () => {
    program('claude');
    const agent = saved('command claude');
    db.prepare('INSERT INTO configs (key, value) VALUES (?, ?)').run(backgroundKey(agent.id), 'not json');
    expect(() => resolver.resolve()).toThrow(SuggestionRecordError);
  });

  it('throws when an executable cannot be checked', () => {
    program('claude');
    saved('command claude');
    const broken = createAdvisorResolver({
      agentStore: agents, settingsStore: settings, environment: { PATH: bin },
      checkExecutable: () => { throw new Error('disk fault'); },
    });
    expect(() => broken.resolve()).toThrow('disk fault');
  });

  it.each([
    ['agentStore', { agentStore: null }],
    ['settingsStore', { settingsStore: {} }],
    ['environment', { environment: undefined }],
    ['environment.PATH', { environment: { PATH: 7 } }],
    ['checkExecutable', { checkExecutable: null }],
  ])('refuses to be made without a valid %s', (field, override) => {
    expect(() => createAdvisorResolver({
      agentStore: agents, settingsStore: settings, environment: { PATH: bin }, ...override,
    })).toThrow(`advisor resolver: ${field} `);
  });
});
