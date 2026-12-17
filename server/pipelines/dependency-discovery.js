import path from 'node:path';
import { createHash } from 'node:crypto';
import { redactReviewText } from '../cli-naming-client.js';
import { createSafeDocReader } from './safe-doc-reader.js';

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
    const rollout = /not a phase gate|optional rollout/i.test(text);
    for (const raw of text.split(/\r?\n/)) {
      lineNumber++;
      const line = raw.replaceAll('**', '').trim();
      if (line.startsWith('#')) section = line.replace(/^#+\s*/, '');
      const reference = line.match(
        /^(?:spec(?:ification)?|integration(?: checklist)?|todo)\s*:\s*`?([^\x60]+?\.md)`?$/i,
      );
      if (reference) await visit(reference[1]);
      for (const m of line.matchAll(/\[([^\]]*)\]\(([^)#]+\.md)(?:#[^)]*)?\)/gi)) {
        if (/^(?:https?:|\/\/)/i.test(m[2]) || !/spec|integration|todo/i.test(m[1])) continue;
        if (path.isAbsolute(m[2])) invalid('Expected relative document reference');
        const target = path.join(file ? path.dirname(file) : '.', m[2]);
        // A navigation link to an already inspected parent is not a new input.
        if (
          target !== file &&
          active.has(target) &&
          (/todo/i.test(m[1]) || (file.includes('integration/') && /spec/i.test(m[1])))
        )
          continue;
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
      if (!declared && !listed && !open && !inferred) continue;
      const label = (declared ? declared[3] : item).replaceAll('`', '').trim();
      if (!label || label.length > 500 || redactReviewText(label) !== label || /[\x00-\x1f]/.test(label))
        invalid('Expected safe dependency label at line ' + lineNumber);
      const critical = !/^optional/i.test(declared?.[1] ?? section) && !(rollout && open && !declared);
      const contract = declared?.[2].toLowerCase() === 'contract';
      let available = false;
      if (contract && /\.(?:json|ya?ml|proto|graphql|xml)$/i.test(label)) {
        const doc = await read(label, true);
        if (doc) {
          sources.set(label, doc.source);
          available = isContractEvidence(label, doc.text);
        }
      }
      const source = (file || 'request') + ':' + lineNumber;
      dependencies.push({
        id: digest(JSON.stringify([source, label, critical])),
        label,
        source,
        critical,
        available,
        check: contract ? 'Compare the consumer contract with the actual payload' : 'Verify ' + label,
        reason: available
          ? 'Local evidence located. Compatibility still requires verification.'
          : 'No independent local proof identified.',
      });
    }
  }

  await inspect(input, '');
  if (progressFile !== null) await visit(progressFile, readProgress);
  else if (/^(?:docs\/)?(?:todos|specifications|integration)\/[^\n]+\.md$/i.test(input)) await visit(input);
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
