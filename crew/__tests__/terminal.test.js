// The real program in a real terminal of its own tmux server, with a scripted agent.
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BIN, BRIEF, project } from '../test-support/project.js';
import { git } from '../test-support/repo.js';

let made;
let socket;
const sleeping = [];
afterEach(async () => {
  if (socket) spawnSync('tmux', ['-S', socket, 'kill-server']);
  for (const pid of sleeping.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  await made?.remove();
  made = socket = undefined;
});

const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
};
const until = async (condition, what) => {
  for (let waited = 0; waited < 600; waited += 1) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`waited 60 seconds for ${what}:\n${screen()}`);
};
const tmux = (...args) => execFileSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], { encoding: 'utf8', env: made.env });
const screen = () => spawnSync('tmux', ['-S', socket, 'capture-pane', '-p', '-J', '-S', '-200', '-t', 'c'], { encoding: 'utf8' }).stdout;
const open = () => spawnSync('tmux', ['-S', socket, 'has-session', '-t', 'c']).status === 0;

async function start(name = 'first') {
  socket ??= path.join(made.folder.root, 'tmux');
  if (!open()) tmux('new-session', '-d', '-s', 'c', '-x', '200', '-y', '50', '-c', made.worktree, `exec '${process.execPath}' '${BIN}' run --profile standard`);
  await until(() => screen().includes('crew>'), `the ${name} prompt`);
  return Number(tmux('display-message', '-p', '-t', 'c', '#{pane_pid}'));
}
function paste(identifier) {
  tmux('set-buffer', '-b', 'p', `${BRIEF}\nIteration identifier: ${identifier}\n`);
  tmux('paste-buffer', '-p', '-b', 'p', '-t', 'c');
  tmux('send-keys', '-t', 'c', 'Enter');
}
const hung = async () => {
  const file = `${made.env.STANDIN_LOG}.hung`;
  await until(() => existsSync(file) && readFileSync(file, 'utf8').endsWith(']'), 'the turn that hangs');
  const pids = JSON.parse(readFileSync(file, 'utf8'));
  sleeping.push(...pids);
  return pids;
};
const gone = pids => until(() => !pids.some(alive), `the end of ${pids.join(' and ')}`);
const run = () => made.rows('crew_runs')[0];
const refs = () => git(made.main, 'for-each-ref', '--format=%(refname)', 'refs/codedeck-crew');
const signal = identifier => until(() => screen().includes(`[[CDW:${identifier}:COMPLETE]]`), 'the signal');

function finishedOnce() {
  const merges = made.rows('events').filter(event => event.kind === 'merged').map(event => event.subject);
  expect(new Set(merges).size).toBe(merges.length);
  expect(made.read('src/T1/half.txt')).toBe('half done\n');
  expect(made.read('docs/todo.md')).not.toContain('- [ ]');
}

describe('a crew in a terminal', () => {
  it('shows two simultaneous automatic turns and returns control to the main pane', async () => {
    made = project({ count: 2, mode: 'paired-build', plan: '## Phase 1: Form\n- [ ] Add one input\n' });
    writeFileSync(path.join(made.worktree, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    made.env.STANDIN_GATE = path.join(made.folder.root, 'seen');
    socket = path.join(made.folder.root, 'tmux');
    tmux('new-session', '-d', '-s', 'c', '-x', '150', '-y', '32', '-c', made.worktree,
      process.execPath, BIN, 'run', '--profile', 'standard', '--auto-checks');
    await until(() => screen().includes('crew>'), 'automatic terminal');
    paste('abcdef88-1');
    // The initial planning pane can close between list-panes and capture-pane.
    // The paired builders rendezvous before the empty check, then wait on STANDIN_GATE.
    await until(() => existsSync(made.env.STANDIN_LOG + '.empty'), 'the two builders at the check');
    const panes = tmux('list-panes', '-a', '-F', '#{pane_id}').trim().split('\n')
      .map(id => tmux('capture-pane', '-pt', id));
    expect(panes.some(text => text.includes('m1 · builder'))).toBe(true);
    expect(panes.some(text => text.includes('m2 · builder'))).toBe(true);
    expect(screen()).toContain('working');
    writeFileSync(made.env.STANDIN_GATE, 'seen');
    await signal('abcdef88-1');
    expect(tmux('list-sessions').trim().split('\n')).toHaveLength(1);
    expect(made.read('docs/todo.md')).not.toContain('- [ ]');
  }, 90_000);

  it('on Ctrl-C ends every member’s processes and pauses; the next prompt goes on with its pieces', async () => {
    made = project({ mode: 'hang' });
    await start();
    paste('abcdef12-1');
    const pids = await hung();

    tmux('send-keys', '-t', 'c', 'C-c');

    await gone(pids);
    await until(() => run().status === 'paused', 'the pause');
    expect(made.rows('pieces').find(piece => piece.id === 'P1')).toMatchObject({ status: 'claimed', claimed_by: 'm1' });
    paste('abcdef12-2');
    await signal('abcdef12-2');
    finishedOnce();
    expect(run().round).toBe(1);
  }, 120_000);

  it('killed outright leaves nothing running after the next start, and merges no piece twice', async () => {
    made = project({ mode: 'hang' });
    const program = await start();
    paste('abcdef12-1');
    const pids = await hung();
    process.kill(program, 'SIGKILL');
    await until(() => !open(), 'the terminal to end');
    expect(pids.every(alive)).toBe(true);

    await start('second');

    await gone(pids);
    paste('abcdef12-2');
    await signal('abcdef12-2');
    finishedOnce();
  }, 120_000);

  it('closed while a member works ends it and keeps its uncommitted work', async () => {
    made = project({ mode: 'hang' });
    const program = await start();
    paste('abcdef12-1');
    const pids = await hung();

    tmux('kill-session', '-t', 'c');

    await gone([...pids, program]);
    const [member] = made.rows('members');
    expect(readFileSync(path.join(member.worktree, 'src/T1/half.txt'), 'utf8')).toBe('half done\n');
    expect(run().status).toBe('paused');
  }, 120_000);

  it.each([
    ['closed', () => tmux('kill-session', '-t', 'c')],
    ['left with Ctrl-C', () => tmux('send-keys', '-t', 'c', 'C-c')],
  ])('%s after a reported round leaves no worktree, process or socket', async (_, leave) => {
    made = project();
    const program = await start();
    paste('abcdef12-1');
    await signal('abcdef12-1');
    const [member] = made.rows('members');
    const turns = made.turns().map(turn => turn.pid);

    leave();

    await gone([program, ...turns]);
    // A process of its own clears up. The refs are the last it removes.
    await until(() => refs() === '', 'the end of clearing up');
    expect(existsSync(member.worktree)).toBe(false);
    expect(run().status).toBe('finished');
    expect(readdirSync(path.join(made.home, 's'))).toEqual([]);
    expect(made.read('docs/todo.md')).toContain('- [x]');
  }, 120_000);

  it('closed after a reported round is cleaned up also when it is killed two seconds later, as CodeDeck does', async () => {
    made = project();
    const program = await start();
    paste('abcdef12-1');
    await signal('abcdef12-1');
    const [member] = made.rows('members');
    // Removing a large worktree takes longer than the program is given.
    const git_ = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(path.join(made.folder.root, 'bin', 'git'), `#!/bin/sh\ncase "$*" in *"worktree remove"*) sleep 4;; esac\nexec "${git_}" "$@"\n`, { mode: 0o755 });

    tmux('kill-session', '-t', 'c');
    await new Promise(resolve => setTimeout(resolve, 2000));
    if (alive(program)) process.kill(program, 'SIGKILL');

    await until(() => refs() === '', 'the end of clearing up');
    expect(existsSync(member.worktree)).toBe(false);
    expect(run().status).toBe('finished');
    expect(readFileSync(path.join(made.home, 'runs', run().id, 'clean.log'), 'utf8')).toBe(`removed ${member.worktree}\n`);
  }, 120_000);
});
