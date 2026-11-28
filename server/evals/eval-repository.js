/**
 * The eval repository (Spec §8.2): a throw-away Git repository with the snapshot
 * as its one commit plus the seed. No remote, no later history, so the answer
 * cannot be found in it. The project's own repository is never the working
 * directory of an eval run.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { readCaseFile } from './case-files.js';

/** Builds the eval repository in an empty `workDir`; returns its path. */
export async function buildEvalRepository({ casesRoot, caseId, manifest, workDir }) {
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  const repoPath = path.join(workDir, 'repo');
  mkdirSync(repoPath);
  const git = (args, input) => execFileSync('git', args, {
    cwd: repoPath, input, stdio: ['pipe', 'ignore', 'pipe'],
  });
  git(['init', '-qb', 'main']);
  git(['config', 'user.email', 'eval@codedeck.local']);
  git(['config', 'user.name', 'CodeDeck Eval']);
  execFileSync('tar', ['-x', '-C', repoPath], { input: readCaseFile(casesRoot, caseId, 'source.tar') });
  git(['add', '-A']);
  git(['commit', '-qm', 'eval snapshot']);
  if (manifest.seed !== null && manifest.seed !== undefined) {
    git(['apply', '-'], readCaseFile(casesRoot, caseId, 'seed.patch'));
    if (manifest.seedCommitted) {
      git(['add', '-A']);
      git(['commit', '-qm', 'eval seed']);
    }
  }
  return { repoPath };
}

/** Copies the case's hidden files over the repository, replacing what is there. */
export function copyHiddenFiles({ casesRoot, caseId, manifest, repoPath }) {
  const { mkdirSync: mkdir, writeFileSync } = process.getBuiltinModule('node:fs');
  for (const entry of manifest.hiddenPaths ?? []) {
    const content = readCaseFile(casesRoot, caseId, `hidden/${entry}`);
    const target = path.join(repoPath, entry);
    mkdir(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

/** Applies the solution patch in the eval repository. */
export function applySolutionPatch({ casesRoot, caseId, repoPath }) {
  execFileSync('git', ['apply', '-'], {
    cwd: repoPath, input: readCaseFile(casesRoot, caseId, 'solution.patch'), stdio: ['pipe', 'ignore', 'pipe'],
  });
}

/** How many commits the eval repository holds. */
export function repoCommitCount(repoPath) {
  return Number(execFileSync('git', ['-C', repoPath, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim());
}
