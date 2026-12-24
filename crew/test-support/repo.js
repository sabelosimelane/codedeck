// Temporary Git repositories with invented names, for tests.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** `base` is for a test whose paths must stay short: a socket's path is limited. */
export function temporaryFolder(base = tmpdir()) {
  const root = realpathSync(mkdtempSync(path.join(base, 'crew-test-')));
  return { root, remove: () => rmSync(root, { recursive: true, force: true }) };
}

export function writeFiles(root, files) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
}

/** A repository at `<root>/<name>` with `files` committed on main. */
export function repository(root, files, name = 'app') {
  const main = path.join(root, name);
  mkdirSync(main, { recursive: true });
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.name', 'Ops');
  git(main, 'config', 'user.email', 'ops@example.invalid');
  git(main, 'config', 'commit.gpgsign', 'false');
  writeFiles(main, files);
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'start');
  return main;
}

export function linkedWorktree(main, name = 'fix') {
  const worktree = path.join(path.dirname(main), 'worktrees', name);
  git(main, 'worktree', 'add', '-q', '-b', `feature/${name}`, worktree);
  return worktree;
}
