/**
 * A case's files under `~/.codedeck/evals/cases/<caseId>/` (Spec §4.4, §8.1).
 *
 * The files are built from the commits of a local project's repository; nothing in
 * it is changed. Every commit and path is checked before any file is written, and a
 * case is created with all its files or none at all: the build happens in a staging
 * folder that is renamed into place only once everything verifies.
 */

import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expectedCaseFiles } from '../../shared/eval-cases.mjs';
import { EvalGitError, runGit, runGitBuffer } from './git.js';

export const CASE_FILE_BYTES_MAX = 64 * 1024 * 1024;
export const PATCH_BYTES_MAX = 4 * 1024 * 1024;

const encoder = new TextEncoder();

async function hasCommit(checkoutPath, commit) {
  try {
    await runGit(['cat-file', '-e', `${commit}^{commit}`], { cwd: checkoutPath });
    return true;
  } catch {
    return false;
  }
}

const requireCommit = async (checkoutPath, commit, what) => {
  if (!await hasCommit(checkoutPath, commit)) throw new EvalGitError(`unknown commit ${commit} (${what})`);
};

/** The diff of a `{ from, to }` range; patch text is used as it is. */
async function rangePatch(checkoutPath, range, what) {
  if (range === null || range === undefined) return null;
  if (range.patch !== undefined) return range.patch;
  const output = await runGitBuffer(['diff', '--binary', range.from, range.to], { cwd: checkoutPath });
  const text = output.toString('utf8');
  if (text === '') throw new EvalGitError(`${what} changes nothing`);
  return text;
}

/**
 * Unpacks a tar file. `tar` gets the file and not its bytes: it stops reading at the end marker, and
 * the padding left in a pipe then fails the call (EPIPE) although everything was unpacked.
 */
export function unpackTar(file, folder) {
  execFileSync('tar', ['-x', '-f', file, '-C', folder]);
}

/**
 * `git apply` in a plain folder. Repository discovery stops at the folder, because
 * inside an enclosing repository (a dotfiles home, a worktree) Git skips every path
 * outside the current directory without an error, and nothing would be applied.
 */
function applyInFolder(workDir, args, patchText, options = {}) {
  execFileSync('git', ['apply', ...args, '-'], {
    ...options, cwd: workDir, input: patchText,
    env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(workDir) },
  });
}

function checkApplies(workDir, patchText, what) {
  try {
    applyInFolder(workDir, ['--check'], patchText, { stdio: ['pipe', 'ignore', 'pipe'] });
  } catch (error) {
    const detail = String(error?.stderr ?? '').toString().split('\n').map((line) => line.trim()).filter(Boolean)[0];
    throw new EvalGitError(detail ? `patch does not apply (${what}): ${detail}` : `patch does not apply (${what})`);
  }
}

function checkSize(bytes, limit, name) {
  if (bytes > limit) throw new EvalGitError(`${name} is over its ${limit} byte limit`);
}

/**
 * Builds every file a case names from its commits, all or none. Returns the file
 * list of §7.2. Throws `EvalGitError` (status 422) for an unknown commit, a missing
 * path or a patch that does not apply, leaving no case folder behind.
 */
export async function buildCaseFiles({ checkoutPath, value, casesRoot, caseId }) {
  mkdirSync(casesRoot, { recursive: true });
  // Every commit the case names must exist before any file is written.
  await requireCommit(checkoutPath, value.sourceCommit, 'sourceCommit');
  for (const range of [value.seed, value.solution]) {
    if (range && range.from !== undefined) {
      await requireCommit(checkoutPath, range.from, 'range from');
      await requireCommit(checkoutPath, range.to, 'range to');
    }
  }
  await requireCommit(checkoutPath, value.hidden.commit, 'hidden.commit');

  const seedPatch = await rangePatch(checkoutPath, value.seed, 'seed');
  const solutionPatch = await rangePatch(checkoutPath, value.solution, 'solution');
  checkSize(Buffer.byteLength(seedPatch ?? '', 'utf8'), PATCH_BYTES_MAX, 'seed.patch');
  checkSize(Buffer.byteLength(solutionPatch ?? '', 'utf8'), PATCH_BYTES_MAX, 'solution.patch');

  // The hidden paths must all exist at the hidden commit.
  if (value.hidden.paths.length > 0) {
    const listed = (await runGit(['ls-tree', '-r', '--name-only', '-z', value.hidden.commit, '--', ...value.hidden.paths], { cwd: checkoutPath }))
      .split('\0').filter(Boolean);
    const found = new Set(listed);
    for (const entry of value.hidden.paths) {
      if (!found.has(entry)) throw new EvalGitError(`hidden path ${entry} is not in commit ${value.hidden.commit}`);
    }
  }

  const staging = mkdtempSync(path.join(casesRoot, '.staging-'));
  try {
    // The snapshot the seed, solution and check patches are verified against.
    const snapshot = path.join(staging, 'snapshot');
    mkdirSync(snapshot);
    const archive = await runGitBuffer(['archive', '--format=tar', value.sourceCommit], { cwd: checkoutPath });
    checkSize(archive.length, CASE_FILE_BYTES_MAX, 'source.tar');
    const sourceTar = path.join(staging, 'source.tar');
    writeFileSync(sourceTar, archive);
    unpackTar(sourceTar, snapshot);

    if (seedPatch) checkApplies(snapshot, seedPatch, 'seed');
    // The solution must apply to the seeded snapshot even when no check has a
    // patch; otherwise it would be stored without ever being verified. The
    // states a check patch meets while scoring: the seed is always applied,
    // before the solution and, when the case has one, after it. A patch must
    // apply to every state it meets.
    const checkEntries = Object.entries(value.checkPatches);
    if (solutionPatch || checkEntries.length > 0) {
      const withSeed = path.join(staging, 'with-seed');
      execFileSync('cp', ['-a', snapshot, withSeed]);
      if (seedPatch) applyInFolder(withSeed, [], seedPatch);
      if (solutionPatch) checkApplies(withSeed, solutionPatch, 'solution');
      const verifyStates = [withSeed];
      if (solutionPatch && checkEntries.length > 0) {
        const withSolution = path.join(staging, 'with-solution');
        execFileSync('cp', ['-a', withSeed, withSolution]);
        applyInFolder(withSolution, [], solutionPatch);
        verifyStates.push(withSolution);
      }
      for (const [id, text] of checkEntries) {
        checkSize(Buffer.byteLength(text, 'utf8'), PATCH_BYTES_MAX, `checks/${id}.patch`);
        for (const state of verifyStates) checkApplies(state, text, `check ${id}`);
      }
    }

    const files = path.join(staging, 'files');
    const out = path.join(files, 'out');
    const names = [{ name: 'source.tar', bytes: archive.length }];
    if (seedPatch) {
      const bytes = Buffer.byteLength(seedPatch, 'utf8');
      writeFileSync(path.join(staging, 'seed.patch'), seedPatch);
      names.push({ name: 'seed.patch', bytes });
    }
    if (solutionPatch) {
      const bytes = Buffer.byteLength(solutionPatch, 'utf8');
      writeFileSync(path.join(staging, 'solution.patch'), solutionPatch);
      names.push({ name: 'solution.patch', bytes });
    }
    mkdirSync(out, { recursive: true });
    execFileSync('cp', [sourceTar, path.join(out, 'source.tar')]);
    if (seedPatch) writeFileSync(path.join(out, 'seed.patch'), seedPatch);
    if (solutionPatch) writeFileSync(path.join(out, 'solution.patch'), solutionPatch);
    // Hidden files are read from the hidden commit at their repository paths.
    for (const entry of value.hidden.paths) {
      const content = await runGitBuffer(['show', `${value.hidden.commit}:${entry}`], { cwd: checkoutPath });
      checkSize(content.length, CASE_FILE_BYTES_MAX, `hidden/${entry}`);
      const target = path.join(out, 'hidden', entry);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
      names.push({ name: `hidden/${entry}`, bytes: content.length });
    }
    for (const [id, text] of Object.entries(value.checkPatches)) {
      mkdirSync(path.join(out, 'checks'), { recursive: true });
      writeFileSync(path.join(out, 'checks', `${id}.patch`), text);
      names.push({ name: `checks/${id}.patch`, bytes: Buffer.byteLength(text, 'utf8') });
    }
    for (const note of value.notes) {
      const bytes = encoder.encode(note.content).length;
      mkdirSync(path.join(out, 'notes'), { recursive: true });
      writeFileSync(path.join(out, 'notes', note.name), note.content);
      names.push({ name: `notes/${note.name}`, bytes });
    }

    const destination = path.join(casesRoot, caseId);
    rmSync(destination, { recursive: true, force: true });
    execFileSync('mv', [out, destination]);
    return names.sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function walkFiles(dir, base = '') {
  const entries = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = base === '' ? entry.name : `${base}/${entry.name}`;
    if (entry.isDirectory()) entries.push(...walkFiles(path.join(dir, entry.name), relative));
    else if (entry.isFile()) entries.push({ name: relative, bytes: statSync(path.join(dir, entry.name)).size });
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

/** The files stored for a case; empty when the case has none. */
export function listCaseFiles(casesRoot, caseId) {
  try {
    return walkFiles(path.join(casesRoot, caseId));
  } catch {
    return [];
  }
}

/** Reads one stored case file. */
export function readCaseFile(casesRoot, caseId, name) {
  return readFileSync(path.join(casesRoot, caseId, name));
}

/**
 * The manifest is the list of what must exist: a missing or extra file makes the
 * case unreadable, reported with its name.
 */
export async function assertCaseReadable(casesRoot, caseId, manifest) {
  const expected = expectedCaseFiles(manifest);
  let actual;
  try {
    actual = new Set(walkFiles(path.join(casesRoot, caseId)).map((file) => file.name));
  } catch {
    throw new Error(`eval case ${caseId} is unreadable: no files stored`);
  }
  for (const name of expected) {
    if (!actual.has(name)) throw new Error(`eval case ${caseId} is unreadable: missing file ${name}`);
    const bytes = statSync(path.join(casesRoot, caseId, name)).size;
    checkSize(bytes, name.endsWith('.patch') ? PATCH_BYTES_MAX : CASE_FILE_BYTES_MAX, name);
  }
  for (const name of actual) {
    if (!expected.includes(name)) throw new Error(`eval case ${caseId} is unreadable: extra file ${name}`);
  }
}

export { EvalGitError };
