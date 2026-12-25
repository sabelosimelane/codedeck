import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createAgentStore } from '../pipelines/agent-store.js';
import { createWorkflowStore } from '../pipelines/workflow-store.js';
import { createSettingsStore } from '../pipelines/settings-store.js';
import { createTeamStore } from '../pipelines/library-store.js';
import { readFileSync } from 'node:fs';
import { WORKFLOW_TEMPLATES, PREVIOUS_BUG_FIX_PROMPTS } from '../../shared/workflow-templates.mjs';

const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };

// The built-in prompts as they were before agents owned the test environment, and the older ones that led to them.
const STOCK_BEFORE_OWNER_CHECKS = JSON.parse(readFileSync(new URL('./fixtures/stock-prompts-before-owner-checks.json', import.meta.url), 'utf8'));

const STOCK_BEFORE_TEST_GAP_REPAIR = JSON.parse(readFileSync(new URL('./fixtures/stock-prompts-before-test-gap-repair.json', import.meta.url), 'utf8'));

const AGENT_UUID ='c410a1b2-3456-4789-8abc-def012345678';
const FALLBACK_UUID = 'c410a1b2-3456-4789-8abc-def012345679';
const databases = [];

function setup() {
  const db = new Database(':memory:');
  databases.push(db);
  return {
    db,
    agents: createAgentStore(db),
    workflows: createWorkflowStore(db),
    settings: createSettingsStore(db),
  };
}

afterEach(() => {
  databases.splice(0).forEach(db => db.close());
});

const validAgent = {
  name: 'codex-sol-high',
  launchCommand: 'codex --model gpt-5',
  resetCommand: '/clear',
};

function node() {
  return {
    name: 'Develop',
    role: 'Developer',
    prompt: 'Implement {input}',
    repeat: { mode: 'once' },
    readOnly: false,
    approval: false,
  };
}

describe('team role fallback persistence', () => {
  const member = { role: 'Developer', agentId: AGENT_UUID };
  const body = { name: 'Daily', members: [member] };

  it('hydrates effort overrides, preserves legacy omission by role, and clears explicitly', () => {
    const { db } = setup();
    const teams = createTeamStore(db);
    const staffed = { ...member, effort: 'high', fallbackAgentId: FALLBACK_UUID, fallbackEffort: 'medium' };
    const created = teams.create({ ...body, members: [staffed] });
    expect(createTeamStore(db).get(created.id).members).toEqual([staffed]);
    const legacy = teams.update(created.id, { ...body, revision: 1, members: [{ ...member, role: ' developer ' }] });
    expect(legacy.members).toEqual([{ ...staffed, role: 'developer' }]);
    const cleared = teams.update(created.id, { ...body, revision: 2, members: [{ ...member, effort: null, fallbackAgentId: null }] });
    expect(cleared.members).toEqual([member]);
    db.prepare('UPDATE pipeline_teams SET body = ? WHERE id = ?').run(JSON.stringify({ ...body, members: [{ ...member, effort: null }] }), created.id);
    expect(() => teams.get(created.id)).toThrow(new RegExp('pipeline_teams row ' + created.id + ' field body.*effort'));
  });

  it('persists and hydrates a fallback, preserves legacy omission by role and clears with null', () => {
    const { db } = setup();
    const teams = createTeamStore(db);
    const created = teams.create({ ...body, members: [{ ...member, fallbackAgentId: FALLBACK_UUID }] });
    expect(createTeamStore(db).get(created.id).members).toEqual([{ ...member, fallbackAgentId: FALLBACK_UUID }]);
    const edited = teams.update(created.id, { ...body, revision: 1, members: [{ ...member, role: ' developer ' }] });
    expect(edited.members).toEqual([{ ...member, role: 'developer', fallbackAgentId: FALLBACK_UUID }]);
    expect(teams.update(created.id, { ...body, revision: 2, members: [{ ...member, fallbackAgentId: null }] }).members).toEqual([member]);
  });

  it('rejects a merged self fallback before storing the new primary', () => {
    const { db } = setup();
    const teams = createTeamStore(db);
    const created = teams.create({ ...body, members: [{ ...member, fallbackAgentId: FALLBACK_UUID }] });
    expect(() => teams.update(created.id, { ...body, revision: 1, members: [{ ...member, agentId: FALLBACK_UUID }] })).toThrow(/members\[0\]\.fallbackAgentId/);
    expect(teams.get(created.id)).toEqual(created);
  });

  it.each(['secret', null])('accepts an old row and identifies invalid persisted fallback data %j', invalidFallback => {
    const { db } = setup();
    const teams = createTeamStore(db);
    const created = teams.create(body);
    expect(teams.get(created.id).members).toEqual([member]);
    db.prepare('UPDATE pipeline_teams SET body = ? WHERE id = ?').run(JSON.stringify({ ...body, members: [{ ...member, fallbackAgentId: invalidFallback }] }), created.id);
    expect(() => teams.get(created.id)).toThrow(`pipeline_teams row ${created.id} field body.members[0].fallbackAgentId: Choose an existing agent`);
  });
});

describe('pipeline agent store', () => {
  it('fails loudly when a persisted preset command carries effort', () => {
    const { db, agents } = setup();
    const created = agents.create(validAgent);
    db.prepare('UPDATE pipeline_agents SET launch_command = ? WHERE id = ?')
      .run('command codex --model gpt-6-sol -c model_reasoning_effort="high"', created.id);
    expect(() => agents.get(created.id)).toThrow(new RegExp(`pipeline_agents row ${created.id} field launch_command`));
  });
  it.each([
    ['command agent --force', 'command agent --force --trust'],
    ['command agent --model auto --force', 'command agent --model auto --force --trust'],
    ['command agent --model auto', 'command agent --model auto'],
    ['command agent --mode ask --force', 'command agent --mode ask --force'],
    ['command agent --model auto --force --trust', 'command agent --model auto --force --trust'],
  ])('reads stored Cursor command %s as %s', (stored, expected) => {
    const { agents, db } = setup();
    const { id } = agents.create(validAgent);
    db.prepare('UPDATE pipeline_agents SET launch_command = ? WHERE id = ?').run(stored, id);
    expect(agents.get(id).launchCommand).toBe(expected);
  });

  it('creates an agent with a UUID, revision 1 and timestamps', () => {
    const { agents } = setup();
    const created = agents.create(validAgent);
    expect(created).toMatchObject({
      name: 'codex-sol-high',
      launchCommand: 'codex --model gpt-5',
      resetCommand: '/clear',
      revision: 1,
    });
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(created.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(created.updatedAt).toBe(created.createdAt);
    expect(agents.get(created.id)).toEqual(created);
  });

  it('trims the name on write', () => {
    const { agents } = setup();
    expect(agents.create({ ...validAgent, name: '  haiku  ' }).name).toBe('haiku');
  });

  it('lists agents ordered by name case-insensitively', () => {
    const { agents } = setup();
    agents.create({ ...validAgent, name: 'Zebra' });
    agents.create({ ...validAgent, name: 'alpha' });
    expect(agents.list().map(a => a.name)).toEqual(['alpha', 'Zebra']);
  });

  it('updates an agent when the revision matches and increments revision', () => {
    const { agents } = setup();
    const created = agents.create(validAgent);
    const updated = agents.update(created.id, {
      name: 'renamed',
      launchCommand: 'codex --model gpt-6',
      resetCommand: '/reset',
      revision: 1,
    });
    expect(updated).toMatchObject({
      id: created.id,
      name: 'renamed',
      launchCommand: 'codex --model gpt-6',
      resetCommand: '/reset',
      revision: 2,
      createdAt: created.createdAt,
    });
    expect(updated.updatedAt >= created.updatedAt).toBe(true);
  });

  it('throws a revision conflict when the revision is stale', () => {
    const { agents } = setup();
    const created = agents.create(validAgent);
    agents.update(created.id, { ...validAgent, name: 'once', revision: 1 });
    expect(() => agents.update(created.id, { ...validAgent, name: 'twice', revision: 1 }))
      .toThrow(/revision/i);
  });

  it('rejects a second agent with the same name case-insensitively', () => {
    const { agents } = setup();
    agents.create(validAgent);
    expect(() => agents.create({ ...validAgent, name: 'CODEX-SOL-HIGH' }))
      .toThrow(/name/i);
  });

  it('rejects renaming onto another agent case-insensitively', () => {
    const { agents } = setup();
    agents.create(validAgent);
    const other = agents.create({ ...validAgent, name: 'other' });
    expect(() => agents.update(other.id, {
      ...validAgent,
      name: 'Codex-Sol-High',
      revision: 1,
    })).toThrow(/name/i);
  });

  it('allows an update that keeps the same name with different casing', () => {
    const { agents } = setup();
    const created = agents.create(validAgent);
    expect(agents.update(created.id, {
      ...validAgent,
      name: 'CODEX-SOL-HIGH',
      revision: 1,
    }).name).toBe('CODEX-SOL-HIGH');
  });

  it('removes an agent and returns null for a missing id', () => {
    const { agents } = setup();
    const created = agents.create(validAgent);
    agents.remove(created.id);
    expect(agents.get(created.id)).toBeNull();
    expect(() => agents.remove(created.id)).not.toThrow();
  });

  it('rejects invalid create and update bodies', () => {
    const { agents } = setup();
    expect(() => agents.create({ ...validAgent, name: '' })).toThrow();
    const created = agents.create(validAgent);
    expect(() => agents.update(created.id, {
      ...validAgent,
      launchCommand: '',
      revision: 1,
    })).toThrow();
  });

  it('throws naming table, row and field when a persisted field is corrupt', () => {
    const { db, agents } = setup();
    const created = agents.create(validAgent);
    db.prepare('UPDATE pipeline_agents SET name = ? WHERE id = ?').run('', created.id);
    expect(() => agents.get(created.id)).toThrow(
      new RegExp(`pipeline_agents.*${created.id}.*name`, 'i'),
    );
  });

  it.each([
    ['launch_command', ''],
    ['reset_command', ''],
    ['revision', 0],
    ['created_at', 'yesterday'],
    ['updated_at', ''],
  ])('throws naming table/row/field for corrupt %s', (column, value) => {
    const { db, agents } = setup();
    const created = agents.create(validAgent);
    db.prepare(`UPDATE pipeline_agents SET ${column} = ? WHERE id = ?`).run(value, created.id);
    expect(() => agents.get(created.id)).toThrow(
      new RegExp(`pipeline_agents.*${created.id}`, 'i'),
    );
  });
});

describe('pipeline workflow store', () => {
  it('round trips node flags, upgrades old nodes, and rejects corrupt flags', () => {
    const { db, agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = workflows.create({ name: 'Review', agentsDecide: false, nodes: [{ ...node(agent.id), readOnly: true, approval: true }] });
    expect(workflows.get(created.id).nodes[0]).toMatchObject({ readOnly: true, approval: true });
    db.prepare('UPDATE pipeline_workflows SET nodes = json_remove(nodes, ?, ?) WHERE id = ?').run('$[0].readOnly', '$[0].approval', created.id);
    expect(createWorkflowStore(db).get(created.id).nodes[0]).toMatchObject({ readOnly: false, approval: false });
    db.prepare('UPDATE pipeline_workflows SET nodes = json_set(nodes, ?, ?) WHERE id = ?').run('$[0].approval', 'wrong', created.id);
    expect(() => workflows.get(created.id)).toThrow(/nodes/);
  });
  it('creates a workflow with nodes, revision 1 and timestamps', () => {
    const { agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = workflows.create({
      name: 'Feature', agentsDecide: false,
      nodes: [node(agent.id)],
    });
    expect(created).toMatchObject({
      name: 'Feature',
      revision: 1,
      nodes: [node(agent.id)],
    });
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(workflows.get(created.id)).toEqual(created);
  });

  it('lists workflows ordered by name case-insensitively', () => {
    const { agents, workflows } = setup();
    const agent = agents.create(validAgent);
    workflows.create({ name: 'Zebra', agentsDecide: false, nodes: [node(agent.id)] });
    workflows.create({ name: 'alpha', agentsDecide: false, nodes: [{ ...node(agent.id), name: 'A' }] });
    expect(workflows.list().map(w => w.name)).toEqual(['alpha', 'Zebra']);
  });

  it('updates a workflow when the revision matches', () => {
    const { agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = workflows.create({ name: 'Feature', agentsDecide: false, nodes: [node(agent.id)] });
    const updated = workflows.update(created.id, {
      name: 'Feature v2', agentsDecide: false,
      nodes: [{ ...node(agent.id), name: 'Ship', prompt: 'Ship it' }],
      revision: 1,
    });
    expect(updated).toMatchObject({
      name: 'Feature v2',
      revision: 2,
      nodes: [{ ...node(agent.id), name: 'Ship', prompt: 'Ship it' }],
    });
  });

  it('throws a revision conflict when the revision is stale', () => {
    const { agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = workflows.create({ name: 'Feature', agentsDecide: false, nodes: [node(agent.id)] });
    workflows.update(created.id, { name: 'once', agentsDecide: false, nodes: [node(agent.id)], revision: 1 });
    expect(() => workflows.update(created.id, {
      name: 'twice', agentsDecide: false,
      nodes: [node(agent.id)],
      revision: 1,
    })).toThrow(/revision/i);
  });

  it('rejects duplicate workflow names case-insensitively', () => {
    const { agents, workflows } = setup();
    const agent = agents.create(validAgent);
    workflows.create({ name: 'Feature', agentsDecide: false, nodes: [node(agent.id)] });
    expect(() => workflows.create({
      name: 'feature', agentsDecide: false,
      nodes: [{ ...node(agent.id), name: 'Other' }],
    })).toThrow(/name/i);
  });

  it('removes a workflow', () => {
    const { agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = workflows.create({ name: 'Feature', agentsDecide: false, nodes: [node(agent.id)] });
    workflows.remove(created.id);
    expect(workflows.get(created.id)).toBeNull();
  });

  it('rejects invalid nodes on write', () => {
    const { agents, workflows } = setup();
    const agent = agents.create(validAgent);
    expect(() => workflows.create({ name: 'Feature', agentsDecide: false, nodes: [] })).toThrow();
    expect(() => workflows.create({
      name: 'Feature', agentsDecide: false,
      nodes: [{ ...node(agent.id), agentId: 'not-a-uuid' }],
    })).toThrow();
  });

  it('keeps who decides, and changes it on update', () => {
    const { agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = workflows.create({ name: 'Feature', agentsDecide: true, nodes: [node(agent.id)] });
    expect(created.agentsDecide).toBe(true);
    expect(workflows.get(created.id).agentsDecide).toBe(true);
    const updated = workflows.update(created.id, { name: 'Feature', agentsDecide: false, nodes: [node(agent.id)], revision: 1 });
    expect(updated.agentsDecide).toBe(false);
    expect(workflows.list().map(workflow => workflow.agentsDecide)).toEqual([false]);
  });

  it('stores a loop back under the name of the node it returns to', () => {
    const { agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = workflows.create({
      name: 'Feature',
      agentsDecide: false,
      nodes: [
        node(agent.id),
        { ...node(agent.id), name: 'Test', repeat: { mode: 'loop_back', to: ' develop ', max: 20 } },
      ],
    });
    expect(created.nodes[1].repeat).toEqual({ mode: 'loop_back', to: 'Develop', max: 20 });
    expect(workflows.get(created.id).nodes[1].repeat).toEqual({ mode: 'loop_back', to: 'Develop', max: 20 });
  });

  it('keeps a loop\'s rounds per phase', () => {
    const { agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = workflows.create({
      name: 'Feature',
      agentsDecide: false,
      nodes: [node(agent.id), { ...node(agent.id), name: 'Test', repeat: { mode: 'loop_back', to: 'Develop', max: 20, roundsPerPhase: 3 } }],
    });
    expect(workflows.get(created.id).nodes[1].repeat).toEqual({ mode: 'loop_back', to: 'Develop', max: 20, roundsPerPhase: 3 });
  });

  it('persists loop overrides and rejects invalid overrides', () => {
    const { agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const save = roundOverrides => workflows.create({
      name: 'Configurable', agentsDecide: false,
      nodes: [node(agent.id), { ...node(agent.id), name: 'Test', repeat: { mode: 'loop_back', to: 'Develop', max: 20, roundOverrides } }],
    });
    expect(() => save({ roundsPerPhase: 3 })).toThrow(/roundOverrides.roundsPerPhase/);
    expect(() => save({ noProgressRounds: 1 })).toThrow(/roundOverrides.noProgressRounds/);
    const created = save({ noProgressRounds: 4 });
    expect(workflows.get(created.id).nodes[1].repeat.roundOverrides).toEqual({ noProgressRounds: 4 });
  });

  it('adds the column to a database created before it; those workflows left decisions to the owner', () => {
    const db = new Database(':memory:');
    databases.push(db);
    db.exec(`
      CREATE TABLE pipeline_workflows (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, nodes TEXT NOT NULL,
        revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
    `);
    const id = 'd5207c2e-0000-4000-8000-000000000001';
    db.prepare('INSERT INTO pipeline_workflows VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, 'Feature', JSON.stringify([node()]), 3, '2026-11-13T10:00:00.000Z', '2026-11-13T10:00:00.000Z');
    const workflows = createWorkflowStore(db);
    expect(workflows.get(id)).toMatchObject({ name: 'Feature', revision: 3, agentsDecide: false, progressFile: null });
    // Constructing the store again finds the column already there.
    expect(createWorkflowStore(db).get(id).agentsDecide).toBe(false);
  });

  it.each([2, -1, null, 'true'])('throws naming table/row/field when the stored agents_decide is %s', (stored) => {
    const { db, agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = workflows.create({ name: 'Feature', agentsDecide: false, nodes: [node(agent.id)] });
    try {
      db.prepare('UPDATE pipeline_workflows SET agents_decide = ? WHERE id = ?').run(stored, created.id);
    } catch (err) {
      // NOT NULL refuses the null case at write time; the read guard is then not reachable.
      expect(stored).toBeNull();
      expect(String(err.message)).toMatch(/NOT NULL/);
      return;
    }
    expect(() => workflows.get(created.id)).toThrow(
      new RegExp(`pipeline_workflows row ${created.id} field agents_decide: must be 0 or 1`),
    );
  });

  it('throws naming table/row/field when nodes JSON is corrupt', () => {
    const { db, agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = workflows.create({ name: 'Feature', agentsDecide: false, nodes: [node(agent.id)] });
    db.prepare('UPDATE pipeline_workflows SET nodes = ? WHERE id = ?').run('[]', created.id);
    expect(() => workflows.get(created.id)).toThrow(
      new RegExp(`pipeline_workflows.*${created.id}.*nodes`, 'i'),
    );
  });
});

describe('pipeline settings store', () => {
  const timeouts = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };
  it.each([['round_max', 'max'], ['round_phase', 'roundsPerPhase'], ['round_no_progress', 'noProgressRounds']])('rejects corrupt %s', (column, key) => {
    const { db, settings } = setup();
    db.prepare(`UPDATE pipeline_settings SET ${column} = 0`).run();
    expect(() => settings.get()).toThrow('roundLimits.' + key);
  });
  it('migrates timeout columns on an existing settings table', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE pipeline_settings (id INTEGER PRIMARY KEY CHECK (id = 1), setup_agent_id TEXT, revision INTEGER NOT NULL)');
    db.prepare('INSERT INTO pipeline_settings (id, setup_agent_id, revision) VALUES (1, NULL, 4)').run();
    const settings = createSettingsStore(db);
    expect(settings.get().timeouts).toEqual(timeouts);
    expect(settings.get().roundLimits).toEqual({ max: 40, roundsPerPhase: 3, noProgressRounds: 2 });
    db.close();
  });
  it.each([
    ['agentReadySeconds', 'agent_ready_seconds'],
    ['resetSettleSeconds', 'reset_settle_seconds'],
    ['finalSignalIdleSeconds', 'final_signal_idle_seconds'],
    ['lostPromptSeconds', 'lost_prompt_seconds'],
    ['stallWarningMinutes', 'stall_warning_minutes'],
  ])('rejects out-of-range and non-integer %s stored values', (field, column) => {
    const { db, settings } = setup();
    db.prepare(`UPDATE pipeline_settings SET ${column} = ? WHERE id = 1`).run(0);
    expect(() => settings.get()).toThrow(new RegExp(`pipeline_settings row 1 field ${column}`));
    db.prepare(`UPDATE pipeline_settings SET ${column} = ? WHERE id = 1`).run(1.5);
    expect(() => settings.get()).toThrow(new RegExp(`pipeline_settings row 1 field ${column}`));
  });
  it('persists all timeout values with the settings revision', () => {
    const { settings } = setup();
    const changed = { agentReadySeconds: 90, resetSettleSeconds: 10, finalSignalIdleSeconds: 20, lostPromptSeconds: 25, stallWarningMinutes: 5 };
    expect(settings.update({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: changed, revision: 1 }).timeouts).toEqual(changed);
    expect(settings.get()).toMatchObject({ timeouts: changed, revision: 2 });
  });
  it('requires setupEffort when updating settings', () => {
    const { settings } = setup();
    expect(() => settings.update({ setupAgentId: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 })).toThrow(/setupEffort/);
  });
  it('round trips setup effort and guards corrupt stored effort', () => {
    const { db, agents, settings } = setup();
    const agent = agents.create({ ...validAgent, launchCommand: 'command codex --model gpt-6-sol' });
    expect(settings.update({ setupAgentId: agent.id, setupEffort: 'high', defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 }).setupEffort).toBe('high');
    db.prepare('UPDATE pipeline_settings SET setup_effort = ? WHERE id = 1').run('bad\neffort');
    expect(() => settings.get()).toThrow(/pipeline_settings row 1 field setup_effort/);
  });
  it('returns the default single-row settings', () => {
    const { settings } = setup();
    expect(settings.get()).toEqual({
      setupAgentId: null,
      setupEffort: null,
      defaultBaseBranch: null,
      timeouts: TIMEOUTS,
      roundLimits: { max: 40, roundsPerPhase: 3, noProgressRounds: 2 },
      agentPluginsOff: [],
      revision: 1,
    });
  });

  // Plugins of the owner's Claude Code that the agents a run starts are launched without.
  const settingsBody = { setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS };
  it('keeps the plugins switched off for run agents, in the order given', () => {
    const { settings } = setup();
    const list = ['notes@example-market', 'browser.tools@example_market-2'];
    expect(settings.update({ ...settingsBody, agentPluginsOff: list, revision: 1 }).agentPluginsOff).toEqual(list);
    expect(settings.get()).toMatchObject({ agentPluginsOff: list, revision: 2 });
    // A client that does not know the list leaves it as it is.
    expect(settings.update({ ...settingsBody, revision: 2 }).agentPluginsOff).toEqual(list);
    expect(settings.update({ ...settingsBody, agentPluginsOff: [], revision: 3 }).agentPluginsOff).toEqual([]);
  });
  it.each([
    [null], ['notes@example-market'], [{}], [['notes']], [['notes@example-market', 'notes@example-market']],
    [['notes@example market']], [["notes@example'market"]], [[7]], [Array.from({ length: 21 }, (_, index) => `plugin-${index}@example-market`)],
  ])('refuses a plugin list of %j', (agentPluginsOff) => {
    const { settings } = setup();
    expect(() => settings.update({ ...settingsBody, agentPluginsOff, revision: 1 })).toThrow(/pipeline_settings: agentPluginsOff/);
    expect(settings.get()).toMatchObject({ agentPluginsOff: [], revision: 1 });
  });
  it('adds the plugin list, empty, to a settings table made before it existed', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE pipeline_settings (id INTEGER PRIMARY KEY CHECK (id = 1), setup_agent_id TEXT, revision INTEGER NOT NULL)');
    db.prepare('INSERT INTO pipeline_settings (id, setup_agent_id, revision) VALUES (1, NULL, 4)').run();
    expect(createSettingsStore(db).get()).toMatchObject({ agentPluginsOff: [], revision: 4 });
    db.close();
  });
  it.each(['', 'not json', '{}', '"notes@example-market"', '[7]', '["notes"]', '["a@b","a@b"]', 'null'])('fails loudly on a stored plugin list of %s', (stored) => {
    const { db, settings } = setup();
    db.prepare('UPDATE pipeline_settings SET agent_plugins_off = ? WHERE id = 1').run(stored);
    expect(() => settings.get()).toThrow(/pipeline_settings row 1 field agent_plugins_off/);
  });

  it('updates the setup agent when the revision matches', () => {
    const { agents, settings } = setup();
    const agent = agents.create(validAgent);
    const updated = settings.update({ setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    expect(updated).toEqual({ roundLimits: { max: 40, roundsPerPhase: 3, noProgressRounds: 2 }, agentPluginsOff: [], setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 2 });
    expect(settings.get()).toEqual(updated);
  });

  it('clears the setup agent back to null', () => {
    const { agents, settings } = setup();
    const agent = agents.create(validAgent);
    settings.update({ setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    expect(settings.update({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 2 })).toEqual({
      setupAgentId: null,
      setupEffort: null,
      defaultBaseBranch: null,
      timeouts: TIMEOUTS,
      roundLimits: { max: 40, roundsPerPhase: 3, noProgressRounds: 2 }, agentPluginsOff: [],
      revision: 3,
    });
  });

  it('throws a revision conflict when the revision is stale', () => {
    const { settings } = setup();
    expect(() => settings.update({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 99 }))
      .toThrow(/revision/i);
  });

  it('rejects an invalid setupAgentId', () => {
    const { settings } = setup();
    expect(() => settings.update({ setupAgentId: 'nope', setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 })).toThrow();
  });

  it('throws naming table/row/field when the stored setup_agent_id is corrupt', () => {
    const { db, settings } = setup();
    settings.get();
    db.prepare('UPDATE pipeline_settings SET setup_agent_id = ? WHERE id = 1').run('bad');
    expect(() => settings.get()).toThrow(/pipeline_settings.*1.*setup_agent_id/i);
  });
  it('saves and clears the default base branch', () => {
    const { settings } = setup();
    expect(settings.update({ setupAgentId: null, setupEffort: null, defaultBaseBranch: 'develop', timeouts: TIMEOUTS, revision: 1 })).toEqual({ roundLimits: { max: 40, roundsPerPhase: 3, noProgressRounds: 2 }, agentPluginsOff: [], setupAgentId: null, setupEffort: null, defaultBaseBranch: 'develop', timeouts: TIMEOUTS, revision: 2 });
    expect(settings.get().defaultBaseBranch).toBe('develop');
    expect(settings.update({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 2 }).defaultBaseBranch).toBeNull();
    expect(() => settings.update({ setupAgentId: null, setupEffort: null, defaultBaseBranch: 'a b', timeouts: TIMEOUTS, revision: 3 })).toThrow(/defaultBaseBranch/);
  });

  it('adds the default base branch to a settings table made before it existed', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE pipeline_settings (id INTEGER PRIMARY KEY CHECK (id = 1), setup_agent_id TEXT, revision INTEGER NOT NULL)');
    db.prepare('INSERT INTO pipeline_settings (id, setup_agent_id, revision) VALUES (1, NULL, 4)').run();
    expect(createSettingsStore(db).get()).toEqual({ roundLimits: { max: 40, roundsPerPhase: 3, noProgressRounds: 2 }, agentPluginsOff: [], setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 4 });
    db.close();
  });

  it('throws naming table/row/field when the stored default_base_branch is corrupt', () => {
    const { db, settings } = setup();
    db.prepare('UPDATE pipeline_settings SET default_base_branch = ? WHERE id = 1').run('a b');
    expect(() => settings.get()).toThrow(/pipeline_settings row 1 field default_base_branch/);
  });
});

describe('workflow progress file persistence', () => {
  it('round-trips a trimmed path and clears it on absent PUT', () => {
    const { agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = workflows.create({ name: 'Progress', agentsDecide: false, nodes: [node(agent.id)], progressFile: ' docs/{input} ' });
    expect(created.progressFile).toBe('docs/{input}');
    expect(workflows.get(created.id).progressFile).toBe('docs/{input}');
    expect(workflows.update(created.id, { name: 'Progress', agentsDecide: false, nodes: [node(agent.id)], revision: 1 }).progressFile).toBeNull();
  });
  it('adds the column to an existing database and rejects corrupt rows', () => {
    const { db, agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = workflows.create({ name: 'Progress', agentsDecide: false, nodes: [node(agent.id)] });
    expect(db.prepare('PRAGMA table_info(pipeline_workflows)').all().some(column => column.name === 'progress_file')).toBe(true);
    db.prepare('UPDATE pipeline_workflows SET progress_file = ? WHERE id = ?').run('../bad.md', created.id);
    expect(() => workflows.get(created.id)).toThrow('progress_file');
  });

  it('preserves saved stock and custom prompts and the configured loop cap on reopen', () => {
    const { db, agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const oldReview = 'Review all feature changes on this branch (both uncommitted changes and any commits since the base commit) against plan.md and the specification named in the Specify note. Fix every defect and record findings and fixes.';
    const customReview = 'Review the uncommitted changes and then fix all the findings {input}';
    const created = workflows.create({
      name: 'Saved bug fix',
      kind: 'bugfix',
      agentsDecide: false,
      nodes: [
        { ...node(agent.id), name: 'Develop', prompt: 'Implement {input}' },
        { ...node(agent.id), name: 'Review', prompt: oldReview },
        { ...node(agent.id), name: 'Custom', prompt: customReview },
        { ...node(agent.id), name: 'Test', prompt: 'Test it', repeat: { mode: 'loop_back', to: 'Develop', max: 5 } },
      ],
    });
    const reopened = createWorkflowStore(db).get(created.id);
    expect(reopened.nodes).toEqual(created.nodes);
  });

  function savedBugFix(workflows, agentId, overrides = {}) {
    const stock = WORKFLOW_TEMPLATES.find(template => template.id === 'bug-fix').nodes;
    return workflows.create({
      name: 'Saved bug fix',
      kind: 'bugfix',
      agentsDecide: false,
      nodes: stock.map(item => ({
        ...node(agentId),
        name: item.name,
        prompt: overrides[item.name] ?? PREVIOUS_BUG_FIX_PROMPTS[item.name] ?? item.prompt,
        repeat: item.name === 'Test' ? { mode: 'loop_back', to: 'Develop', max: 3 } : { mode: 'once' },
      })),
    });
  }

  it('preserves unphased saved Bug fix steps and budget until owner adoption', () => {
    const { db, agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = savedBugFix(workflows, agent.id);
    const reopened = createWorkflowStore(db).get(created.id);
    expect(reopened.nodes).toEqual(created.nodes);
  });

  it('leaves a saved Bug fix alone when the owner changed any of its phased steps, so Develop never expects a plan Specify does not write', () => {
    const { db, agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const customSpecify = `${PREVIOUS_BUG_FIX_PROMPTS.Specify} And one thing of my own.`;
    const created = savedBugFix(workflows, agent.id, { Specify: customSpecify });
    const reopened = createWorkflowStore(db).get(created.id);
    const byName = Object.fromEntries(reopened.nodes.map(item => [item.name, item]));
    expect(byName.Specify.prompt).toBe(customSpecify);
    for (const name of ['Develop', 'Review', 'Test']) expect(byName[name].prompt, name).toBe(PREVIOUS_BUG_FIX_PROMPTS[name]);
    expect(byName.Test.repeat).toEqual({ mode: 'loop_back', to: 'Develop', max: 3 });
  });

  it.each([...STOCK_BEFORE_OWNER_CHECKS.previous, ...STOCK_BEFORE_OWNER_CHECKS.older].map(entry => [`${entry.template} / ${entry.node}`, entry]))('preserves previous %s and edited prompts on reopen', (_label, entry) => {
    const { db, agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const custom = `${entry.previous} And one thing of my own.`;
    const created = workflows.create({
      name: 'Saved workflow',
      agentsDecide: false,
      nodes: [
        { ...node(agent.id), name: 'Stock', prompt: entry.previous },
        { ...node(agent.id), name: 'Edited', prompt: custom },
      ],
    });
    const current = WORKFLOW_TEMPLATES.find(template => template.id === entry.template).nodes.find(item => item.name === entry.node).prompt;
    // A lone Bug fix step stops at the owner-checks prompt: the phased Bug fix replaces Specify, Develop, Review and Test only together.
    const expected = entry.template === 'bug-fix' ? (PREVIOUS_BUG_FIX_PROMPTS[entry.node] ?? current) : current;
    expect(expected).not.toBe(entry.previous);
    const reopened = createWorkflowStore(db).get(created.id);
    expect(reopened.nodes[0].prompt).toBe(entry.previous);
    // A prompt the owner changed is theirs.
    expect(reopened.nodes[1].prompt).toBe(custom);
  });

  it.each(STOCK_BEFORE_TEST_GAP_REPAIR.previous.map(entry => [`${entry.template} / ${entry.node}`, entry]))('preserves previous %s and edited prompts on reopen', (_label, entry) => {
    const { db, agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const custom = `${entry.previous} And one thing of my own.`;
    const created = workflows.create({
      name: 'Saved workflow',
      agentsDecide: true,
      nodes: [
        { ...node(agent.id), name: 'Stock', prompt: entry.previous },
        { ...node(agent.id), name: 'Edited', prompt: custom },
      ],
    });
    const current = WORKFLOW_TEMPLATES.find(template => template.id === entry.template).nodes.find(item => item.name === entry.node).prompt;
    expect(current).not.toBe(entry.previous);
    const reopened = createWorkflowStore(db).get(created.id);
    expect(reopened.nodes[0].prompt).toBe(entry.previous);
    // A prompt the owner changed is theirs.
    expect(reopened.nodes[1].prompt).toBe(custom);
  });

  // The wording added to the Develop and Test steps: what could look fine and still be wrong.
  const narrowFaults = 'a value just outside the rule, another field or case the rule covers, a second item';
  const narrowFaultWording = [
    `Aim each test at what could look fine and still be wrong: beside the obvious example, cover the fault most likely to slip past it (${narrowFaults}), and assert the result the rule names, not only that an error was thrown or a phrase appears.`,
    `A test has such a gap too when it would still pass if the behaviour broke in a narrower way than its one example (${narrowFaults}), or asserts only that an error was thrown or a phrase appears.`,
    `Check the tests this change added for what could look fine and still be wrong: a test has a gap when it would still pass if the behaviour broke in a narrower way than its one example (${narrowFaults}), or asserts only that an error was thrown or a phrase appears. Close each gap yourself by correcting the test or adding one beside it, and show in your note that it fails when the behaviour is wrong. In doing so change no code other than tests, and never edit a test the project marks as locked; add one beside it. If a corrected test shows that the behaviour itself is wrong, that is a failed check.`,
  ];
  const beforeNarrowFaults = prompt => narrowFaultWording.reduce((text, sentence) => text.replace(' ' + sentence, ''), prompt);

  it.each([
    ['bug-fix', 4, ['Develop', 'Test']],
    ['quick-change', 6, ['Develop', 'Review & Test']],
    ['feature-build', 6, ['Develop', 'Test']],
    ['feature-build-from-spec', 7, ['Develop', 'Test']],
    ['feature-from-requirements', 6, ['Develop', 'Test']],
  ])('gives an unchanged linked %s the narrow-fault wording when its update is applied and leaves an edited copy as the owner wrote it', (templateId, previousVersion, stepNames) => {
    const { id, version, ...current } = WORKFLOW_TEMPLATES.find(template => template.id === templateId);
    const original = { ...current, nodes: current.nodes.map(item => ({ ...item, prompt: beforeNarrowFaults(item.prompt) })) };
    const edited = { ...original, nodes: original.nodes.map(item => item.name === 'Develop' ? { ...item, prompt: `${item.prompt} Also run my smoke check.` } : item) };
    const source = { kind: 'builtin', id, version: previousVersion, base: original, updatedAt: null };
    expect(version).toBe(previousVersion + 1);

    // A built-in links to one saved workflow, so each copy has a database of its own.
    const unchanged = setup();
    const unchangedCopy = unchanged.workflows.create(original, { source });
    const reopened = createWorkflowStore(unchanged.db);
    expect(reopened.applyBuiltinUpdates({ log: () => {} })).toEqual({ updated: [current.name] });
    const updated = reopened.get(unchangedCopy.id);
    expect(updated.source.version).toBe(version);
    expect(updated.nodes.map(item => item.prompt)).toEqual(current.nodes.map(item => item.prompt));
    // Exactly the named steps changed.
    expect(updated.nodes.filter((item, index) => item.prompt !== original.nodes[index].prompt).map(item => item.name)).toEqual(stepNames);

    const owned = setup();
    const editedCopy = owned.workflows.create(edited, { source });
    const reopenedOwned = createWorkflowStore(owned.db);
    expect(reopenedOwned.applyBuiltinUpdates({ log: () => {} })).toEqual({ updated: [] });
    const kept = reopenedOwned.get(editedCopy.id);
    expect(kept.source.version).toBe(previousVersion);
    expect(kept.nodes.map(item => item.prompt)).toEqual(edited.nodes.map(item => item.prompt));
  });

  const focusedVerification = 'Run focused checks during repair; run the final suite once per changed repository on the final revision. ';
  const verificationSteps = [
    ['bug-fix', 'Test'],
    ['quick-change', 'Review & Test'],
    ['troubleshoot', 'Verify'],
  ];

  it.each(verificationSteps)('preserves the last stock %s / %s prompt in a local copy', (templateId, stepName) => {
    const { db, agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const current = WORKFLOW_TEMPLATES.find(template => template.id === templateId).nodes.find(item => item.name === stepName).prompt;
    expect(current).toContain(focusedVerification);
    const previous = current.replace(focusedVerification, '');
    const edited = `${previous} Also run my smoke check.`;
    const created = workflows.create({
      name: 'Saved workflow',
      agentsDecide: false,
      nodes: [
        { ...node(agent.id), name: stepName, prompt: previous },
        { ...node(agent.id), name: 'Edited', prompt: edited },
      ],
    });

    const reopened = createWorkflowStore(db).get(created.id);
    expect(reopened.nodes.map(item => item.prompt)).toEqual([previous, edited]);
  });

  it.each(verificationSteps)('takes %s / %s through the versioned update for an unchanged linked copy', (templateId, stepName) => {
    const { db, workflows } = setup();
    const { id, version, ...current } = WORKFLOW_TEMPLATES.find(template => template.id === templateId);
    const original = {
      ...current,
      nodes: current.nodes.map(item => ({ ...item, prompt: item.prompt.replace(focusedVerification, '') })),
    };
    const created = workflows.create(original, { source: { kind: 'builtin', id, version: 1, base: original, updatedAt: null } });
    const reopened = createWorkflowStore(db);

    expect(reopened.applyBuiltinUpdates({ log: () => {} })).toEqual({ updated: [current.name] });
    const updated = reopened.get(created.id);
    expect(updated.source.version).toBe(version);
    expect(updated.nodes.find(item => item.name === stepName).prompt).toContain(focusedVerification);
  });

  it('rejects a corrupt source kind before classifying a saved workflow for prompt upgrades', () => {
    const { db, agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const created = workflows.create({ name: 'Saved workflow', agentsDecide: false, nodes: [node(agent.id)] });
    db.prepare('UPDATE pipeline_workflows SET source_kind = ? WHERE id = ?').run('unknown', created.id);

    expect(() => createWorkflowStore(db)).toThrow(`pipeline_workflows row ${created.id} field source_kind`);
  });

  it('keeps separate Specify and Plan, original budget and disabled nodes', () => {
    const { db, agents, workflows } = setup();
    const agent = agents.create(validAgent);
    const oldSpecify = 'Read the Requirements note. Write the specification for {input} as a Markdown file beside the specifications this project already keeps, following their conventions; if it keeps none, put the file in its docs folder. Cover the behaviour in each case, the rules and their edge cases, changes to data and interfaces, what must stay the same, what is out of scope, and acceptance checks that can be tested. Change no code. In your run note give the path of the file, summarise the specification, and list every decision you made that the requirements did not settle.';
    const oldPlan = 'Read the specification named in the Specify note and the code it touches. Change no code. Write plan.md in the run notes folder named by its README. Size the plan to the change: work one developer can build and test in a single sitting is one phase. Add a phase only for a further piece of working behaviour that builds on the one before it, never a phase that only checks or adds tests, and use at most 4 phases. Put each acceptance check as a task in the phase that builds what it checks. Use ## Phase N: <title> sections with - [ ] tasks. The phases together must cover every acceptance check. In your run note summarise the plan and say why it has as many phases as it has.';
    const created = workflows.create({
      name: 'Feature from requirements',
      kind: 'build',
      agentsDecide: false,
      nodes: [
        { ...node(agent.id), name: 'Requirements', prompt: 'Read {input}', enabled: false },
        { ...node(agent.id), name: 'Specify', prompt: oldSpecify },
        { ...node(agent.id), name: 'Plan', prompt: oldPlan },
        { ...node(agent.id), name: 'Develop', prompt: 'Build {input}' },
        { ...node(agent.id), name: 'Test', prompt: 'Test it', repeat: { mode: 'loop_back', to: 'Develop', max: 12 } },
      ],
    });
    expect(created.nodes[0].enabled).toBe(false);
    const reopened = createWorkflowStore(db).get(created.id);
    expect(reopened.nodes).toEqual(created.nodes);
  });
});
