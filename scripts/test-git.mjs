// /usr/bin/git on macOS launches the selected developer tool on every call.
// Keep custom Git installations and every other PATH entry in their original order.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';

export function directGit(platform, run) {
  if (platform !== 'darwin') return;
  const launcher = run('/bin/sh', ['-c', 'command -v git']);
  if (launcher !== '/usr/bin/git') return;
  const git = run('/usr/bin/xcrun', ['--find', 'git']);
  if (!isAbsolute(git) || basename(git) !== 'git' || /[\r\n:]/.test(git) || git === launcher) {
    throw new Error('Expected an absolute Git executable from xcrun');
  }
  if (run(git, ['--version']) !== run(launcher, ['--version'])) {
    throw new Error('Git version differs from the system launcher');
  }
  return git;
}

export default function setup() {
  const git = directGit(process.platform, (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim());
  if (!git) return;
  const original = process.env.PATH;
  const bin = mkdtempSync(join(tmpdir(), 'codedeck-test-git-'));
  const teardown = () => {
    process.env.PATH = original;
    rmSync(bin, { recursive: true, force: true });
  };
  try {
    symlinkSync(git, join(bin, 'git'));
    process.env.PATH = bin + delimiter + original;
    return teardown;
  } catch (error) {
    teardown();
    throw error;
  }
}
