/** The board keeps who started each run, and draws whoever is next in the same write. Names are invented. */
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { readRows } from '../src/board/rows.js';
import { readUnits } from '../src/board/units.js';
import { validateProjectConfig } from '../src/config.js';
import { profile } from '../test-support/profile.js';
import { temporaryFolder, writeFiles } from '../test-support/repo.js';

const BRIEF = 'Read docs/todo.md and build its next phase.\n';
const agent = (name, model, effort = 'medium', count = 1) => ({ name, provider: 'claude', model, effort, count });
const members = [agent('ash', 'opus'), agent('birch', 'sonnet'), agent('cedar', 'haiku')];
const [W1, W2, W3] = [1, 2, 3].map(n => `${String(n).repeat(8)}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`);
const linkOf = workflowRunId => ({ workflowRunId, stepIndex: 1, attempt: 1 });

let folder;
let db;
let link;
let opened;
beforeEach(() => {
  folder = temporaryFolder();
  link = null;
  opened = [];
  db = open();
});
afterEach(() => { for (const one of opened) one.close(); folder.remove(); });

function open() {
  const made = openDatabase(path.join(folder.root, 'crew', 'crew.db'));
  opened.push(made);
  return made;
}
const boardOn = (database, options = {}) => createBoard({ db: database, home: path.join(folder.root, 'crew'), currentLink: () => link, ...options });
let folders = 0;
const given = (more = {}) => ({
  runWorktree: path.join(folder.root, `task-${folders += 1}`), gitDir: path.join(folder.root, 'main', '.git'),
  profile: profile({ staffing: 'self', members, reporter: 'ash' }), projectConfig: validateProjectConfig({ version: 1, checks: { piece: ['true'] } }),
  tree: 'a'.repeat(40), commit: 'b'.repeat(40), turns: { profileName: 'trial', random: () => 0 }, ...more,
});
const starters = () => readRows(db, 'events', { kind: 'starter' });
const listed = (board, id) => board.read(id).run.profile.members.map(member => member.name);

/** A run whose first round was built and reported, with members in this order. */
function reported(board, more = {}, count = 1) {
  const options = given(more);
  writeFiles(options.runWorktree, { 'docs/todo.md': '## Phase 1: Login\n- [ ] Add the form\n' });
  const id = board.createRun(options);
  const found = { ...readUnits({ brief: BRIEF, worktree: options.runWorktree }), intent: 'deliver' };
  board.startRound(id, { brief: BRIEF, found });
  const line = board.read(id).run.profile.members;
  const ids = Array.from({ length: count }, (_, index) => board.addMember(id, { config: line[index % line.length], worktree: path.join(folder.root, 'members', id, `m${index + 1}`) }).id);
  board.startTurn(id, 'm1', link);
  board.endTurn(id, 'm1', 1, { outcome: 'ok', exitCode: 0, conversationId: null, tokens: null, costUsd: null, totals: { tokens: false, cost: false } });
  board.setRun(id, { status: 'reported' });
  return { id, options, found, ids };
}
const configs = (board, id) => board.read(id).members.map(member => member.config.name);

describe('a new run', () => {
  it('lists whoever starts first in its own copy of the profile, and records the turn', () => {
    link = linkOf(W1);
    const board = boardOn(db);
    const id = board.createRun(given({ turns: { profileName: 'trial', random: () => 0.5 } }));
    expect(listed(board, id)).toEqual(['birch', 'cedar', 'ash']);
    const [event, ...more] = starters();
    expect(more).toEqual([]);
    expect(event).toMatchObject({ run_id: id, actor: 'service', subject: 'trial' });
    expect(JSON.parse(event.detail)).toEqual({
      version: 1, workflowRunId: W1, rotation: 1, reason: 'turn', agent: { name: 'birch', provider: 'claude', model: 'sonnet', effort: 'medium' },
    });
    expect(board.starterOf(id)).toMatchObject({ runId: id, profile: 'trial', workflowRunId: W1, rotation: 1, reason: 'turn', agent: { name: 'birch' } });
  });

  it('takes turns over runs, worktrees and programs', () => {
    const boards = [boardOn(db), boardOn(open()), boardOn(open())];
    const order = Array.from({ length: 9 }, (_, index) => {
      const board = boards[index % 3];
      return listed(board, board.createRun(given({ turns: { profileName: 'trial', random: () => 0.7 } })))[0];
    });
    for (const at of [0, 3, 6]) expect(order.slice(at, at + 3).sort()).toEqual(['ash', 'birch', 'cedar']);
    expect(starters().map(event => JSON.parse(event.detail).rotation)).toEqual([1, 1, 1, 2, 2, 2, 3, 3, 3]);
  });

  it('lets no other program write between the draw and its record', () => {
    const other = open();
    other.pragma('busy_timeout = 0');
    let asked = 0;
    const random = () => {
      asked += 1;
      expect(() => other.prepare("UPDATE counters SET next = 1").run()).toThrow(/locked/);
      return 0;
    };
    boardOn(db).createRun(given({ turns: { profileName: 'trial', random } }));
    expect(asked).toBe(1);
    expect(() => other.prepare("UPDATE counters SET next = 1").run()).not.toThrow();
  });

  it('keeps the turns of each profile apart', () => {
    const board = boardOn(db);
    const first = name => listed(board, board.createRun(given({ turns: { profileName: name, random: () => 0 } })))[0];
    expect([first('trial'), first('night'), first('trial'), first('night')]).toEqual(['ash', 'ash', 'birch', 'birch']);
  });

  it('uses no turn when it cannot be made', () => {
    const board = boardOn(db);
    const options = given();
    board.createRun(options);
    expect(() => board.createRun(options)).toThrow(/UNIQUE/);
    expect(starters()).toHaveLength(1);
  });

  it('starts the first one listed, unrecorded, when nobody takes turns', () => {
    const board = boardOn(db);
    const id = board.createRun(given({ turns: null }));
    expect(listed(board, id)).toEqual(['ash', 'birch', 'cedar']);
    expect(starters()).toEqual([]);
    expect(board.starterOf(id)).toBeNull();
  });

  it.each([[{ profileName: '', random: () => 0 }], [{ profileName: 'Not A Name', random: () => 0 }], [{ random: () => 0 }], [{ profileName: 'trial' }], [{ profileName: 'trial', random: () => 1 }], ['trial']])(
    'refuses invalid turns (%j) and makes nothing', (turns) => {
      expect(() => boardOn(db).createRun(given({ turns }))).toThrow(/createRun: turns|drawStarter: random/);
      expect(readRows(db, 'crew_runs')).toEqual([]);
      expect(starters()).toEqual([]);
    });
});

describe('the same workflow run', () => {
  it('keeps whoever started it in a new crew run, and uses no turn', () => {
    const board = boardOn(db);
    link = linkOf(W1);
    board.createRun(given({ turns: { profileName: 'trial', random: () => 0.5 } }));
    link = { ...linkOf(W1), attempt: 4 };
    const again = board.createRun(given({ turns: { profileName: 'trial', random: () => 0 } }));
    expect(listed(board, again)[0]).toBe('birch');
    expect(board.starterOf(again)).toMatchObject({ workflowRunId: W1, rotation: 1, reason: 'kept', agent: { name: 'birch' } });
    link = linkOf(W2);
    // Of the two left, and not birch again.
    expect(listed(board, board.createRun(given()))[0]).toBe('ash');
    link = linkOf(W3);
    expect(listed(board, board.createRun(given()))[0]).toBe('cedar');
  });

  it('draws again when that agent was replaced since', () => {
    const board = boardOn(db);
    link = linkOf(W1);
    board.createRun(given({ turns: { profileName: 'trial', random: () => 0.5 } }));
    const replaced = profile({ staffing: 'self', reporter: 'ash', members: [members[0], agent('birch', 'fable'), members[2]] });
    const again = board.createRun(given({ profile: replaced, turns: { profileName: 'trial', random: () => 0.5 } }));
    expect(board.starterOf(again)).toMatchObject({ reason: 'turn', rotation: 1, agent: { name: 'birch', model: 'fable' } });
  });

  it('is kept through later rounds, whatever order the profile is saved in', () => {
    const board = boardOn(db);
    link = linkOf(W1);
    const { id, options, found } = reported(board, { turns: { profileName: 'trial', random: () => 0.5 } }, 3);
    expect(configs(board, id)).toEqual(['birch', 'cedar', 'ash']);
    board.newRound(id, { brief: BRIEF, found, profile: options.profile, projectConfig: options.projectConfig, turns: { profileName: 'trial', random: () => 0 } });
    expect(listed(board, id)).toEqual(['birch', 'cedar', 'ash']);
    expect(configs(board, id)).toEqual(['birch', 'cedar', 'ash']);
    expect(starters()).toHaveLength(1);
  });

  it('is kept when it is renamed or given more effort between rounds', () => {
    const board = boardOn(db);
    for (const [workflow, changed] of [[W1, agent('elm', 'sonnet')], [W2, agent('birch', 'sonnet', 'high')]]) {
      link = linkOf(workflow);
      const { id, options, found } = reported(board, { turns: { profileName: changed.name, random: () => 0.5 } });
      const saved = { ...options.profile, members: [members[0], changed, members[2]] };
      board.newRound(id, { brief: BRIEF, found, profile: saved, projectConfig: options.projectConfig, turns: { profileName: changed.name, random: () => 0 } });
      expect(board.read(id).run.profile.members[0]).toEqual(changed);
      expect(board.read(id).members[0].config).toEqual(changed);
    }
  });

  it('refuses an invalid replacement or a change during an open turn before modifying the round', () => {
    link = linkOf(W1);
    const board = boardOn(db, { adaptive: { intent: 'deliver' } });
    const { id, options, found } = reported(board);
    board.setRun(id, { status: 'working' });
    const resume = profile => board.rebrief(id, { brief: BRIEF, found, profile });
    expect(() => resume({ ...options.profile, reporter: 'missing' })).toThrow(/reporter/);
    expect(() => resume({ ...options.profile, staffing: 'fixed' })).toThrow(/self/);
    board.startTurn(id, 'm1', link);
    expect(() => resume({ ...options.profile, members: [agent('ash', 'fable')] })).toThrow(/open turn/);
    expect(board.read(id).run.profile).toEqual(options.profile);
  });

  it('reassigns changed members on resume while keeping unchanged conversations and retired history', () => {
    link = linkOf(W1);
    const board = boardOn(db, { adaptive: { intent: 'deliver' } });
    const { id, options, found } = reported(board, {}, 3);
    board.endMember(id, 'm3', 'retired');
    board.setRun(id, { status: 'paused' });
    board.setConversation(id, 'm1', W1);
    board.setConversation(id, 'm2', W2);
    const profile = { ...options.profile, members: [agent('ash', 'fable'), agent('elm', 'sonnet')] };
    board.rebrief(id, { brief: BRIEF, found, profile });
    expect(board.read(id).members).toMatchObject([
      { config: profile.members[0], conversation_id: null },
      { config: profile.members[1], conversation_id: W2 },
      { config: members[2], status: 'retired' },
    ]);
    expect(starters()).toHaveLength(1);
  });

  it('leads each round of an adaptive run, also when the member it started as has retired', () => {
    link = linkOf(W1);
    const board = boardOn(db, { adaptive: { intent: 'deliver' } });
    const { id, options, found } = reported(board, { turns: { profileName: 'trial', random: () => 0.5 } }, 2);
    expect(configs(board, id)).toEqual(['birch', 'cedar']);
    board.endMember(id, 'm1', 'retired');
    board.newRound(id, { brief: BRIEF, found, profile: options.profile, projectConfig: options.projectConfig, turns: { profileName: 'trial', random: () => 0 } });
    expect(board.read(id).members.find(member => member.id === 'm2').config.name).toBe('birch');
    expect(starters()).toHaveLength(1);
  });

  it('is kept when the owner types a brief in between', () => {
    const board = boardOn(db);
    link = linkOf(W1);
    const { id, options, found } = reported(board, { turns: { profileName: 'trial', random: () => 0.5 } });
    const round = () => board.newRound(id, { brief: BRIEF, found, profile: options.profile, projectConfig: options.projectConfig, turns: { profileName: 'trial', random: () => 0 } });
    for (const [turn, brief] of [[1, null], [1, linkOf(W1)]]) {
      link = brief;
      round();
      expect(configs(board, id)).toEqual(['birch']);
      board.startTurn(id, 'm1', link);
      board.endTurn(id, 'm1', turn, { outcome: 'ok', exitCode: 0, conversationId: null, tokens: null, costUsd: null, totals: { tokens: false, cost: false } });
      board.setRun(id, { status: 'reported' });
    }
    expect(starters().map(event => JSON.parse(event.detail).reason)).toEqual(['turn', 'kept']);
  });

  it('is kept through later rounds of a fixed line-up as well', () => {
    const board = boardOn(db);
    link = linkOf(W1);
    const fixed = profile({ staffing: 'fixed', reporter: 'ash', members: [agent('ash', 'opus', 'medium', 2), members[1]], limits: { ...profile().limits, active: 3 } });
    const { id, options, found } = reported(board, { profile: fixed, turns: { profileName: 'trial', random: () => 0.5 } }, 1);
    expect(configs(board, id)).toEqual(['birch']);
    board.newRound(id, { brief: BRIEF, found, profile: options.profile, projectConfig: options.projectConfig, turns: { profileName: 'trial', random: () => 0 } });
    expect(configs(board, id)).toEqual(['birch']);
  });
});

describe('another workflow run in the same terminal', () => {
  const next = { profileName: 'trial', random: () => 0 };

  it('draws a starter of its own for the next round, and seats the members in that order', () => {
    const board = boardOn(db);
    link = linkOf(W1);
    const { id, options, found } = reported(board, { turns: { profileName: 'trial', random: () => 0.5 } }, 2);
    expect(configs(board, id)).toEqual(['birch', 'cedar']);
    link = linkOf(W2);
    board.newRound(id, { brief: BRIEF, found, profile: options.profile, projectConfig: options.projectConfig, turns: next });
    expect(listed(board, id)).toEqual(['ash', 'birch', 'cedar']);
    expect(configs(board, id)).toEqual(['ash', 'birch']);
    expect(board.starterOf(id)).toMatchObject({ workflowRunId: W2, rotation: 1, reason: 'turn', agent: { name: 'ash' } });
    expect(starters().map(event => JSON.parse(event.detail).workflowRunId)).toEqual([W1, W2]);
  });

  it('draws one also after rounds the owner typed the brief of', () => {
    const board = boardOn(db);
    const { id, options, found } = reported(board, { turns: { profileName: 'trial', random: () => 0.5 } });
    expect(configs(board, id)).toEqual(['birch']);
    link = linkOf(W1);
    expect(board.forAnotherRun(id, link)).toBe(true);
    board.newRound(id, { brief: BRIEF, found, profile: options.profile, projectConfig: options.projectConfig, turns: next });
    expect(configs(board, id)).toEqual(['ash']);
    expect(starters().map(event => JSON.parse(event.detail).workflowRunId)).toEqual([null, W1]);
  });

  it('seats a fixed line-up by its places', () => {
    const board = boardOn(db);
    link = linkOf(W1);
    const fixed = profile({ staffing: 'fixed', reporter: 'ash', members: [agent('ash', 'opus', 'medium', 2), members[1]], limits: { ...profile().limits, active: 3 } });
    const { id, options, found } = reported(board, { profile: fixed }, 1);
    expect(configs(board, id)).toEqual(['ash']);
    link = linkOf(W2);
    board.newRound(id, { brief: BRIEF, found, profile: options.profile, projectConfig: options.projectConfig, turns: next });
    expect(listed(board, id)).toEqual(['birch', 'ash']);
    expect(configs(board, id)).toEqual(['birch']);
  });

  it('goes on with an unfinished round under whoever leads it, and says so', () => {
    const board = boardOn(db);
    link = linkOf(W1);
    const { id, found } = reported(board, { turns: { profileName: 'trial', random: () => 0.5 } }, 1);
    board.setRun(id, { status: 'paused' });
    link = linkOf(W2);
    board.rebrief(id, { brief: BRIEF, found });
    expect(board.starterOf(id)).toMatchObject({ workflowRunId: W2, rotation: 1, reason: 'kept', agent: { name: 'birch' } });
    // The same brief once more changes nothing, and the next run still has its turn.
    board.rebrief(id, { brief: BRIEF, found });
    expect(starters()).toHaveLength(2);
    link = linkOf(W3);
    expect(listed(board, board.createRun(given()))[0]).toBe('ash');
  });

  it('keeps the starter of a crew run from before agents took turns', () => {
    const board = boardOn(db);
    link = linkOf(W1);
    const { id, options, found } = reported(board, { turns: null }, 1);
    board.newRound(id, { brief: BRIEF, found, profile: options.profile, projectConfig: options.projectConfig, turns: { ...next, random: () => 0.9 } });
    expect(configs(board, id)).toEqual(['ash']);
    expect(starters()).toEqual([]);
  });
});

describe('a stored start', () => {
  const good = { version: 1, workflowRunId: W1, rotation: 1, reason: 'turn', agent: { name: 'ash', provider: 'claude', model: 'opus', effort: 'medium' } };
  it.each([
    ['actor', { actor: 'm1' }], ['subject', { subject: 'Not A Name' }], ['detail must be JSON', { detail: 'ash' }], ['detail', { detail: '[]' }],
    ['version', { change: { version: 2 } }], ['workflowRunId', { change: { workflowRunId: 'one' } }], ['rotation', { change: { rotation: 0 } }],
    ['rotation', { change: { rotation: '1' } }], ['reason', { change: { reason: 'luck' } }], ['agent', { change: { agent: null } }],
    ['agent.name', { agent: { name: 'Ash!' } }], ['agent.provider', { agent: { provider: '' } }], ['agent.model', { agent: { model: 'two words' } }],
    ['agent.effort', { agent: { effort: 3 } }], ['no other fields', { change: { extra: true } }], ['no other fields', { agent: { count: 1 } }],
  ])('is refused by the field that is wrong: %s', (field, { change = {}, agent: about = {}, ...columns }) => {
    const board = boardOn(db);
    const detail = change.agent === null ? { ...good, agent: null } : { ...good, ...change, agent: { ...good.agent, ...about } };
    const row = { actor: 'service', subject: 'trial', detail: JSON.stringify(detail), ...columns };
    db.prepare("INSERT INTO events (run_id, at, actor, kind, subject, detail) VALUES (?, ?, ?, 'starter', ?, ?)").run(W3, new Date().toISOString(), row.actor, row.subject, row.detail);
    const name = columns.subject ?? 'trial';
    const read = () => (columns.subject ? board.starterOf(W3) : board.createRun(given({ turns: { profileName: name, random: () => 0 } })));
    expect(read).toThrow(new RegExp(`events row 1: starter.*${field.replaceAll('.', '\\.')}`));
  });
});
