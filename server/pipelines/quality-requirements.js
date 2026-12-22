import path from 'node:path';
import { createHash } from 'node:crypto';
import { redactReviewText } from '../cli-naming-client.js';
import { createSafeDocReader } from './safe-doc-reader.js';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function invalid(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

const ALLOWED_DOC_EXT_RE = /\.(md|txt|json|ya?ml|proto|graphql|toml|xml)$/i;
const DOC_PATH_INPUT_RE = /^(?:docs\/)?(?:todos|specifications|integration|plans)\/[^\n]+\.md$/i;
const FILE_PATH_ONLY_RE = /^`?(?:[\w.-]+\/)+[\w.-]+(?:\.[a-z0-9]{1,8})?`?$/i;
const TEST_FILE_ONLY_RE = /^`?[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?`?$/i;
const GENERIC_WARNING_RE = /\b(?:remaining coverage|coverage warning|unverified remaining|synthetic coverage|no requirements found)\b/i;

function isNoiseItem(text) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length < 4) return true;
  if (trimmed.endsWith('?')) return true;
  if (FILE_PATH_ONLY_RE.test(trimmed)) return true;
  if (TEST_FILE_ONLY_RE.test(trimmed)) return true;
  if (GENERIC_WARNING_RE.test(trimmed)) return true;
  return false;
}

const ACCEPTANCE_SECTION_RE = /(?:acceptance|requirements?|criteria|verification|expected|inventions?|behaviour|behavior|contract|invariants?|must|checks?)/i;
const QUESTION_SECTION_RE = /(?:open questions?|questions?|notes?|references?|glossary|background|context|deviation|session notes)/i;
const REQ_ID_TOKEN = '(?:AC|REQ|R|FR|NFR|A|CHK)[-_]?\\d{1,4}';
const DECLARED_ID_RE = new RegExp(`^(?:\\[)?(${REQ_ID_TOKEN})(?:\\])?\\s*[:\\-–—]\\s*(.+)$`, 'i');
const TABLE_ID_RE = new RegExp(`^${REQ_ID_TOKEN}$`, 'i');
const SECRET_TOKEN_RE = /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._~+/-]{16,}=*)\b/g;

function normalizeText(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function redactSafeText(text) {
  return redactReviewText(text).replace(SECRET_TOKEN_RE, '[redacted]');
}

function parsePhaseNumber(section) {
  const m = section.match(/phase\s+(\d+)/i);
  return m ? Number(m[1]) : null;
}

function extractFromMarkdown(text, source, occurrences, declaredOccurrences, generated = false) {
  const requirements = [];
  let section = '';
  let lineNumber = 0;
  let fenced = false;

  for (const raw of text.split(/\r?\n/)) {
    lineNumber += 1;
    if (/^(?:```|~~~)/.test(raw.trim())) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;

    const stripped = raw.replaceAll('**', '').trim();
    if (!stripped) continue;

    if (/^#+\s+/.test(stripped)) {
      section = stripped.replace(/^#+\s+/, '').trim();
      continue;
    }

    if (QUESTION_SECTION_RE.test(section) && !ACCEPTANCE_SECTION_RE.test(section)) {
      continue;
    }

    let candidate = null;
    const bullet = stripped.match(/^[-*+]\s+(?:\[[ xX]\]\s*)?(.+)$/);
    if (bullet) {
      candidate = bullet[1].trim();
    } else if (/^\|/.test(stripped) && !/^\|[\s:-]+\|$/.test(stripped)) {
      const cells = stripped.split('|').slice(1, -1).map((c) => c.trim());
      if (cells.length >= 2 && TABLE_ID_RE.test(cells[0])) {
        candidate = `${cells[0]}: ${cells.slice(1).join(' — ')}`;
      }
    }

    if (!candidate) continue;

    const declared = candidate.match(DECLARED_ID_RE);
    const inAcceptanceSection = ACCEPTANCE_SECTION_RE.test(section);
    const phaseTask = generated && /^phase\s+\d+\b/i.test(section) && /^[-*+]\s+\[[ xX]\]\s+/.test(stripped);
    if (!declared && !inAcceptanceSection && !phaseTask) continue;

    const rawBody = declared ? declared[2].trim() : candidate;
    if (isNoiseItem(rawBody)) continue;

    const safeExcerpt = redactSafeText(normalizeText(rawBody)).slice(0, 1000);
    if (!safeExcerpt || isNoiseItem(safeExcerpt)) continue;

    const normKey = `${source.path}|${safeExcerpt.toLowerCase()}`;
    const occurrence = (occurrences.get(normKey) ?? 0) + 1;
    occurrences.set(normKey, occurrence);

    const declaredId = declared ? declared[1].toUpperCase() : null;
    let id;
    if (declaredId) {
      const idCount = (declaredOccurrences.get(declaredId) ?? 0) + 1;
      declaredOccurrences.set(declaredId, idCount);
      id = idCount === 1 ? declaredId : `${declaredId}#${idCount}`;
    } else {
      id = sha256(JSON.stringify([source.path, occurrence, safeExcerpt])).slice(0, 16);
    }

    const optional = /\boptional\b/i.test(section) || /^optional\b/i.test(rawBody);
    const critical = !optional && (
      /\b(?:critical|must|required|security|permission|auth|unauthorized|403|401|reject|integrity|data loss)\b/i.test(rawBody)
      || /\bcritical\b/i.test(section)
    );

    requirements.push({
      id,
      declaredId,
      occurrence,
      source: {
        path: source.path,
        digest: source.digest,
        section: section || null,
        line: lineNumber,
      },
      excerpt: safeExcerpt,
      expected: safeExcerpt,
      applicability: optional ? 'optional' : 'required',
      phase: parsePhaseNumber(section),
      critical,
      dependencyIds: [],
    });
  }

  return requirements;
}

function applyIdMappings(requirements, idMapping = [], previousRequirements = []) {
  if (!Array.isArray(idMapping) || idMapping.length === 0) return requirements;
  const prevById = new Map(previousRequirements.map((r) => [r.id, r]));
  return requirements.map((req) => {
    const match = idMapping.find((m) =>
      m && m.toSource === req.source.path && prevById.has(m.fromId)
      && prevById.get(m.fromId).excerpt === req.excerpt
    );
    if (!match) return req;
    return { ...req, id: match.toId || match.fromId };
  });
}

export async function extractRequirements(options) {
  const {
    input,
    progressFile = null,
    additionalFiles = [],
    idMapping = [],
    previousRequirements = [],
  } = options ?? {};

  if (typeof input !== 'string') invalid('Expected request input string');
  if (progressFile !== null && typeof progressFile !== 'string') invalid('Expected progressFile string or null');

  const { generatedPlan, ...ordinary } = options;
  const read = createSafeDocReader({ ...ordinary, label: 'requirement', allowedExtRe: ALLOWED_DOC_EXT_RE });
  const readExtra = generatedPlan === undefined ? read :
    createSafeDocReader({ ...options, label: 'requirement', allowedExtRe: ALLOWED_DOC_EXT_RE });
  const sources = new Map();
  const active = new Set();
  const requirements = [];
  const occurrences = new Map();
  const declaredOccurrences = new Map();
  const missingSources = [];

  async function visit(file, optional = false) {
    const normalized = path.posix.normalize(file);
    if (active.has(normalized)) invalid('Requirement document cycle');
    if (sources.has(normalized)) return;
    if (sources.size >= 48) invalid('Too many requirement documents');

    // Only the engine-supplied extra may open its exact generated filename.
    // Never normalise a traversal into a privileged path or elevate nested links.
    const loaded = optional ? await readExtra(file, true) : await read(normalized);
    if (!loaded) {
      missingSources.push(normalized);
      return;
    }

    sources.set(normalized, loaded.source);
    active.add(normalized);

    for (const raw of loaded.text.split(/\r?\n/)) {
      const line = raw.replaceAll('**', '').trim();
      const ref = line.match(
        /^(?:spec(?:ification)?|acceptance(?: criteria)?|integration(?: checklist)?|plan|todo)\s*:\s*`?([^`]+?\.md)`?$/i,
      );
      if (ref) {
        await visit(ref[1].trim());
      }
      for (const m of line.matchAll(/\[([^\]]*)\]\(([^)#]+\.md)(?:#[^)]*)?\)/gi)) {
        if (/^(?:https?:|\/\/)/i.test(m[2]) || !/spec|acceptance|integration|plan|todo/i.test(m[1])) continue;
        if (path.isAbsolute(m[2])) invalid('Expected relative document reference');
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(normalized), m[2]));
        // A work document normally links back to the todo its requirements came from. Its label
        // rarely says "todo" (for example "Implementation and acceptance"), so the todo's own
        // folder is the reliable sign that this is a back-reference rather than a reference loop.
        const backToTodo = /(?:^|\/)todos\/[^/]+\.md$/i.test(target);
        if (target !== normalized && active.has(target) && (/todo/i.test(m[1]) || backToTodo || (normalized.includes('integration/') && /spec/i.test(m[1])))) {
          continue;
        }
        await visit(target);
      }
    }

    if (/\.md$/i.test(normalized)) {
      requirements.push(...extractFromMarkdown(loaded.text, loaded.source, occurrences, declaredOccurrences,
        generatedPlan !== undefined && file === generatedPlan.notesDir + '/plan.md'));
    }

    active.delete(normalized);
  }

  const trimmedInput = input.trim();
  const inputIsDocPath = DOC_PATH_INPUT_RE.test(trimmedInput);

  if (progressFile !== null) {
    await visit(progressFile);
  } else if (inputIsDocPath) {
    await visit(trimmedInput);
  }

  for (const extra of additionalFiles) {
    if (typeof extra === 'string' && extra.trim()) {
      await visit(extra.trim(), true);
    }
  }

  if (trimmedInput && !inputIsDocPath) {
    const inlineSource = { path: 'request', digest: sha256(input) };
    requirements.push(...extractFromMarkdown(input, inlineSource, occurrences, declaredOccurrences));
  }

  const mapped = applyIdMappings(requirements, idMapping, previousRequirements);

  let coverage;
  if (missingSources.length > 0 && mapped.length === 0) {
    coverage = {
      status: 'unavailable',
      reason: `Referenced requirement sources are missing: ${missingSources.join(', ')}`,
      missingSources,
    };
  } else if (mapped.length === 0) {
    coverage = {
      status: 'missing',
      reason: sources.size === 0
        ? 'No linked specification or acceptance document; free-text request or plan pending.'
        : 'Linked documents contained no extractable acceptance criteria.',
      missingSources,
    };
  } else if (missingSources.length > 0) {
    coverage = {
      status: 'partial',
      reason: `Some referenced sources were unavailable: ${missingSources.join(', ')}`,
      missingSources,
    };
  } else {
    coverage = {
      status: 'complete',
      reason: null,
      missingSources: [],
    };
  }

  return {
    requirements: mapped,
    sources: [...sources.values()],
    coverage,
  };
}

export function compareRequirementSets(original = [], generated = [], ownerDecisions = []) {
  const genById = new Map(generated.map((r) => [r.id, r]));
  const origById = new Map(original.map((r) => [r.id, r]));
  const ownerApprovedByReq = new Map();

  for (const d of ownerDecisions) {
    if (d && d.actor === 'owner' && d.requirementId && ['defer', 'narrow', 'remove'].includes(d.action)) {
      ownerApprovedByReq.set(d.requirementId, d);
    }
  }

  const omissions = [];
  const weakened = [];
  const deferred = [];
  const added = [];

  for (const orig of original) {
    const next = genById.get(orig.id);
    const decision = ownerApprovedByReq.get(orig.id);
    if (!next) {
      if (decision) {
        deferred.push({ id: orig.id, excerpt: orig.excerpt, action: decision.action, reason: decision.reason ?? null });
      } else {
        omissions.push({ id: orig.id, excerpt: orig.excerpt, critical: Boolean(orig.critical) });
      }
      continue;
    }

    const reasons = [];
    if (orig.critical && !next.critical) reasons.push('criticality_downgraded');
    if (orig.applicability === 'required' && next.applicability !== 'required') reasons.push('applicability_weakened');
    if (orig.expected && next.expected && next.expected.length < orig.expected.length * 0.5 && !decision) {
      reasons.push('expected_narrowed');
    }
    if (reasons.length > 0 && !decision) {
      weakened.push({ id: orig.id, excerpt: orig.excerpt, reasons });
    }
  }

  for (const next of generated) {
    if (!origById.has(next.id)) {
      added.push({ id: next.id, excerpt: next.excerpt, critical: Boolean(next.critical) });
    }
  }

  return { omissions, weakened, deferred, added };
}
