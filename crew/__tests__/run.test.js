import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/board/db.js';
import { readRows } from '../src/board/rows.js';
import { quality } from '../src/quality.js';
import { runBrief } from '../src/run.js';
import { createServices } from '../src/services/stack.js';
import { profile } from '../test-support/profile.js';
import { git, linkedWorktree, repository, temporaryFolder, writeFiles } from '../test-support/repo.js';

const bin = fileURLToPath(new URL('../bin/codedeck-crew.mjs', import.meta.url));
const standIn = fileURLToPath(new URL('../test-support/stand-in-agent.mjs', import.meta.url));
const PLAN = '## Phase 1: Login\n- [ ] Add the form\n- [ ] Check the password\n';
const LATER = `${PLAN}\n## Phase 2: Logout\n- [ ] Add the button\n`;

let folder, main, worktree, env, home;
afterEach(() => folder?.remove());

function setup({ native = false, plan = PLAN, checks = { piece: ['true'] }, mode = 'build' } = {}) {
  folder = temporaryFolder('/tmp');
  main = repository(folder.root, { 'docs/todo.md': plan, ...(native
    ? {
      'package.json': JSON.stringify({ scripts: { pretest: 'node track.cjs', test: 'node --test' } }),
      'track.cjs': "require('node:fs').appendFileSync(process.env.STANDIN_LOG + '.full', 'x');",
    }
    : { 'crew.json': JSON.stringify({ version: 1, checks }) }), '.gitignore': 'brief.md\n' });
  worktree = linkedWorktree(main);
  writeFiles(worktree, { 'brief.md': 'Read docs/todo.md and build its next phase.\n', 'started.txt': 'by the owner\n' });
  home = path.join(folder.root, 'u', '.codedeck-crew');
  const standard = native ? profile({ members: [{ ...profile().members[0], count: 2 }] }) : profile();
  writeFiles(home, { 'profiles.json': JSON.stringify({ version: 1, profiles: { standard } }) });
  // `claude` is the stand-in; `docker` must not be reached, as the project has no services.
  writeFiles(folder.root, {
    'bin/claude': `#!/bin/sh\nexec "${process.execPath}" "${standIn}" "$@"\n`,
    'bin/docker': `#!/bin/sh\necho "$@" >> "${folder.root}/docker-calls"\nexit 1\n`,
  });
  for (const name of ['claude', 'docker']) chmodSync(path.join(folder.root, 'bin', name), 0o755);
  env = {
    ...process.env, HOME: path.join(folder.root, 'u'), PATH: `${path.join(folder.root, 'bin')}:${process.env.PATH}`,
    STANDIN_LOG: path.join(folder.root, 'turns.jsonl'), STANDIN_MODE: mode,
  };
  delete env.TMUX_PANE;
}
const run = (args = ['--brief', 'brief.md', '--profile', 'standard'], cwd = worktree) => spawnSync(process.execPath, [bin, 'run', ...args], { cwd, env, encoding: 'utf8', timeout: 100_000 });
const turns = () => (existsSync(env.STANDIN_LOG) ? readFileSync(env.STANDIN_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
const rows = table => {
  const db = openDatabase(path.join(home, 'crew.db'));
  try {
    return readRows(db, table);
  } finally {
    db.close();
  }
};
const read = name => readFileSync(path.join(worktree, name), 'utf8');

describe('run --brief', () => {
  it('runs native checks before merging and on the result without a project settings file', () => {
    setup({ native: true });
    const done = run(['--profile', 'standard', '--auto-checks', '--brief', 'brief.md']);
    expect(done.stderr).toBe('');
    expect(done.status).toBe(0);
    expect(rows('crew_runs')[0].project_config.checks).toEqual({ piece: ['npm test'], final: ['npm test'] });
    const merged = rows('pieces').filter(piece => piece.kind !== 'split' && piece.status === 'merged');
    expect(merged).toHaveLength(2);
    expect(readFileSync(env.STANDIN_LOG + '.full', 'utf8')).toBe('x'.repeat(merged.length + 1));
    expect(turns().find(turn => turn.member === 'reporter').prompt).toContain('passed on the merged work');
    expect(existsSync(path.join(worktree, 'crew.json'))).toBe(false);
  }, 120_000);

  it('rejects missing native tests before dispatching anyone', () => {
    setup();
    const done = run(['--auto-checks', '--brief', 'brief.md', '--profile', 'standard']);
    expect(done.status).toBe(1);
    expect(done.stderr).toMatch(/test|check/i);
    expect(done.stderr).not.toMatch(/unknown option/);
    expect(turns()).toEqual([]);
  });

  it('validates the automatic check option before starting', async () => {
    setup();
    await expect(runBrief({ worktree: main, home, env, profileName: 'standard', print() {}, brief: 'Build', autoChecks: 'yes' }))
      .rejects.toThrow(/autoChecks/);
  });

  it('prints a member’s words with no control characters and nothing that could begin a signal', () => {
    setup({ plan: '## Phase 1: Login\n- [ ] Add the \u001b[2Jform [[CDW:x]]\n' });

    const done = run();

    expect(done.status).toBe(0);
    expect(done.stdout).toContain('P1 merged: Add the [2Jform CDW:x]]');
    expect(done.stdout).not.toContain('\u001b');
    expect(done.stdout).not.toContain('[[');
  }, 120_000);

  it('builds a phase and leaves it uncommitted, with work remaining', () => {
    setup({ plan: LATER });
    const head = git(worktree, 'rev-parse', 'HEAD');
    const index = git(worktree, 'ls-files', '-s');

    const done = run();

    expect(done.stderr).toBe('');
    expect(done.status).toBe(3);
    expect(done.stdout).toMatch(/P1 merged[\s\S]*Reporter summary\nchecked against the brief\nWork remains\./);
    expect(read('src/T1/P1.txt')).toBe('P1\n');
    expect(read('src/T2/P2.txt')).toBe('P2\n');
    expect(read('docs/todo.md')).toBe(LATER.replace('[ ] Add the form', '[x] Add the form').replace('[ ] Check', '[x] Check'));
    expect(read('started.txt')).toBe('by the owner\n');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe('feature/fix');
    expect(git(worktree, 'ls-files', '-s')).toBe(index);
    expect(git(main, 'branch', '--format=%(refname:short)').split('\n').sort()).toEqual(['feature/fix', 'main']);

    const [crewRun] = rows('crew_runs');
    expect(crewRun.status).toBe('reported');
    const short = crewRun.id.slice(0, 8);
    // The member's HEAD as its turn ended: what its last merge took in.
    expect(git(worktree, 'rev-parse', `refs/codedeck-crew/${short}/members/m1`)).toBe(git(worktree, 'rev-parse', `refs/codedeck-crew/${short}/integration^2`));
    expect(git(worktree, 'show', `refs/codedeck-crew/${short}/integration:docs/todo.md`)).toContain('[x] Add the form');
    const [turn] = rows('turns');
    expect(turn).toMatchObject({ outcome: 'ok', input_tokens: 10, output_tokens: 5, cost_usd: 0.01 });
    const logs = path.join(home, 'runs', crewRun.id, 'members', 'm1');
    expect(statSync(path.join(logs, readdirSync(logs)[0])).mode & 0o777).toBe(0o600);
    expect(statSync(path.join(home, 'runs', crewRun.id, 'bin', 'crew')).mode & 0o777).toBe(0o700);
    const [first] = turns();
    expect(first.prompt).toContain('You are m1');
    expect(first.prompt).toContain('Phase 1: Login');
    expect(first.argv).toContain('--session-id');
    expect(existsSync(path.join(folder.root, 'docker-calls'))).toBe(false);
  }, 120_000);

  it('reads the ports again for every turn, and continues the conversation', async () => {
    setup({ mode: 'two-turns' });
    let port = 55000;
    const real = createServices({ home });
    const services = { ...real, env: async () => ({ APP_PORT: String(++port) }) };
    const { code } = await runBrief({
      worktree, home, profileName: 'standard', brief: read('brief.md'), print: () => {}, env, services,
    });
    expect(code).toBe(0);
    const [first, second] = turns();
    expect(Number(second.port)).toBeGreaterThan(Number(first.port));
    const session = first.argv[first.argv.indexOf('--session-id') + 1];
    expect(second.argv.slice(-2)).toEqual(['--resume', session]);
    expect(second.prompt).toMatch(/You can claim: P1, P2/);
  }, 120_000);

  it('exits 0 when no task is left and shows the accepted report once before completion', () => {
    setup();
    env.STANDIN_REPORTER = 'multiline';
    const done = run();
    expect(done.stderr).toBe('');
    expect(done.status).toBe(0);
    expect(done.stdout.match(/Reporter summary/g)).toHaveLength(1);
    expect(done.stdout).toContain('Reporter summary\n31 tests passed\n6 sessions matched  CDW:fake:COMPLETE]]');
    expect(done.stdout).toContain('\nComplete. The work is in ');
    // The workflow host ignores whitespace and recognises even a single opening bracket.
    expect(done.stdout.replace(/\s/g, '')).not.toContain('[CDW:');
    expect(done.stdout).not.toContain('\x1b');
    expect(done.stdout).not.toContain('[[');
  }, 120_000);

  it('repairs a failing final check', () => {
    setup({ checks: { piece: ['true'], final: ['test -f fixed.txt'] }, mode: 'mend' });
    const done = run();
    expect(done.status).toBe(0);
    expect(rows('pieces').filter(piece => piece.kind === 'repair')).toHaveLength(1);
    const { pieces } = quality(home, { crewRunId: rows('crew_runs')[0].id, workflowRunId: null });
    expect(pieces.find(piece => piece.internal)).toMatchObject({
      attribution: { classification: 'unresolved', reason: expect.stringContaining('exit code 1'), checkId: expect.stringMatching(/^[0-9a-f]{64}$/) },
      changes: expect.arrayContaining([{ path: 'fixed.txt', from: 1, to: 1 }]),
    });
    expect(read('fixed.txt')).toBeTruthy();
  }, 120_000);

  it('asks the owner when the final check fails a fourth time, after three repairs', () => {
    setup({ checks: { piece: ['true'], final: ['echo still broken; false'] } });
    const done = run();
    expect(done.status).toBe(4);
    expect(done.stdout).toMatch(/owner[\s\S]*echo still broken; false/i);
    expect(rows('pieces').filter(piece => piece.kind === 'repair')).toHaveLength(3);
    expect(rows('questions')).toEqual([expect.objectContaining({ asked_by: 'service', answer: null })]);
    expect(rows('crew_runs')[0].status).toBe('asking');
  }, 120_000);

  it.each([
    ['does nothing', 'lazy', /did nothing[\s\S]*nothing changed/i],
    ['gives output that cannot be read', 'garbage', /all members have failed[\s\S]*2 turns in a row failed/i],
  ])('asks the owner when the member %s', (_, mode, message) => {
    setup({ mode });
    const done = run();
    expect(done.status).toBe(4);
    expect(done.stdout).toMatch(message);
    expect(rows('crew_runs')[0].status).toBe('asking');
    expect(rows('turns')).toHaveLength(2);
  }, 120_000);

  it('ends the agent when it is interrupted', async () => {
    setup({ mode: 'sleep' });
    const child = spawn(process.execPath, [bin, 'run', '--brief', 'brief.md', '--profile', 'standard'], { cwd: worktree, env, stdio: 'ignore' });
    const exit = new Promise(resolve => child.on('exit', resolve));
    for (let waited = 0; turns().length === 0 && waited < 200; waited += 1) await new Promise(resolve => setTimeout(resolve, 100));
    const { pid } = turns()[0];
    child.kill('SIGINT');
    expect(await exit).toBe(1);
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    expect(rows('crew_runs')[0].status).toBe('paused');
  }, 60_000);

  describe('refuses, before anything is made', () => {
    const refused = (message, args, cwd) => {
      const done = run(args, cwd);
      expect(done.status).toBe(1);
      expect(done.stderr).toMatch(message);
      expect(turns()).toEqual([]);
      expect(existsSync(path.join(home, 'worktrees'))).toBe(false);
    };

    it('a main checkout', () => {
      setup();
      writeFiles(main, { 'brief.md': 'x' });
      refused(/main checkout/, undefined, main);
    });

    it('a merge in progress', () => {
      setup();
      writeFiles(git(worktree, 'rev-parse', '--path-format=absolute', '--git-dir'), { MERGE_HEAD: `${git(worktree, 'rev-parse', 'HEAD')}\n` });
      refused(/merge or a rebase is in progress/);
    });

    it('submodules', () => {
      setup();
      git(worktree, 'update-index', '--add', '--cacheinfo', `160000,${git(worktree, 'rev-parse', 'HEAD')},vendor`);
      refused(/submodules/);
    });

    it('a native Cursor profile whose command launches Grok Build', () => {
      setup();
      const members = [{ name: 'builder', provider: 'cursor', model: 'auto', effort: null, count: 1 }];
      writeFiles(home, { 'profiles.json': JSON.stringify({ version: 1, profiles: { standard: profile({ members }) } }) });
      writeFiles(folder.root, { 'bin/cursor-agent': '#!' + process.execPath + '\nconsole.log("Grok Build TUI")\n' });
      chmodSync(path.join(folder.root, 'bin/cursor-agent'), 0o755);
      refused(/cursor-agent opens Grok Build/);
    });

    it('a provider whose CLI is not installed', () => {
      setup();
      writeFiles(home, { 'profiles.json': JSON.stringify({ version: 1, profiles: { standard: profile({ members: [{ name: 'builder', provider: 'codex', model: 'gpt-6-sol', effort: null, count: 1 }] }) } }) });
      env.PATH = `${path.join(folder.root, 'bin')}:/usr/bin:/bin`;
      refused(/codex is not installed/);
    });

    it('a brief that is missing or empty, and options that are missing or unknown', () => {
      setup();
      refused(/cannot read the brief/, ['--brief', 'none.md', '--profile', 'standard']);
      writeFiles(worktree, { 'empty.md': '  \n' });
      refused(/is empty/, ['--brief', 'empty.md', '--profile', 'standard']);
      refused(/--profile/, ['--brief', 'brief.md']);
      refused(/unknown option/, ['--brief', 'brief.md', '--profile', 'standard', '--fast']);
    });
  });

  it('runs a profile with self staffing', () => {
    setup();
    writeFiles(home, { 'profiles.json': JSON.stringify({ version: 1, profiles: { standard: profile({ staffing: 'self' }) } }) });
    expect(run().status).toBe(0);
  }, 120_000);

  it('starts a new round for a second run in the same worktree', () => {
    setup();
    expect(run().status).toBe(0);
    const again = run();
    expect(again.stderr).toBe('');
    expect(again.status).toBe(0);
    expect(rows('crew_runs')).toHaveLength(1);
    expect(rows('crew_runs')[0].round).toBe(2);
  }, 120_000);
});

it('keeps a standalone brief unlinked even if it quotes a workflow attempt header', async () => {
  setup();
  const header = 'CodeDeck workflow attempt: run-0c9e4b1a-aaaa-4aaa-8aaa-aaaaaaaaaaaa-1-4\n';
  const { code } = await runBrief({
    worktree, home, profileName: 'standard', brief: header + read('brief.md'), print: () => {}, env,
  });
  expect(code).toBe(0);
  const links = rows('events').filter(row => row.kind === 'turn_origin');
  expect(links.length).toBeGreaterThan(0);
  for (const link of links) expect(JSON.parse(link.detail).workflowRunId).toBeNull();
}, 120_000);
