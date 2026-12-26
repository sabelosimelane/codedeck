import { isUuid } from '../../shared/pipeline-definitions.mjs';
import localFs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export const SECRET_PATH_RE = /(?:credential|private[-_ ]?key|secret|service[-_ ]?account|password|token|\.env\b|\bkeys?\.)/i;

function invalid(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

const specification = /^docs\/specifications\/[^/]+\.md$/i;

/**
 * Whether a reference only points back at a document already being read, which is navigation and
 * not a reference loop: any document naming its todo, or an integration checklist naming its
 * specification, or a spec citing an amendment. `label` is the link's text or the name before the
 * colon. The todo's folder counts too, because a link to it rarely says "todo" (for example "Delivery plan").
 */
export function isBackReference({ label, file, target, active, linkPrefix }) {
  if (target === file || !active.has(target)) return false;
  // Only the link immediately following the amendment marker is a citation.
  if (specification.test(file) && specification.test(target) && /\bspec(?:ification)?\b/i.test(label)
    && typeof linkPrefix === 'string' && /(?:^Amends:|\bAmended by)\s*$/i.test(linkPrefix)) return true;
  return /todo/i.test(label) || /(?:^|\/)todos\/[^/]+\.md$/i.test(target) ||
    (/(?:^|\/)integration\//.test(file) && /spec/i.test(label));
}

export function createSafeDocReader({
  roots,
  host,
  fs,
  label = 'document',
  runEvidence,
  generatedPlan,
  allowedExtRe = /\.(md|json|ya?ml|proto|graphql|toml|xml|[cm]?[tj]s)$/i,
}) {
  const cap = label.charAt(0).toUpperCase() + label.slice(1);
  if (typeof host !== 'string' || !host.trim()) invalid(`Expected ${label} host`);
  if (
    !Array.isArray(roots) ||
    roots.length === 0 ||
    roots.some((root) => typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0'))
  ) {
    invalid(`Expected absolute ${label} roots`);
  }
  const { notesDir, root: evidenceRoot } = runEvidence ?? {};
  if (runEvidence !== undefined && (
    label !== 'evidence' || !roots.includes(evidenceRoot) ||
    typeof notesDir !== 'string' || !/^\.codedeck\/runs\/[a-f0-9]{8}$/.test(notesDir)
  )) invalid('Invalid run evidence scope');
  if (generatedPlan !== undefined && (
    !['requirement', 'dependency'].includes(label) || host !== 'local' ||
    !isUuid(generatedPlan?.runId) || generatedPlan.root !== roots[0] ||
    generatedPlan.notesDir !== '.codedeck/runs/' + generatedPlan.runId.slice(0, 8)
  )) invalid('Invalid generated plan scope');
  if (host === 'local' && fs === undefined) fs = localFs;
  if (!fs || !['lstat', 'realpath', 'readFile'].every((key) => typeof fs[key] === 'function')) {
    invalid(`${cap} filesystem unavailable`, 503);
  }

  return async function read(relative, optional = false) {
    // Exempt only the exact run prefix from hidden-name validation. Inspect
    // every path component, including .codedeck, from the authorised root.
    const scoped = runEvidence !== undefined && typeof relative === 'string' && relative.startsWith(notesDir + '/');
    // Plan capture gets a single file, never the evidence reader's whole folder.
    const plan = generatedPlan !== undefined && relative === generatedPlan.notesDir + '/plan.md';
    const suffix = scoped ? relative.slice(notesDir.length + 1) : plan ? 'plan.md' : relative;
    if (
      typeof relative !== 'string' ||
      !relative ||
      relative.length > 512 ||
      /[\\\x00-\x1f]/.test(relative) ||
      path.isAbsolute(relative) ||
      suffix.split('/').some((part) => !part || part.startsWith('.')) ||
      SECRET_PATH_RE.test(relative)
    ) {
      if (runEvidence && !scoped && typeof relative === 'string' && relative.startsWith('.codedeck/runs/'))
        invalid(`Unsafe ${label} file reference: use the current run folder ${notesDir}/`);
      invalid(`Unsafe ${label} file reference: use a non-sensitive relative path without hidden or traversal segments`);
    }
    if (!allowedExtRe.test(relative)) {
      const ext = path.extname(relative);
      const reason = !ext ? 'missing extension' : 'unsupported extension' + (/^\.[a-z0-9_-]{1,24}$/i.test(ext) ? ' ' + ext : '');
      invalid(`Unsafe ${label} file reference: ${reason}. Cite a supported text file such as .md or .json`);
    }

    for (const [index, root] of roots.entries()) {
      if ((scoped && root !== evidenceRoot) || (plan && root !== generatedPlan.root)) continue;
      let current = root;
      let stat;
      try {
        for (const segment of relative.split('/')) {
          current = path.join(current, segment);
          stat = await fs.lstat(current);
          if (stat.isSymbolicLink()) invalid(`${cap} path contains a symlink`);
        }
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        if (error.status) throw error;
        invalid(`Cannot inspect ${label} file`, 503);
      }

      if (!stat.isFile() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size) || stat.size > 1_048_576) {
        invalid(`Expected a single regular ${label} file of at most 1 MiB`);
      }

      let bytes;
      try {
        const canonical = await fs.realpath(root);
        if ((await fs.realpath(current)) !== path.join(canonical, relative)) {
          invalid(`${cap} file outside authorised root`);
        }
        bytes = await fs.readFile(current);
      } catch (error) {
        if (error.status) throw error;
        invalid(`Cannot read ${label} file`, 503);
      }

      if (!Buffer.isBuffer(bytes) || bytes.length !== stat.size) {
        invalid(`${cap} file changed during inspection`, 409);
      }
      const text = bytes.toString('utf8');
      if (text.includes('\0') || text.includes('\ufffd')) {
        invalid(`Expected UTF-8 ${label} text`);
      }
      return {
        text,
        source: { path: roots.length > 1 ? `${index}/${relative}` : relative, digest: sha256(bytes) },
      };
    }

    if (!optional) invalid(`Required ${label} file missing: ${relative}`);
    return null;
  };
}
