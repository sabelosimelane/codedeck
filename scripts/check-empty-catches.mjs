#!/usr/bin/env node
/**
 * Check for the rule "never swallow errors silently" (CLAUDE.md): refuses an empty catch.
 * That is a `catch {}` block with nothing in it, and a promise handler with an empty body,
 * `.catch(() => {})` or `.then(ok, () => {})`. A catch that does something passes, and so does one
 * that says in a comment inside it why the error is safe to ignore.
 *
 * Run by CI (`.github/workflows/ci.yml`) and by `npm run check:catches`. With no arguments it
 * reads every JavaScript file Git tracks or would track; with arguments, those files.
 * Exits 1 when it finds one, or when a file cannot be read or parsed.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';

const SOURCE_FILE = /\.(js|jsx|mjs|cjs)$/;
const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression']);
const CALLS = new Set(['CallExpression', 'OptionalCallExpression']);
const MEMBERS = new Set(['MemberExpression', 'OptionalMemberExpression']);
/** Which argument of a promise method handles the rejection. */
const REJECTION_ARGUMENT = { catch: 0, then: 1 };
/** Node properties that are not child nodes. */
const NOT_CHILDREN = new Set(['loc', 'range', 'extra', 'leadingComments', 'trailingComments', 'innerComments']);

const isEmptyBlock = node => node?.type === 'BlockStatement'
  && node.body.length === 0 && node.directives.length === 0 && !node.innerComments?.length;

/** The name of the method a call invokes (`x.catch(...)`, `x?.catch(...)`, `x['catch'](...)`), or null. */
function calledMethod(node) {
  if (!CALLS.has(node.type) || !MEMBERS.has(node.callee?.type)) return null;
  const { property, computed } = node.callee;
  if (!computed && property.type === 'Identifier') return property.name;
  if (computed && property.type === 'StringLiteral') return property.value;
  return null;
}

/** What is wrong with one node, as `{ node, kind }`, or null. */
function emptyCatchAt(node) {
  if (node.type === 'CatchClause' && isEmptyBlock(node.body)) return { node, kind: 'empty catch block' };
  const method = calledMethod(node);
  if (method !== null && Object.hasOwn(REJECTION_ARGUMENT, method)) {
    const handler = node.arguments[REJECTION_ARGUMENT[method]];
    if (handler && FUNCTIONS.has(handler.type) && isEmptyBlock(handler.body)) {
      return { node: handler, kind: `empty .${method}() rejection handler` };
    }
  }
  return null;
}

function walk(node, visit) {
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (NOT_CHILDREN.has(key) || value === null || typeof value !== 'object') continue;
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child !== null && typeof child === 'object' && typeof child.type === 'string') walk(child, visit);
    }
  }
}

/**
 * The empty catches in one file's source, each as `{ line, column, kind }` (1-based), in file order.
 * `filename` chooses the grammar: `.cjs` is CommonJS, everything else an ES module; JSX is always read.
 * Throws a SyntaxError when the source cannot be parsed.
 */
export function findEmptyCatches(source, filename) {
  if (typeof source !== 'string') throw new TypeError('findEmptyCatches: the source must be a string');
  if (typeof filename !== 'string' || !filename) throw new TypeError('findEmptyCatches: the file name must be a non-empty string');
  const ast = parse(source, {
    sourceType: filename.endsWith('.cjs') ? 'commonjs' : 'module',
    sourceFilename: filename,
    plugins: ['jsx'],
  });
  const found = [];
  walk(ast.program, node => {
    const problem = emptyCatchAt(node);
    if (problem !== null) found.push({ line: problem.node.loc.start.line, column: problem.node.loc.start.column + 1, kind: problem.kind });
  });
  return found.sort((a, b) => a.line - b.line || a.column - b.column);
}

/** The JavaScript files of a checkout that Git tracks or would track (not ignored), relative to `root`. */
export function listSourceFiles(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new TypeError('listSourceFiles: root must be an absolute path');
  const output = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return output.split('\0').filter(file => SOURCE_FILE.test(file)).sort();
}

/**
 * Checks `files` (paths relative to `root`). Returns `{ problems, checked }`, where each problem
 * is one line of text to print. A file that cannot be read or parsed is a problem too.
 */
export function checkFiles(root, files) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new TypeError('checkFiles: root must be an absolute path');
  if (!Array.isArray(files)) throw new TypeError('checkFiles: files must be a list of paths');
  const problems = [];
  for (const file of files) {
    try {
      const source = readFileSync(path.resolve(root, file), 'utf8');
      for (const { line, column, kind } of findEmptyCatches(source, file)) problems.push(`${file}:${line}:${column}  ${kind}`);
    } catch (err) {
      problems.push(`${file}  could not be checked: ${err?.message || err}`);
    }
  }
  return { problems, checked: files.length };
}

function main(args) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const files = args.length > 0 ? args.map(file => path.relative(root, path.resolve(file))) : listSourceFiles(root);
  const { problems, checked } = checkFiles(root, files);
  if (problems.length === 0) {
    process.stdout.write(`check-empty-catches: ${checked} files, no empty catch\n`);
    return 0;
  }
  process.stderr.write(`${problems.join('\n')}\n\ncheck-empty-catches: ${problems.length} problem${problems.length === 1 ? '' : 's'} in ${checked} files.\n`
    + 'Never swallow errors silently (CLAUDE.md): handle the error, surface it, or say in a comment inside the catch why it is safe to ignore.\n');
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`check-empty-catches: could not run: ${err?.message || err}\n`);
    process.exitCode = 1;
  }
}
