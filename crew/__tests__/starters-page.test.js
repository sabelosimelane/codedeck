/** Who started the runs of a profile and who can start next, as CodeDeck reads it. Agents and runs are invented. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { insert } from '../src/board/rows.js';
import { validateProjectConfig } from '../src/config.js';
import { saveSettings, readSettings } from '../src/settings.js';
import { startersPage } from '../src/starters-page.js';
import { turnOrigin } from '../src/turn-origin.js';
import { dump } from '../test-support/board.js';
import { profile } from '../test-support/profile.js';
import { BIN } from '../test-support/project.js';
import { temporaryFolder, writeFiles } from '../test-support/repo.js';

const agent = (name, model, effort = 'medium', provider = 'claude') => ({ name, provider, model, effort, count: 1 });
const three = [agent('ash', 'opus'), agent('birch', 'gpt-6-sol', 'medium', 'codex'), agent('cedar', 'sonnet')];
const W = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const query = { profile: 'trial', rotations: 10 };
const CLAUDE = ['low', 'medium', 'high', 'xhigh', 'max'];

let folder;
let home;
let db;
let link;
let board;
beforeEach(() => {
  // As `codedeck-crew` finds it: under the home folder of whoever runs it.
  folder = temporaryFolder();
  home = path.join(folder.root, '.codedeck-crew');
  mkdirSync(home, { recursive: true });
  db = null;
});
afterEach(() => { db?.close(); folder.remove(); });

const settings = members => ({ trial: profile({ staffing: 'self', reporter: members[0].name, members }), solo: profile({ staffing: 'self' }) });
const save = members => saveSettings(home, { enabled: true, profiles: settings(members), revision: readSettings(home).revision });
function open(members = three) {
  save(members);
  db = openDatabase(path.join(home, 'crew.db'));
  board = createBoard({ db, home, currentLink: () => link });
}
let runs = 0;
/** One crew run for that workflow run, started by the member at this place of those whose turn it is. */
function start(workflow, place = 0, { members = three, name = 'trial', minutes = [] } = {}) {
  link = workflow === null ? null : { workflowRunId: W(workflow), stepIndex: 1, attempt: 1 };
  const id = board.createRun({
    runWorktree: path.join(folder.root, `task-${runs += 1}`), gitDir: path.join(folder.root, 'app/.git'), profile: settings(members)[name],
    projectConfig: validateProjectConfig({ version: 1, checks: { piece: ['true'] } }), tree: 'a'.repeat(40), commit: 'b'.repeat(40),
    turns: { profileName: name, random: () => (place + 0.5) / 3 },
  });
  minutes.forEach((length, index) => worked(id, index + 1, length));
  return id;
}
/** A turn of that many minutes, with the workflow run it was for; null for one that has not ended. */
function worked(runId, number, minutes, member = 'm1') {
  const at = minute => new Date(Date.UTC(2026, 0, 5, 9, minute)).toISOString();
  insert(db, 'turns', {
    run_id: runId, member_id: member, round: 1, number, started_at: at(0), ended_at: minutes === null ? null : at(minutes),
    outcome: minutes === null ? null : 'ok', exit_code: minutes === null ? null : 0, input_tokens: null, output_tokens: null, cost_usd: null,
  });
  insert(db, 'events', { run_id: runId, at: at(0), actor: 'service', kind: 'turn_origin', subject: `1:${member}:${number}`, detail: JSON.stringify(turnOrigin(link, three[0])) });
}
const read = (changes = {}) => startersPage(home, { ...query, ...changes });

describe('the agents of a profile', () => {
  it('are all still to start before anyone has', () => {
    save(three);
    expect(read()).toEqual({
      asOf: expect.stringMatching(/^\d{4}-.*Z$/), profile: 'trial', rotation: 1, runs: [],
      agents: [
        { name: 'ash', provider: 'claude', model: 'opus', effort: 'medium', efforts: CLAUDE, startedWith: [], waiting: true },
        { name: 'birch', provider: 'codex', model: 'gpt-6-sol', effort: 'medium', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], startedWith: [], waiting: true },
        { name: 'cedar', provider: 'claude', model: 'sonnet', effort: 'medium', efforts: CLAUDE, startedWith: [], waiting: true },
      ],
    });
  });

  it('wait until they have started in the rotation, and begin anew after everyone did', () => {
    open();
    start(1, 1);
    const waiting = () => read().agents.filter(one => one.waiting).map(one => one.name);
    expect([read().rotation, waiting()]).toEqual([1, ['ash', 'cedar']]);
    start(2);
    start(3);
    // The last one to start is not first in the next rotation.
    expect([read().rotation, waiting()]).toEqual([2, ['ash', 'birch']]);
    start(4);
    expect([read().rotation, waiting()]).toEqual([2, ['birch', 'cedar']]);
  });

  it('are those saved now, with every effort the same model has started with', () => {
    open();
    start(1);
    const changed = [agent('elm', 'opus', 'high'), three[1], agent('cedar', 'haiku')];
    save(changed);
    expect(read().agents).toMatchObject([
      { name: 'elm', effort: 'high', startedWith: ['medium'], waiting: true },
      { name: 'birch', startedWith: [], waiting: true },
      { name: 'cedar', model: 'haiku', startedWith: [], waiting: true },
    ]);
    start(2, 0, { members: changed });
    expect(read().agents[0]).toMatchObject({ startedWith: ['medium', 'high'], waiting: false });
  });

  it('are listed once, however many names one has', () => {
    save([three[0], { ...three[0], name: 'ash-two' }, three[1]]);
    expect(read().agents.map(one => one.name)).toEqual(['ash', 'birch']);
  });
});

describe('the runs they started', () => {
  it('are told once for each workflow run, with the agent time all members spent on it', () => {
    open();
    const first = start(1, 1, { minutes: [10, 5] });
    worked(first, 1, 7, 'm2');
    // Another crew run for the same workflow run goes on under the same agent.
    start(1, 0, { minutes: [3] });
    start(2, 0, { minutes: [4, null] });
    expect(read().runs).toEqual([
      { workflowRunId: W(1), at: expect.stringMatching(/^\d{4}-.*Z$/), rotation: 1, agent: 'birch', agentMs: 25 * 60_000 },
      { workflowRunId: W(2), at: expect.stringMatching(/^\d{4}-.*Z$/), rotation: 1, agent: 'ash', agentMs: 4 * 60_000 },
    ]);
  });

  it('include those of a brief typed by hand, each by itself', () => {
    open();
    start(null, 0);
    start(null, 0);
    expect(read().runs.map(({ workflowRunId, agent: by, agentMs }) => [workflowRunId, by, agentMs])).toEqual([[null, 'ash', null], [null, 'birch', null]]);
  });

  it('leave out what an agent started that is no longer listed, and what two agents started', () => {
    open();
    start(1, 0);
    start(2, 0);
    const changed = [agent('ash', 'haiku'), three[1], three[2]];
    save(changed);
    // The one that had started run 1 is gone, so another goes on with it.
    start(1, 0, { members: changed });
    start(3, 0, { members: changed });
    expect(read().runs.map(({ workflowRunId, agent: by }) => [workflowRunId, by])).toEqual([[W(2), 'birch'], [W(3), 'cedar']]);
    expect(read().agents.map(one => [one.name, one.waiting])).toEqual([['ash', true], ['birch', true], ['cedar', false]]);
  });

  it('go back as many rotations as asked, while the efforts are those of all time', () => {
    open();
    for (let n = 1; n <= 9; n += 1) start(n, 0);
    expect(read({ rotations: 2 }).runs.map(one => [one.workflowRunId, one.rotation])).toEqual([4, 5, 6, 7, 8, 9].map(n => [W(n), n < 7 ? 2 : 3]));
    expect(read({ rotations: 1 }).runs.map(one => one.workflowRunId)).toEqual([7, 8, 9].map(W));
    const raised = [agent('ash', 'opus', 'high'), three[1], three[2]];
    save(raised);
    for (let n = 10; n <= 12; n += 1) start(n, 0, { members: raised });
    expect(read({ rotations: 1 }).agents[0].startedWith).toEqual(['medium', 'high']);
  });

  it('are those of the profile asked for', () => {
    open();
    start(1, 0);
    start(2, 0, { name: 'solo' });
    expect(read().runs.map(one => one.workflowRunId)).toEqual([W(1)]);
    expect(read({ profile: 'solo' })).toMatchObject({ rotation: 2, agents: [{ name: 'builder', waiting: true }], runs: [{ workflowRunId: W(2), agent: 'builder' }] });
  });

  it('are read without changing anything', () => {
    open();
    start(1, 0, { minutes: [2] });
    const before = dump(db);
    read();
    expect(dump(db)).toEqual(before);
  });

  it.each([
    ['starter', "UPDATE events SET detail = '{}' WHERE kind = 'starter'", /events row \d+: starter version is invalid/],
    ['turn origin', "UPDATE events SET detail = 'ash' WHERE kind = 'turn_origin'", /turn_origin detail must be JSON/],
    ['turn', "UPDATE turns SET ended_at = '2025-01-01T00:00:00.000Z'", /ended_at precedes started_at/],
  ])('are refused when a stored %s is damaged', (_what, damage, error) => {
    open();
    start(1, 0, { minutes: [2] });
    db.exec(damage);
    expect(() => read()).toThrow(error);
  });
});

describe('the question', () => {
  it.each([
    ['query', null], ['profile', { ...query, profile: '' }], ['profile', { ...query, profile: 'No Such' }], ['profile', { rotations: 10 }], ['profile', { ...query, profile: ['trial'] }],
    ['rotations', { ...query, rotations: 0 }], ['rotations', { ...query, rotations: 101 }], ['rotations', { ...query, rotations: '10' }], ['rotations', { profile: 'trial' }],
    ['no other fields', { ...query, page: 0 }],
  ])('is refused by the field that is wrong: %s (%j)', (field, asked) => {
    save(three);
    expect(() => startersPage(home, asked)).toThrow(new RegExp(field));
  });

  it('about a profile that is not there is refused as data, also before anything was saved', () => {
    const refused = { refused: 'unknown', problems: ['There is no crew profile night.'] };
    expect(read({ profile: 'night' })).toEqual(refused);
    expect(existsSync(path.join(home, 'crew.db'))).toBe(false);
    save(three);
    expect(read({ profile: 'night' })).toEqual(refused);
    expect(read({ profile: 'constructor' })).toMatchObject({ refused: 'unknown' });
  });

  it('is answered by `codedeck-crew starters` in one line of JSON', () => {
    open();
    start(1, 0);
    const ask = (...args) => spawnSync(process.execPath, [BIN, 'starters', ...args], { env: { ...process.env, HOME: folder.root }, encoding: 'utf8' });
    const { status, stdout, stderr } = ask(JSON.stringify(query));
    expect([status, stderr]).toEqual([0, '']);
    expect(JSON.parse(stdout)).toEqual({ ...read(), asOf: expect.any(String) });
    const refused = ask(JSON.stringify({ ...query, profile: 'night' }));
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.stdout)).toMatchObject({ refused: 'unknown' });
    expect(ask().stderr).toContain('starters takes one query');
    expect(ask('{').stderr).toContain('starters query must be JSON');
    expect(readFileSync(BIN, 'utf8')).toMatch(/Available: [^`]*\bstarters\b/);
  });
});
