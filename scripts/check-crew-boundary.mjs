#!/usr/bin/env node
/**
 * Keeps Crew removable (docs/specifications/2026-12-24-104004-crew-spec.md §3.2):
 *   B1  nothing under crew/ imports from server/, client/ or shared/;
 *   B2  nothing under server/, client/ or shared/ imports from crew/;
 *   B3  the words `crew` and `codedeck-crew` appear under server/, client/ and shared/ only in the
 *       files of §3.3 and in documentation.
 * Run by CI and by `npm run check:crew`. Exits 1 on a crossing, or when a file cannot be checked.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';

const APPLICATION = ['server', 'client', 'shared'];
const APPLICATION_PACKAGES = new Set(['codedeck-server', 'codedeck-client']);
const CREW_PACKAGE = 'codedeck-crew';
const ALLOWED_WORD = new Set([
  'server/agent-profiles/crew.js',
  'server/agent-profiles/index.js',
  'server/__tests__/crew-profile.test.js',
  'server/__tests__/crew-live.test.js',
  // The owner's settings of it: they ask the crew program and hold none of its rules.
  'server/crew-settings.js',
  'server/__tests__/managed-development.test.js',
  // Resume against the real waiting line of its profile.
  'server/__tests__/pipeline-run-engine.test.js',
  // The local run report uses the CLI bridge. No application code imports the package.
  'shared/component-performance.mjs',
  'server/__tests__/component-api.test.js',
  'server/__tests__/component-performance.test.js',
  'server/__tests__/attribution-premises.test.js',
  'server/pipelines/component-performance.js',
  'client/src/components/pipelines/builder/ComponentPerformance.jsx',
  'client/src/components/pipelines/builder/__tests__/ComponentPerformance.test.jsx',
  'shared/crew-performance.mjs',
  'shared/crew-quality.mjs',
  'server/pipelines/repair-reviews.js',
  'server/pipelines/effort-reviews.js',
  'server/__tests__/historical-effort-premises.test.js',
  'server/__tests__/repair-accountability-premises.test.js',
  'server/__tests__/verify-three-premises.test.js',
  'client/src/components/pipelines/builder/CrewRepairReview.jsx',
  'server/pipelines/crew-quality.js',
  'server/pipelines/quality-metrics.js',
  'server/__tests__/quality-metrics.test.js',
  'server/pipelines/verifier-trace.js',
  'server/__tests__/verifier-trace-premises.test.js',
  'server/__tests__/crew-quality.test.js',
  'server/__tests__/crew-quality-premises.test.js',
  'server/__tests__/crew-quality-findings.test.js',
  'client/src/components/pipelines/builder/__tests__/CrewQuality.test.jsx',
  'client/src/components/pipelines/builder/CrewQuality.jsx',
  'client/src/components/pipelines/builder/__tests__/WorkflowPerformance.test.jsx',
  'server/__tests__/crew-performance.test.js',
  'client/src/components/pipelines/builder/WorkflowPerformance.jsx',
  'client/src/components/pipelines/builder/CrewPerformance.jsx',
  'client/src/components/pipelines/builder/__tests__/CrewPerformance.test.jsx',
  'client/e2e/workflow-performance.mjs',
  // Who started the runs of a profile and how each did, from what the crew program answers.
  'shared/crew-starters.mjs',
  'server/pipelines/crew-starters.js',
  'server/__tests__/crew-starters.test.js',
  'server/__tests__/crew-starters-api.test.js',
  'client/src/components/pipelines/CrewStarters.jsx',
  'client/src/components/pipelines/__tests__/CrewStarters.test.jsx',
  'server/routes/crew-settings.js',
  'server/index.js',
  'server/__tests__/crew-settings.test.js',
  'server/__tests__/adaptive-intake-profile.test.js',
  'server/__tests__/adaptive-staffing-adapter.test.js',
  'server/__tests__/adaptive-reuse-page.test.js',
  'server/__tests__/adaptive-reuse-journey.test.js',
  'server/__tests__/adaptive-recovery-adapter.test.js',
  'server/__tests__/adaptive-recovery-journey.test.js',
  'server/__tests__/helpers/adaptive-recovery-journey.js',
  // Names the path of one of its tests as release proof; it calls nothing there.
  'server/pipelines/adaptive-definition.js',
  'server/__tests__/adaptive-journeys.test.js',
  'server/__tests__/helpers/adaptive-journeys.js',
  'server/__tests__/adaptive-staffing-journey.test.js',
  'server/__tests__/crew-settings-quality-live.test.js',
  'client/src/utils/crewSettings.js',
  'client/src/components/pipelines/CrewSettings.jsx',
  'client/src/components/pipelines/AgentSettings.jsx',
  'client/src/components/pipelines/__tests__/CrewSettings.test.jsx',
  // The suggestion advisor may not touch the folder where the crew program keeps its state.
  'server/prompt-suggestions/isolation.js',
  'server/__tests__/suggestion-inference-isolation.test.js',
  // They render AgentSettings.jsx, so they must stand in for the crew settings it shows.
  'client/src/components/pipelines/__tests__/SuggestionSettings.test.jsx',
  'client/src/components/pipelines/__tests__/SuggestionSettingsFlow.test.jsx',
  'client/e2e/helpers/suggestion-stage.mjs',
  // The dialog asks for the crew settings, which these journeys answer as switched off.
  'client/e2e/adaptive-intake.mjs',
  'client/src/components/pipelines/__tests__/AdaptiveIntakeFlow.test.jsx',
]);
const SOURCE_FILE = /\.(js|jsx|mjs|cjs)$/;
const DOCUMENT = /\.md$/i;
const NOT_CHILDREN = new Set(['loc', 'range', 'extra', 'leadingComments', 'trailingComments', 'innerComments']);

/** True for the word on its own or as one part of a name: `isCrew`, `CREW_TOKEN`, not `screw`. */
const holdsWord = line => (line.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) ?? [])
  .some(part => /^crews?$/i.test(part));

function literal(node) {
  if (node?.type === 'StringLiteral') return node.value;
  // A computed path still says where it starts.
  if (node?.type === 'TemplateLiteral') return node.quasis[0].value.cooked;
  return null;
}

function specifierOf(node) {
  if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression'].includes(node.type)) {
    return literal(node.source);
  }
  if (node.type === 'CallExpression'
    && (node.callee.type === 'Import' || (node.callee.type === 'Identifier' && node.callee.name === 'require'))) {
    return literal(node.arguments[0]);
  }
  return null;
}

function imports(source, filename) {
  const ast = parse(source, {
    sourceType: filename.endsWith('.cjs') ? 'commonjs' : 'module',
    plugins: ['jsx'],
    createImportExpressions: true,
  });
  const found = [];
  const walk = node => {
    const specifier = specifierOf(node);
    if (specifier !== null) found.push({ specifier, line: node.loc.start.line });
    for (const [key, value] of Object.entries(node)) {
      if (NOT_CHILDREN.has(key) || value === null || typeof value !== 'object') continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child !== null && typeof child === 'object' && typeof child.type === 'string') walk(child);
      }
    }
  };
  walk(ast.program);
  return found;
}

/** The top folder, or package, an import leads to. */
function destination(root, file, specifier) {
  if (specifier.startsWith('.') || path.isAbsolute(specifier)) {
    return path.relative(root, path.resolve(root, path.dirname(file), specifier)).split(path.sep)[0];
  }
  const name = specifier.split('/')[0];
  if (name === CREW_PACKAGE) return 'crew';
  return APPLICATION_PACKAGES.has(name) ? name.slice('codedeck-'.length) : null;
}

function checkWord(file, source, problems) {
  if (DOCUMENT.test(file) || ALLOWED_WORD.has(file) || source.includes('\0')) return;
  source.split('\n').forEach((text, index) => {
    if (holdsWord(text)) problems.push(`${file}:${index + 1}  B3 the word "crew" outside the files that may hold it`);
  });
}

/** Compare only the proposed piece with its integration parent. Reading the
 * committed blobs avoids following symlinks or checking an uncommitted edit. */
export function checkChangedB3(root, base) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new TypeError('checkChangedB3: root must be an absolute path');
  if (typeof base !== 'string' || !/^[0-9a-f]{40}$/.test(base)) throw new TypeError('expected a full integration commit in CREW_INTEGRATION');
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const head = git('rev-parse', '--verify', 'HEAD').trim();
  const files = git('diff', '--name-only', '--no-renames', '--diff-filter=AMT', '-z', base, head, '--', ...APPLICATION);
  const problems = [];
  for (const file of files.split('\0').filter(Boolean)) {
    checkWord(file, git('cat-file', 'blob', `${head}:${file}`), problems);
  }
  return problems;
}

export function checkBoundary(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new TypeError('checkBoundary: root must be an absolute path');
  const files = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean).sort();
  const problems = [];
  for (const file of files) {
    const top = file.split('/')[0];
    const inCrew = top === 'crew';
    // A tracked file that was deleted and not yet committed has nothing to check.
    if ((!inCrew && !APPLICATION.includes(top)) || !existsSync(path.join(root, file))) continue;
    try {
      const source = readFileSync(path.join(root, file), 'utf8');
      if (source.includes('\0')) continue; // binary
      if (SOURCE_FILE.test(file)) {
        for (const { specifier, line } of imports(source, file)) {
          const to = destination(root, file, specifier);
          if (inCrew && APPLICATION.includes(to)) problems.push(`${file}:${line}  B1 crew/ imports from ${to}/: ${specifier}`);
          if (!inCrew && to === 'crew') problems.push(`${file}:${line}  B2 ${top}/ imports from crew/: ${specifier}`);
        }
      }
      if (!inCrew) checkWord(file, source, problems);
    } catch (error) {
      problems.push(`${file}  could not be checked: ${error?.message || error}`);
    }
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const focused = args.length === 1 && args[0] === '--changed-b3';
    if (args.length && !focused) throw new Error('usage: check-crew-boundary.mjs [--changed-b3]');
    const problems = focused ? checkChangedB3(process.cwd(), process.env.CREW_INTEGRATION)
      : checkBoundary(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
    if (problems.length === 0) process.stdout.write(focused ? 'check-crew-boundary: changed files passed B3\n'
      : 'check-crew-boundary: no crossing between crew/ and the application\n');
    else {
      process.stderr.write(`${problems.join('\n')}\n\ncheck-crew-boundary: ${problems.length} problem(s).\n`);
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`check-crew-boundary: could not run: ${error?.message || error}\n`);
    process.exitCode = 1;
  }
}
