import { execFile as defaultExecFile } from 'node:child_process';
import localFs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runGit } from './run-worktree.js';
import { findMovedCommit } from '../tasks/main-changes.js';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const SECRET_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]*)?|.*(?:credential|private[-_ ]?key|secret|service[-_ ]?account|password|token).*|\bkeys?\.[^/]+)$/i;
const LOG_EXCLUDE_RE = /(?:^|\/)(?:\.codedeck\/runs\/[^/]+\/.*\.log|.*\.log|npm-debug\.log.*|yarn-error\.log)$/i;
// A test runner deletes and rewrites its whole output folder on every run. Only untracked
// reports, screenshots, videos and traces are left out. Anything else in the folder, and any
// tracked file there, is still part of the candidate: code the task could load must be pinned.
const RUNNER_OUTPUT_RE = /(?:^|\/)test-results\/(?:.*\/)?[^/]*\.(?:json|md|png|jpe?g|webm|zip|txt|xml)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:__tests__\/.*|.*\.(?:test|spec)\.[cm]?[jt]sx?|.*Test\.(?:java|kt|py)|test_.*\.py)$/i;
const CONTRACT_FILE_RE = /(?:^|\/)(?:contracts?\/.*|schemas?\/.*|.*\.proto|.*\.graphql|openapi\.(?:ya?ml|json))$/i;

/** Whether the manifest records a changed path without its content, by its path alone. */
export const isUncomparedPath = (path) => SECRET_FILE_RE.test(path);
/** Whether the manifest leaves out a file Git does not track: output of a test runner, and logs. */
export const isRunnerOutput = (path) => LOG_EXCLUDE_RE.test(path) || RUNNER_OUTPUT_RE.test(path);

/** Which of the manifest's digests a changed file counts in, by its path alone. */
export const inputDimension = (path) => (TEST_FILE_RE.test(path) ? 'test' : CONTRACT_FILE_RE.test(path) ? 'contract' : 'source');

function normalizeRel(filePath) {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

async function hashFileIfReadable(root, relPath, fs, capture) {
  if (
    typeof relPath !== 'string' ||
    !relPath ||
    path.isAbsolute(relPath) ||
    relPath.includes('\0') ||
    relPath.split('/').some((seg) => !seg || seg === '.' || seg === '..')
  ) {
    return { missing: true, reason: 'unsafe_path' };
  }
  if (SECRET_FILE_RE.test(relPath)) return { skipped: 'secret' };
  try {
    let current = root;
    let stat;
    for (const seg of relPath.split('/')) {
      current = path.join(current, seg);
      stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) return { skipped: 'symlink' };
    }
    if (!stat.isFile()) return { skipped: 'non_file' };
    if (stat.size > 5 * 1024 * 1024) return { missing: true, reason: 'exceeds_5mb' };
    const canonicalRoot = await fs.realpath(root);
    const canonicalFile = await fs.realpath(current);
    if (canonicalFile !== path.join(canonicalRoot, relPath)) {
      return { missing: true, reason: 'outside_root' };
    }
    const bytes = await fs.readFile(current);
    capture?.(bytes);
    return { digest: sha256(bytes), size: bytes.length };
  } catch (error) {
    if (error?.code === 'ENOENT') return { deleted: true };
    return { missing: true, reason: error?.code || 'unreadable' };
  }
}

// Only plain prose in a trailing session-notes section is eligible for
// automatic retry. Never normalise task marks, requirements or references.
// This identity can only request a *fresh* Test, never authorise reuse.
function planIdentity(bytes) {
  if (bytes.length > 1_048_576) return null;
  const text = bytes.toString('utf8');
  if (text.includes('\ufffd') || text.includes('\0')) return null;
  const [plan, notes, repeated] = text.split(/^## Session notes[ \t]*\r?$/im);
  if (!/^## Phase \d+/im.test(plan) || !/^\s*[-*+]\s+\[[ xX]\]\s/m.test(plan)) return null;
  // A repeated section, another heading, Markdown link or structured
  // directive must remain part of the exact digest and stop the retry.
  if (repeated !== undefined || (notes !== undefined && !/^[\p{L}\p{N} .,'’!?()\r\n-]*$/u.test(notes))) return null;
  return sha256(plan.replace(/[\r\n]+$/, ''));
}

const RELEASE_FILE = /^docs\/releases\/(\d{4}-\d{2}-\d{2})-(?:[01]\d|2[0-3])[0-5]\d[0-5]\d-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const CHANGELOG = 'CHANGELOG.md';

// Commit writes the same dated entry twice. Only exclude the pair when its
// addition alone explains the entire change to the original changelog.
async function generatedRelease(changes, base, git, root, fs) {
  if (!base || !changes.has(CHANGELOG)) return null;
  const notes = [...changes.keys()].filter(p => p.startsWith('docs/releases/'));
  if (notes.length !== 1) return null;
  const [note] = notes;
  const date = RELEASE_FILE.exec(note)?.[1];
  if (!date || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return null;

  let entry;
  const file = await hashFileIfReadable(root, note, fs, bytes => { entry = bytes.toString('utf8'); });
  if (!entry || file.digest !== changes.get(note) || sha256(entry) !== file.digest ||
      !entry.includes(date) || !/[\p{L}\p{N}]/u.test(entry.replace(date, ''))) return null;

  const tree = await git('ls-tree', '-z', base, '--', CHANGELOG, note);
  // A nonempty result can only be the old regular changelog. Never exclude
  // edits to existing notes, symlinks, or entries of an unknown type.
  if (tree && !/^100644 blob [0-9a-f]+\tCHANGELOG\.md\0$/.test(tree)) return null;
  const prior = tree ? await git('cat-file', 'blob', base + ':' + CHANGELOG) : '';
  if (prior.includes('\uFFFD') || prior.includes('\0')) return null;
  const logDigest = changes.get(CHANGELOG);
  for (const separator of ['', '\n', '\r\n']) {
    if (sha256(entry + separator + prior) === logDigest || sha256(prior + separator + entry) === logDigest) return note;
  }
  return null;
}

export async function buildCandidateManifest({
  repositories = [],
  checkParameters = {},
  releaseNotes = false,
  environment = {},
  execFile = defaultExecFile,
  fs = localFs,
} = {}) {
  if (typeof releaseNotes !== 'boolean') throw new TypeError('buildCandidateManifest: releaseNotes must be boolean');
  if (!Array.isArray(repositories) || repositories.length === 0) {
    throw new Error('buildCandidateManifest: repositories must be a non-empty array');
  }

  const missingInputs = [];
  const repoEntries = [];
  const inputFiles = [];
  const retryEntries = [];
  let progressCount = 0;

  for (const repo of [...repositories].sort((a, b) => String(a.repository).localeCompare(String(b.repository)))) {
    const {
      repository,
      worktreePath,
      baseCommit,
      originalBaseCommit = baseCommit,
      priorRunBaseCommit = null,
      progressFile = null,
      requiredInputs = [],
    } = repo;

    const git = async (...args) => (await runGit(execFile, ['--no-optional-locks', '-C', worktreePath, ...args])).stdout;

    let headCommit;
    try {
      headCommit = (await git('rev-parse', 'HEAD')).trim();
    } catch {
      missingInputs.push(`${repository}:HEAD`);
      inputFiles.push([]);
      repoEntries.push({
        repository,
        worktreePath,
        baseCommit,
        originalBaseCommit,
        headCommit: null,
        movedCommit: null,
        baseChanged: false,
        upstreamOnlyCommits: [],
        inheritedUncommitted: false,
        committedFiles: [],
        stagedFiles: [],
        unstagedFiles: [],
        untrackedFiles: [],
        sourceDigest: null,
        testDigest: null,
        contractDigest: null,
        acceptanceDigest: null,
        complete: false,
      });
      continue;
    }

    const baseChanged = Boolean(
      (priorRunBaseCommit && baseCommit && priorRunBaseCommit !== baseCommit)
      || (originalBaseCommit && baseCommit && originalBaseCommit !== baseCommit),
    );

    let upstreamOnlyCommits = [];
    if (baseChanged && originalBaseCommit && baseCommit) {
      try {
        const out = await git('rev-list', `${originalBaseCommit}..${baseCommit}`);
        upstreamOnlyCommits = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      } catch {
        upstreamOnlyCommits = [];
      }
    }

    const normProgress = progressFile ? normalizeRel(progressFile) : null;
    // Committed changes between baseCommit and HEAD
    let committedFiles = [];
    // Changed paths whose content is not in the digests: secrets, links, and names Git quotes.
    const uncompared = [];
    if (baseCommit) {
      try {
        const diffNames = await git('diff', '--name-only', `${baseCommit}..HEAD`);
        const paths = diffNames.split(/\r?\n/).map(normalizeRel).filter(Boolean);
        for (const p of paths) {
          if (p === normProgress || LOG_EXCLUDE_RE.test(p)) continue;
          if (SECRET_FILE_RE.test(p) || p.startsWith('"')) uncompared.push(p);
          if (SECRET_FILE_RE.test(p)) continue;
          const hashed = await hashFileIfReadable(worktreePath, p, fs);
          if (hashed.skipped) {
            uncompared.push(p);
            continue;
          }
          if (hashed.missing) {
            missingInputs.push(`${repository}:${p}`);
            continue;
          }
          committedFiles.push({ path: p, digest: hashed.deleted ? 'DELETED' : hashed.digest });
        }
      } catch {
        missingInputs.push(`${repository}:committed_diff`);
      }
    }

    // Work that was in Main before the task: it is part of the candidate, but not of what the run built.
    let movedCommit = null;
    if (baseCommit) {
      try {
        // Its parent is where the task started, or after a rebase the commit the task now stands on.
        for (const start of new Set([originalBaseCommit ?? baseCommit, baseCommit])) {
          movedCommit ??= await findMovedCommit({ worktreePath, baseCommit: start, execFile });
        }
      } catch {
        // Recorded as a missing input, which leaves the candidate without a digest and stops the check.
        missingInputs.push(`${repository}:moved_changes`);
      }
    }

    // Working tree status (staged, unstaged, untracked)
    const stagedFiles = [];
    const unstagedFiles = [];
    const untrackedFiles = [];
    const statusRaw = await git('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all');
    const entries = statusRaw.split('\0').filter(Boolean);

    for (const entry of entries) {
      const x = entry[0];
      const y = entry[1];
      const rel = normalizeRel(entry.slice(3));
      if (!rel || rel.split('/').includes('..')) continue;
      if (LOG_EXCLUDE_RE.test(rel)) continue;
      if (SECRET_FILE_RE.test(rel)) {
        uncompared.push(rel);
        continue;
      }
      if (normProgress && rel === normProgress) continue; // tracked separately in acceptanceDigest
      if (x === '?' && y === '?' && RUNNER_OUTPUT_RE.test(rel)) continue;

      const hashed = await hashFileIfReadable(worktreePath, rel, fs);
      if (hashed.skipped) {
        uncompared.push(rel);
        continue;
      }
      if (hashed.missing) {
        missingInputs.push(`${repository}:${rel}`);
        continue;
      }
      const item = { path: rel, digest: hashed.deleted ? 'DELETED' : hashed.digest };

      if (x === '?' && y === '?') {
        untrackedFiles.push(item);
      } else {
        if (x !== ' ' && x !== '?') stagedFiles.push(item);
        if (y !== ' ' && y !== '?') unstagedFiles.push(item);
      }
    }

    // Separate acceptanceDigest for progressFile so ticking checkboxes does not distort sourceDigest
    let acceptanceDigest = null;
    let planDigest = null;
    if (normProgress) {
      progressCount++;
      const hashed = await hashFileIfReadable(worktreePath, normProgress, fs, bytes => { planDigest = planIdentity(bytes); });
      if (hashed.missing) {
        missingInputs.push(`${repository}:${normProgress}`);
      } else if (hashed.digest) {
        acceptanceDigest = hashed.digest;
      }
    }

    // Required explicit inputs (e.g., contracts, fixtures)
    const contractItems = [];
    for (const reqPath of requiredInputs.map(normalizeRel).sort()) {
      const hashed = await hashFileIfReadable(worktreePath, reqPath, fs);
      if (hashed.missing || hashed.deleted || !hashed.digest) {
        missingInputs.push(`${repository}:${reqPath}`);
      } else {
        contractItems.push({ path: reqPath, digest: hashed.digest });
      }
    }

    // Combine all changed files into categorized digests
    const allByPath = new Map();
    for (const list of [committedFiles, stagedFiles, unstagedFiles, untrackedFiles]) {
      for (const item of list) allByPath.set(item.path, item.digest);
    }

    const sortedAll = [...allByPath.entries()].sort(([a], [b]) => a.localeCompare(b));
    const generated = releaseNotes ? await generatedRelease(allByPath, baseCommit, git, worktreePath, fs) : null;
    const sourceItems = [];
    const testItems = [];
    for (const [p, d] of sortedAll) {
      const dimension = inputDimension(p);
      if (dimension === 'test') {
        testItems.push([p, d]);
      } else if (dimension === 'contract') {
        contractItems.push({ path: p, digest: d });
      } else {
        if (!generated || (p !== generated && p !== CHANGELOG)) sourceItems.push([p, d]);
      }
    }

    // Every input behind the digests but the progress file, so two candidates can be compared by file.
    const inputs = new Map(allByPath);
    for (const item of contractItems) if (item.path !== normProgress) inputs.set(item.path, item.digest);
    for (const path of uncompared) inputs.set(path, 'UNCOMPARED');
    inputFiles.push([...inputs].map(([path, digest]) => ({ path, digest })).sort((a, b) => a.path.localeCompare(b.path)));

    const inheritedUncommitted = stagedFiles.length > 0 || unstagedFiles.length > 0 || untrackedFiles.length > 0;

    repoEntries.push({
      repository,
      worktreePath,
      baseCommit,
      originalBaseCommit,
      headCommit,
      movedCommit,
      baseChanged,
      upstreamOnlyCommits,
      inheritedUncommitted,
      committedFiles: committedFiles.sort((a, b) => a.path.localeCompare(b.path)),
      stagedFiles: stagedFiles.sort((a, b) => a.path.localeCompare(b.path)),
      unstagedFiles: unstagedFiles.sort((a, b) => a.path.localeCompare(b.path)),
      untrackedFiles: untrackedFiles.sort((a, b) => a.path.localeCompare(b.path)),
      sourceDigest: sha256(JSON.stringify([baseCommit, sourceItems])),
      testDigest: sha256(JSON.stringify(testItems)),
      contractDigest: sha256(JSON.stringify(contractItems.sort((a, b) => a.path.localeCompare(b.path)))),
      acceptanceDigest,
      complete: true,
    });
    // Progress can also be present in requiredInputs. Account for that
    // duplicate without excluding other contracts or a concurrent rewrite.
    const entry = repoEntries.at(-1);
    if (!normProgress) retryEntries.push(entry);
    else if (planDigest && contractItems.every(item=>item.path !== normProgress || item.digest === acceptanceDigest)) {
      retryEntries.push({...entry, progressFile:normProgress, acceptanceDigest:planDigest,
        contractDigest:sha256(JSON.stringify(contractItems.map(item=>item.path === normProgress ? {...item,digest:planDigest} : item)))});
    }
  }

  const complete = missingInputs.length === 0 && repoEntries.every((r) => r.complete);
  const canonicalPayload = {
    version: 1,
    repositories: repoEntries.map((r) => ({
      repository: r.repository,
      baseCommit: r.baseCommit,
      originalBaseCommit: r.originalBaseCommit,
      acceptanceDigest: r.acceptanceDigest,
      sourceDigest: r.sourceDigest,
      testDigest: r.testDigest,
      contractDigest: r.contractDigest,
    })),
    checkParameters,
    environment,
  };

  return {
    version: 1,
    complete,
    missingInputs,
    manifestDigest: complete ? sha256(JSON.stringify(canonicalPayload)) : null,
    progressRetryDigest: complete && progressCount === 1 && retryEntries.length === repoEntries.length
      ? sha256(JSON.stringify({repositories:retryEntries,checkParameters,environment})) : null,
    repositories: repoEntries.map((entry, i) => ({ ...entry, inputFiles: inputFiles[i] })),
  };
}

export function evaluateEvidenceApplicability(evidence, currentManifest, currentSnapshot) {
  const staleReasons = [];

  if (!currentManifest || currentManifest.complete !== true) {
    staleReasons.push('missing_input');
  }

  if (currentSnapshot?.digest && evidence?.snapshotDigest && evidence.snapshotDigest !== currentSnapshot.digest) {
    staleReasons.push('requirement_changed');
  }

  const recordedRepos = evidence?.repositoryDigests;
  const hasRecordedRepos = recordedRepos && typeof recordedRepos === 'object' && Object.keys(recordedRepos).length > 0;
  const hasCandidateDigest = typeof evidence?.candidateDigest === 'string' && evidence.candidateDigest.length > 0;

  if (!hasRecordedRepos && !hasCandidateDigest) {
    staleReasons.push('missing_candidate_binding');
  } else if (hasRecordedRepos && Array.isArray(currentManifest?.repositories)) {
    const currentByName = new Map(currentManifest.repositories.map((r) => [r.repository, r]));
    for (const [repoName, prev] of Object.entries(recordedRepos)) {
      const cur = currentByName.get(repoName);
      if (!cur) {
        staleReasons.push('repository_missing');
        continue;
      }
      if (prev.baseCommit !== cur.baseCommit) {
        staleReasons.push('base_rebased');
      }
      if (prev.sourceDigest !== cur.sourceDigest) {
        staleReasons.push('source_changed');
      }
      if (prev.testDigest !== cur.testDigest) {
        staleReasons.push('test_changed');
      }
      if (prev.contractDigest !== cur.contractDigest) {
        staleReasons.push('contract_changed');
      }
    }
    for (const cur of currentManifest.repositories) {
      if (!Object.hasOwn(recordedRepos, cur.repository)) {
        staleReasons.push('repository_added');
      }
    }
    if (hasCandidateDigest && currentManifest.manifestDigest && evidence.candidateDigest !== currentManifest.manifestDigest && staleReasons.length === 0) {
      staleReasons.push('candidate_changed');
    }
  } else if (
    hasCandidateDigest &&
    currentManifest?.manifestDigest &&
    evidence.candidateDigest !== currentManifest.manifestDigest
  ) {
    staleReasons.push('candidate_changed');
  }

  const uniqueReasons = [...new Set(staleReasons)];
  return {
    applicable: uniqueReasons.length === 0,
    staleReasons: uniqueReasons,
  };
}
