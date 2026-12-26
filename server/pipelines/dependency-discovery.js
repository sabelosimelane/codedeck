import path from 'node:path';
import { createHash } from 'node:crypto';
import { redactReviewText } from '../cli-naming-client.js';
import { createSafeDocReader, isBackReference } from './safe-doc-reader.js';
import { LEFT_TO_A_PERSON } from '../../shared/workflow-capabilities.mjs';

const digest = (data) => createHash('sha256').update(data).digest('hex');
function invalid(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

const reader = (options) => createSafeDocReader({
  ...options,
  label: 'dependency',
  allowedExtRe: /\.(md|json|ya?ml|proto|graphql|toml|xml|[cm]?[tj]s)$/i,
});

export function isContractEvidence(name, text) {
  if (!text.trim() || /\b(?:mocks?|fakes?|stubs?)\b/i.test(name)) return false;
  if (!/\.json$/i.test(name)) return true;
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && Object.keys(parsed).length > 0;
  } catch {
    return false;
  }
}

export async function readContract(options) {
  const file = await reader(options)(options.path);
  if (!isContractEvidence(options.path, file.text)) invalid('Expected a nonempty independent contract');
  return file.source;
}

const descriptors = [
  'package.json',
  'pom.xml',
  'pyproject.toml',
  'compose.yml',
  'docker-compose.yml',
  'vitest.config.js',
  'vitest.config.ts',
  'playwright.config.ts',
];

// A task worded for a person. No agent will report it as a missing service or account, so without this
// the owner would first hear of it from the run.
const forAPerson = /\b(?:by hand|manually|(?:the )?owner (?:confirms?|checks?|verif(?:y|ies)|tests?|tries|approves?|signs? off)|(?:real|physical|actual) (?:(?:android|ios) )?(?:phone|device|iphone|ipad|tablet|watch|account|recipient|customer)|(?:in|on|against) production(?! (?:modes?|builds?|bundles?|code|config\w*)\b))\b/i;

const contractFile = /\.(?:json|ya?ml|proto|graphql|xml)$/i;
const safeField = value => value.length > 0 && value.length <= 500 &&
  !/[\x00-\x1f]/.test(value) && redactReviewText(value) === value;

// Keep line numbers stable while excluding examples from both rollout policy and declarations.
function documentLines(text) {
  let fence = null;
  return text.split(/\r?\n/).map(raw => {
    const line = raw.trim();
    if (fence) {
      if (fence.test(line)) fence = null;
      return '';
    }
    const marker = line.match(/^(?:`{3,}|~{3,})/)?.[0];
    if (!marker) return line.replaceAll('**', '');
    fence = new RegExp('^' + marker[0] + '{' + marker.length + ',}$');
    return '';
  });
}

// This section defines checks, never owner dispositions or passing evidence.
function specificationDecision(line, file, lineNumber, labels) {
  const reject = reason => invalid(
    'Invalid dependency decision in ' + redactReviewText(file) + ' at line ' + lineNumber + '. ' + reason);
  const row = line.match(/^[-*+]\s+(Local check|Contract|Optional dependency|Required dependency):\s*(.*)$/i);
  if (!row) reject('Use a Local check, Contract, Optional dependency or Required dependency bullet.');
  const kind = row[1].toLowerCase();
  const fields = row[2].replaceAll('`', '').split('|').map(field => field.trim());
  const local = kind === 'local check';
  const names = local ? ['name', 'method', 'expected result'] : [kind === 'contract' ? 'contract path' : 'name'];
  if (fields.length !== names.length) reject('Expected ' + names.join(' | ') + '.');
  fields.forEach((field, index) => {
    if (!safeField(field)) reject('Expected a non-sensitive ' + names[index] + ' of 1–500 characters.');
  });
  const [label, method, expected] = fields;
  if (kind === 'contract' && !contractFile.test(label))
    reject('Expected a JSON, YAML, Protobuf, GraphQL or XML contract path.');
  if (labels.has(label.toLowerCase())) reject('Duplicate name or path. Use one row per dependency.');
  labels.add(label.toLowerCase());
  return { label, local, critical: kind !== 'optional dependency', contract: kind === 'contract',
    check: local ? method + '. Expected result: ' + expected : null };
}

export async function discoverDependencies(options) {
  const { input, progressFile } = options;
  const { generatedPlan, ...ordinary } = options;
  const read = reader(ordinary);
  const readProgress = generatedPlan === undefined ? read : reader(options);
  if (typeof input !== 'string' || (progressFile !== null && typeof progressFile !== 'string'))
    invalid('Expected request and progress document');
  const sources = new Map();
  const active = new Set();
  const dependencies = [];
  async function visit(file, load = read) {
    if (active.has(file)) invalid('Dependency document cycle');
    if (sources.has(file)) return;
    if (sources.size >= 48) invalid('Too many dependency documents');
    const { text, source } = await load(file);
    sources.set(file, source);
    active.add(file);
    await inspect(text, file);
    active.delete(file);
  }

  async function inspect(text, file) {
    let section = '';
    let lineNumber = 0;
    const decisionLabels = new Set();
    const lines = documentLines(text);
    const rollout = lines.some(line => /not a phase gate|optional rollout/i.test(line));
    // Only the document's status before the first subsection or list can mark a checklist as tracking only.
    const header = lines.find(line => /^(?:status:|##|[-*+]\s)/i.test(line));
    const trackingOnly = header !== undefined && /(?:^|\/)integration\//i.test(file) &&
      /^status:\s*tracking only(?:$|\.(?:\s|$))/i.test(header);
    for (const line of lines) {
      lineNumber++;
      if (!line) continue;
      if (line.startsWith('#')) {
        section = line.replace(/^#+\s*/, '');
        continue;
      }
      const decision = file && /^dependency decisions$/i.test(section)
        ? specificationDecision(line, file, lineNumber, decisionLabels) : null;
      const reference = line.match(
        /^(spec(?:ification)?|integration(?: checklist)?|todo)\s*:\s*`?([^\x60]+?\.md)`?$/i,
      );
      if (reference && !isBackReference({
        label: reference[1], file, target: path.posix.normalize(reference[2]), active,
      })) await visit(reference[2]);
      for (const m of line.matchAll(/\[([^\]]*)\]\(([^)#]+\.md)(?:#[^)]*)?\)/gi)) {
        if (/^(?:https?:|\/\/)/i.test(m[2]) || !/spec|integration|todo/i.test(m[1])) continue;
        if (path.isAbsolute(m[2])) invalid('Expected relative document reference');
        const target = path.join(file ? path.dirname(file) : '.', m[2]);
        if (isBackReference({ label: m[1], file, target, active, linkPrefix: line.slice(0, m.index) })) continue;
        await visit(target);
      }

      const item = line.replace(/^[-*+]\s+(?:\[ \]\s*)?/, '');
      const declared = item.match(
        /^(?:(critical|required|optional)\s+)?(dependency|contract|requires?)\s*:\s*(.*)$/i,
      );
      const listed =
        /^[-*+]\s/.test(line) && /^(?:(?:critical|required|optional) )?dependencies$/i.test(section);
      const open =
        /^[-*+]\s+\[ \]/.test(line) &&
        (/integration\//i.test(file) || /external checks|integration checklist/i.test(section));
      const inferred =
        /\b(?:requires?|needs?|depends on)\s+(?:(?:an?|the|real|physical|external|local|live|remote|test|consumer|third-party)\s+){0,4}(?:device|provider|account|api|service|schema|contract|fixture|credential|environment)\b/i.test(
          item,
        );
      const ownerSection = /^owner checks$/i.test(section);
      const done = /^[-*+]\s+\[x\]/i.test(line);
      if (ownerSection && done) continue;
      const byHand = !decision && !declared && !listed && !open && !inferred && /^[-*+]\s/.test(line) && !done &&
        (ownerSection || (/^[-*+]\s+\[ \]/.test(line) && forAPerson.test(item)));
      if (!decision && !declared && !listed && !open && !inferred && !byHand) continue;
      const label = decision?.label ?? (declared ? declared[3] : item).replaceAll('`', '').trim();
      if (!safeField(label))
        invalid('Expected safe dependency label at line ' + lineNumber);
      const rolloutCheck = open && (rollout || (trackingOnly && !listed));
      const followUp = !declared && (rolloutCheck || ownerSection || byHand);
      const critical = decision?.critical ?? (!/^optional/i.test(declared?.[1] ?? section) && !followUp);
      const afterRun = followUp && !decision;
      const contract = decision?.contract ?? (declared?.[2].toLowerCase() === 'contract');
      let available = decision?.local === true;
      if (contract && contractFile.test(label)) {
        const doc = await read(label, true);
        if (doc) {
          sources.set(label, doc.source);
          available = isContractEvidence(label, doc.text);
        }
      }
      const source = (file || 'request') + ':' + lineNumber;
      dependencies.push({
        id: digest(JSON.stringify(decision?.local ? [source, label, critical, decision.check] : [source, label, critical])),
        label,
        source,
        critical,
        available,
        check: decision?.check ?? (afterRun ? LEFT_TO_A_PERSON : contract ? 'Compare the consumer contract with the actual payload' : 'Verify ' + label),
        reason: afterRun ? 'Left to a person. The run does not wait for it.' : decision?.local ? 'Local check specified. Passing evidence still required.' : available
          ? 'Local evidence located. Compatibility still requires verification.'
          : 'No independent local proof identified.',
      });
    }
  }

  await inspect(input, '');
  if (progressFile !== null) await visit(progressFile, readProgress);
  else if (/^(?:docs\/)?(?:todos|specifications|integration|plans)\/[^\n]+\.md$/i.test(input)) await visit(input);
  for (const root of options.roots) {
    const readDescriptor = reader({ ...ordinary, roots: [root] });
    for (const name of descriptors) {
      const doc = await readDescriptor(name, true);
      if (!doc) continue;
      const key = options.roots.length > 1 ? options.roots.indexOf(root) + '/' + name : name;
      sources.set(key, { ...doc.source, path: key });
      if (name !== 'package.json') continue;
      let manifest;
      try {
        manifest = JSON.parse(doc.text);
      } catch {
        invalid('Invalid package manifest JSON');
      }
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
        invalid('Expected a package manifest');
      if (!Object.hasOwn(manifest, 'dependencies')) continue;
      const entries = manifest.dependencies;
      if (!entries || typeof entries !== 'object' || Array.isArray(entries))
        invalid('Expected package dependencies');
      for (const [label, version] of Object.entries(entries)) {
        if (!label.trim() || typeof version !== 'string' || !version.trim())
          invalid('Expected package dependency and version');
        if (!version.startsWith('file:')) continue;
        if (!/^[@\w./-]+$/.test(label)) invalid('Invalid local package name');
        dependencies.push({
          id: digest(JSON.stringify([key, label, version])),
          label,
          source: key,
          critical: true,
          available: false,
          check: 'Verify local package ' + label,
          reason: 'A local file dependency requires an independent availability check.',
        });
      }
    }
  }
  return { dependencies, sources: [...sources.values()] };
}
