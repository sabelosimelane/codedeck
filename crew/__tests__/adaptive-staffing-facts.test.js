/**
 * The two facts admission is decided on: the one name a path has, and what the round has left of its
 * limits (Spec §4.2, §5).
 */
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Refused } from '../src/board/errors.js';
import { canonicalPaths } from '../src/board/path-aliases.js';
import { roundBudget } from '../src/budget.js';
import { scriptedRun } from '../test-support/board.js';
import { temporaryFolder, writeFiles } from '../test-support/repo.js';

const cleanup = [];
afterEach(() => { while (cleanup.length > 0) cleanup.pop()(); });

function tree() {
  const folder = temporaryFolder();
  cleanup.push(() => folder.remove());
  const root = path.join(folder.root, 'work');
  const outside = path.join(folder.root, 'elsewhere');
  writeFiles(root, { 'src/api/login.js': 'x', 'src/form.js': 'x', 'README.md': 'x' });
  writeFiles(outside, { 'secret.js': 'x' });
  const link = (name, target) => symlinkSync(target, path.join(root, name));
  return { root, outside, link };
}

describe('canonicalPaths', () => {
  it('names a symlinked folder and file by what they touch', () => {
    const { root, link } = tree();
    link('api', 'src/api');
    link('form', 'src/form.js');
    expect(canonicalPaths(root, ['api/login.js', 'api/', 'form'])).toEqual(['src/api/login.js', 'src/api/', 'src/form.js']);
  });

  it('follows a link to a link, relative or absolute', () => {
    const { root, link } = tree();
    link('one', path.join(root, 'src'));
    link('two', 'one');
    expect(canonicalPaths(root, ['two/form.js'])).toEqual(['src/form.js']);
  });

  it('refuses a link that leaves the root, at the end, above it, or with nothing behind it yet', () => {
    const { root, outside, link } = tree();
    link('out', outside);
    link('leak', path.join(outside, 'secret.js'));
    link('later', '../elsewhere/not-yet.js');
    for (const entry of ['out/', 'out/secret.js', 'out/new.js', 'leak', 'later']) {
      expect(() => canonicalPaths(root, [entry]), entry).toThrow(Refused);
    }
  });

  it('applies .. in a link target to the real folder, so a link with nothing behind it cannot leave unseen', () => {
    const { root, outside, link } = tree();
    mkdirSync(path.join(outside, 'sub'));
    link('out', path.join(outside, 'sub'));
    link('later', 'out/../not-yet.js');
    link('src/nested', '../out/../deeper/not-yet.js');
    link('absolute', `${root}/out/../not-yet.js`);
    for (const entry of ['later', 'src/nested', 'absolute']) expect(() => canonicalPaths(root, [entry]), entry).toThrow(Refused);
    link('inside', 'src/api/../planned.js');
    expect(canonicalPaths(root, ['inside'])).toEqual(['src/planned.js']);
  });

  it('gives up on links that lead round through a folder that is not there', () => {
    const { root, link } = tree();
    link('again', 'missing/../again');
    expect(() => canonicalPaths(root, ['again'])).toThrow(expect.objectContaining({ code: 'ELOOP' }));
  });

  it('counts every link followed for one name, so links that branch end too', () => {
    const { root, link } = tree();
    for (let step = 0; step < 8; step += 1) link(`l${step}`, `l${step + 1}/../l${step + 1}`);
    link('l8', 'floor');
    expect(() => canonicalPaths(root, ['l0'])).toThrow(expect.objectContaining({ code: 'ELOOP' }));
    // The count is of one name: many names, each through a few links, are fine.
    expect(canonicalPaths(root, Array(30).fill('l6'))).toEqual(Array(30).fill('floor'));
  });

  it('names a path that does not exist yet below a linked folder', () => {
    const { root, link } = tree();
    link('api', 'src/api');
    link('planned', 'src/planned');
    expect(canonicalPaths(root, ['api/new/deep.js', 'planned/a.js'])).toEqual(['src/api/new/deep.js', 'src/planned/a.js']);
    expect(canonicalPaths(root, ['README.md/below'])).toEqual(['readme.md/below']);
  });

  it('gives case and Unicode variants one name', () => {
    const { root } = tree();
    const [composed, decomposed, upper] = canonicalPaths(root, ['src/café.js', 'src/café.js', 'SRC/CAFÉ.js']);
    expect(composed).toBe('src/café.js');
    expect(decomposed).toBe(composed);
    expect(upper).toBe(composed);
    expect(canonicalPaths(root, ['Readme.MD'])).toEqual(['readme.md']);
  });

  it('keeps the trailing slash, the whole repository and the order, whatever the root is reached by', () => {
    const { root, link } = tree();
    link('here', '.');
    const alias = `${root}-alias`;
    symlinkSync(root, alias);
    expect(canonicalPaths(alias, ['src/', './', 'README.md', 'src/', 'here/'])).toEqual(['src/', './', 'readme.md', 'src/', './']);
  });

  it('surfaces the error of a folder it cannot read', () => {
    const { root } = tree();
    const locked = path.join(root, 'locked');
    mkdirSync(locked);
    writeFileSync(path.join(locked, 'a.js'), 'x');
    chmodSync(locked, 0o000);
    cleanup.push(() => chmodSync(locked, 0o700));
    expect(() => canonicalPaths(root, ['locked/a.js'])).toThrow(expect.objectContaining({ code: 'EACCES' }));
  });

  it('surfaces a link that goes round in a circle', () => {
    const { root, link } = tree();
    link('a', 'b');
    link('b', 'a');
    expect(() => canonicalPaths(root, ['a/x.js'])).toThrow(expect.objectContaining({ code: 'ELOOP' }));
  });

  it('refuses arguments that are not what it takes', () => {
    const { root } = tree();
    expect(() => canonicalPaths('work', [])).toThrow(/root/);
    expect(() => canonicalPaths(path.join(root, 'missing'), [])).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => canonicalPaths(root, 'src/')).toThrow(/paths/);
    for (const bad of ['', '/src', '../x', 'a//b', 'src/*.js', 7, null]) {
      expect(() => canonicalPaths(root, ['src/', bad]), String(bad)).toThrow(TypeError);
    }
  });
});

const NOW = new Date('2026-01-02T12:00:00.000Z');
const at = minute => new Date(Date.parse('2026-01-02T10:00:00.000Z') + minute * 60_000).toISOString();

function budgetRun() {
  const run = scriptedRun();
  cleanup.push(() => run.close());
  let number = 0;
  const turn = (memberId, from, to, { input = null, output = null, round = 1 } = {}) => {
    number += 1;
    run.db.prepare('INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      run.runId, round, memberId, number, at(from), to === null ? null : at(to), to === null ? null : 0, to === null ? null : 'ok', input, output, null);
  };
  const budget = (given = {}) => roundBudget({
    db: run.db, runId: run.runId, round: 1, limits: { minutes: 60, tokens: null }, answered: [], now: NOW, ...given,
  });
  return { ...run, turn, budget };
}

const reached = (limit, unit, answer, asked_by = 'service') => ({
  asked_by, question: `The limit of ${limit} ${unit} has been reached. Grant the same again? Answer yes to go on.`, answer,
});

describe('roundBudget', () => {
  it('has used nothing before a turn', () => {
    expect(budgetRun().budget()).toEqual({ minutes: { limit: 60, used: 0 }, tokens: { limit: null, used: 0, unknownTurns: 0 } });
  });

  it('counts overlapping turns once and an open turn up to now', () => {
    const run = budgetRun();
    run.turn('m1', 0, 20, { input: 100, output: 50 });
    run.turn('m2', 10, 30, { input: 10, output: 5 });
    run.turn('m1', 100, null);
    // 0–30 and 100–120.
    expect(run.budget().minutes).toEqual({ limit: 60, used: 50 });
    expect(run.budget().tokens).toEqual({ limit: null, used: 165, unknownTurns: 0 });
  });

  it('counts ended turns without input or output tokens as unknown, the reporter’s too, and no open turn', () => {
    const run = budgetRun();
    run.turn('m1', 0, 1);
    run.turn('m2', 1, 2, { input: 7 });
    run.turn('reporter', 2, 3, { output: 9 });
    run.turn('reporter', 3, 4, { input: 1, output: 1 });
    run.turn('m1', 5, null);
    expect(run.budget().tokens).toEqual({ limit: null, used: 18, unknownTurns: 3 });
  });

  it('raises by a grant only the limit that was asked about', () => {
    const run = budgetRun();
    const limits = { minutes: 60, tokens: 100_000 };
    const minutes = reached(60, 'minutes of work', 'yes');
    const tokens = reached(100_000, 'tokens', '1. as you recommend: yes');
    expect(run.budget({ limits, answered: [minutes] })).toMatchObject({ minutes: { limit: 120 }, tokens: { limit: 100_000 } });
    expect(run.budget({ limits, answered: [tokens] })).toMatchObject({ minutes: { limit: 60 }, tokens: { limit: 200_000 } });
    expect(run.budget({ limits, answered: [minutes, reached(120, 'minutes of work', 'Yes, go on')] }).minutes.limit).toBe(180);
  });

  it('gives no grant for a refusal or for a member’s question worded the same', () => {
    const answered = [reached(60, 'minutes of work', 'no'), reached(60, 'minutes of work', 'yes', 'm1')];
    expect(budgetRun().budget({ answered }).minutes.limit).toBe(60);
  });

  it('does not count another round', () => {
    const run = budgetRun();
    run.turn('m1', 0, 10, { input: 1, output: 1 });
    run.turn('m1', 20, 50, { round: 2 });
    expect(run.budget()).toEqual({ minutes: { limit: 60, used: 10 }, tokens: { limit: null, used: 2, unknownTurns: 0 } });
    expect(run.budget({ round: 2 })).toEqual({ minutes: { limit: 60, used: 30 }, tokens: { limit: null, used: 0, unknownTurns: 1 } });
  });

  it('refuses every argument that is not what it takes', () => {
    const run = budgetRun();
    const bad = {
      db: [null, {}], runId: ['', 7, null], round: [0, 1.5, '1', null],
      limits: [null, { minutes: 60 }, { tokens: null }, { minutes: 0, tokens: null }, { minutes: 60, tokens: 0 }],
      answered: [null, {}, [null], [reached(60, 'minutes of work', null)]],
      now: [null, '2026-01-02T12:00:00.000Z', new Date('nothing')],
    };
    for (const [name, values] of Object.entries(bad)) {
      for (const value of values) expect(() => run.budget({ [name]: value }), `${name} ${JSON.stringify(value)}`).toThrow(TypeError);
    }
  });
});
