import { createHash } from 'node:crypto';
import { z } from 'zod';

const text = z.string().regex(/^[^\x00-\x1f\x7f]+$/).refine(value => value.trim().length > 0);
const relative = text.refine(value => !value.includes('\\') && !value.split('/').some(part => !part || part === '.' || part === '..'));
const inputPath = text.refine(value => relative.safeParse(value.replace(/^\.\//, '')).success);
const commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const identity = {
  repository: text,
  worktreePath: text.refine(value => value.startsWith('/') && !value.split('/').some(part => part === '.' || part === '..')),
  baseCommit: commit.nullable(),
  originalBaseCommit: commit.nullable(),
};
const request = z.strictObject({
  repositories: z.array(z.strictObject({
    ...identity, requiredInputs: z.array(inputPath), progressFile: inputPath.nullable(),
  })).min(1),
  environment: z.strictObject({ host: text, node: text, platform: text, arch: text }).optional(),
  releaseNotes: z.boolean().optional(),
});

const fileDigest = z.union([digest, z.literal('DELETED')]);
const changes = z.array(z.strictObject({ path: relative, digest: fileDigest }));
const repository = z.strictObject({
  ...identity,
  headCommit: commit.nullable(), movedCommit: commit.nullable(), baseChanged: z.boolean(),
  upstreamOnlyCommits: z.array(commit), inheritedUncommitted: z.boolean(),
  committedFiles: changes, stagedFiles: changes, unstagedFiles: changes, untrackedFiles: changes,
  sourceDigest: digest.nullable(), testDigest: digest.nullable(), contractDigest: digest.nullable(),
  acceptanceDigest: digest.nullable(), complete: z.boolean(),
  inputFiles: z.array(z.strictObject({ path: relative, digest: z.union([fileDigest, z.literal('UNCOMPARED')]) })),
});
const response = z.strictObject({
  version: z.literal(1), complete: z.boolean(), missingInputs: z.array(text),
  manifestDigest: digest.nullable(), progressRetryDigest: digest.nullable(), repositories: z.array(repository).min(1),
});

function requireField(valid, field) {
  if (!valid) throw new Error(`Invalid remote candidate manifest ${field}`);
}

function checked(schema, value, field) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) requireField(false, [field, ...parsed.error.issues[0].path].join('.'));
  return parsed.data;
}

function checkRepository(repo, expected, index) {
  const check = (valid, field) => requireField(valid, `repositories[${index}].${field}`);
  for (const key of Object.keys(identity)) check(repo[key] === expected[key], key);
  for (const key of ['headCommit', 'sourceDigest', 'testDigest', 'contractDigest']) {
    check((repo[key] !== null) === repo.complete, key);
  }
  check((repo.complete && expected.progressFile !== null) || repo.acceptanceDigest === null, 'acceptanceDigest');
  check(repo.baseChanged === Boolean(repo.complete && repo.baseCommit && repo.originalBaseCommit
    && repo.baseCommit !== repo.originalBaseCommit), 'baseChanged');
  check(repo.inheritedUncommitted === Boolean(repo.stagedFiles.length || repo.unstagedFiles.length || repo.untrackedFiles.length),
    'inheritedUncommitted');
  const inputs = new Set(repo.inputFiles.map(file => file.path));
  check(inputs.size === repo.inputFiles.length, 'inputFiles');
  for (const list of [repo.committedFiles, repo.stagedFiles, repo.unstagedFiles, repo.untrackedFiles]) {
    check(list.every(file => inputs.has(file.path)), 'inputFiles');
  }
}

/** Reproduce the version 1 identity from the returned digests and the environment we requested. */
function candidateDigest(repositories, environment = {}) {
  const identity = repositories.map(({ repository, baseCommit, originalBaseCommit, acceptanceDigest,
    sourceDigest, testDigest, contractDigest }) =>
    ({ repository, baseCommit, originalBaseCommit, acceptanceDigest, sourceDigest, testDigest, contractDigest }));
  return createHash('sha256').update(JSON.stringify({ version: 1, repositories: identity, checkParameters: {}, environment })).digest('hex');
}

/** Only plain manifest inputs cross the transport. Reject a reply for a different candidate. */
export async function buildRemoteManifest(remoteManifest, options) {
  const inputs = checked(request, options, 'request');
  const expected = inputs.repositories.toSorted((a, b) => a.repository.localeCompare(b.repository));
  for (const field of ['repository', 'worktreePath']) {
    requireField(new Set(expected.map(repo => repo[field])).size === expected.length, `request.repositories.${field}`);
  }
  const manifest = checked(response, await remoteManifest(options), 'response');
  const { repositories, complete, missingInputs, manifestDigest, progressRetryDigest } = manifest;
  requireField(repositories.length === expected.length, 'repositories');
  repositories.forEach((repo, i) => checkRepository(repo, expected[i], i));
  requireField(missingInputs.every(item => expected.some(repo => item.startsWith(repo.repository + ':')
    && relative.safeParse(item.slice(repo.repository.length + 1)).success)), 'missingInputs');
  requireField(complete === (missingInputs.length === 0 && repositories.every(repo => repo.complete)), 'complete');
  requireField(manifestDigest === (complete ? candidateDigest(repositories, inputs.environment) : null), 'manifestDigest');
  requireField(progressRetryDigest === null || (complete && expected.filter(repo => repo.progressFile !== null).length === 1),
    'progressRetryDigest');
  return manifest;
}
