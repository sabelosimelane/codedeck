// The inventory is derived from the code. Rules and expected outcomes are reviewed separately.
import { parse } from '@babel/parser';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { faults } from './workflow-faults.mjs';

const directory = 'docs/workflow-audit/';
const read = file => readFileSync(file, 'utf8');
const data = name => JSON.parse(read(directory + name + '.json'));
const check = (ok, message) => { if (!ok) throw new Error(message); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && !!value.trim();
const many = value => Array.isArray(value) && value.length > 0;
const program = source => parse(source, { sourceType: 'unambiguous' }).program;
const effects = new Set(('run exec insert update save delete remove write appendEvent record emit publish dispatch ' +
  'setTimeout setInterval spawn spawnSync execFile execFileSync writeFile writeFileSync rename renameSync rm rmSync ' +
  'unlink unlinkSync kill git gitOutput runGit transaction send startTurn endTurn finish recover launch').split(' '));

function walk(node, visit, scope = 'module') {
  if (!node?.type) return;
  const next = visit(node, scope) ?? scope;
  for (const [key, value] of Object.entries(node)) {
    if (['loc','extra','comments','leadingComments','trailingComments','innerComments'].includes(key)) continue;
    if (Array.isArray(value)) value.forEach(item => walk(item, visit, next));
    else if (value?.type) walk(value, visit, next);
  }
}

export function inventory(sources) {
  const result = {};
  for (const file of Object.keys(sources).sort()) {
    const entries = [];
    walk(program(sources[file]), (node, scope) => {
      let name;
      if (node.type === 'VariableDeclarator') {
        const kind = node.id.name === 'HANDLERS' && file === 'server/pipelines/run-machine.js' ? 'event'
          : node.id.name === 'COMMANDS' && file === 'crew/src/service/protocol.js' ? 'command' : null;
        if (kind) for (const property of node.init.properties) {
          const key = property.key?.name ?? property.key?.value;
          check(!property.computed && text(key), file + ' requires explicit ' + kind + ' names');
          entries.push(kind + ':' + key);
        }
        if (['ArrowFunctionExpression','FunctionExpression'].includes(node.init?.type)) name = node.id.name;
      }
      if (node.type === 'FunctionDeclaration') name = node.id?.name;
      if (['ClassMethod','ObjectMethod'].includes(node.type)
        || (node.type === 'ObjectProperty' && ['ArrowFunctionExpression','FunctionExpression'].includes(node.value.type))) {
        name = node.key.name ?? node.key.value;
      }
      if (name) {
        entries.push(name);
        return name;
      }
      if (['CallExpression','OptionalCallExpression'].includes(node.type)) {
        const target = node.callee.name ?? node.callee.property?.name;
        if (effects.has(target)) entries.push(scope + '>' + target);
      }
    });
    result[file] = entries.sort();
  }
  return result;
}

function testTitles(source) {
  const titles = [];
  walk(program(source), node => {
    if (node.type !== 'CallExpression') return;
    let call = node.callee;
    if (call.type === 'CallExpression' && call.callee.property?.name === 'each') {
      const cases = call.arguments[0];
      call = call.callee.object;
      if (['it','test'].includes(call.name) && node.arguments[0]?.value === '%s' && cases?.type === 'ArrayExpression') {
        for (const row of cases.elements) {
          const first = row?.elements?.[0];
          if (first?.type === 'StringLiteral') titles.push(first.value);
        }
      }
    }
    if (['it','test'].includes(call.name) && node.arguments.length >= 2 && node.arguments[0].type === 'StringLiteral')
      titles.push(node.arguments[0].value);
  });
  return titles;
}

export function validate({ rows, sources, approved, mapping, tests }) {
  check(many(rows) && plain(approved) && plain(mapping), 'missing register, inventory or mapping');
  const actual = inventory(sources);
  const changes = [...new Set([...Object.keys(actual), ...Object.keys(approved)])]
    .filter(file => JSON.stringify(actual[file]) !== JSON.stringify(approved[file]));
  check(!changes.length, 'Review workflow inventory changes in ' + changes.join(', '));
  const ids = new Set(), covered = new Set(), titles = new Map();
  for (const [i, row] of rows.entries()) {
    check(plain(row), 'invalid row ' + i);
    for (const field of Object.keys(row)) check(['id','owner','rule','risk','sources','proof'].includes(field), 'unexpected field ' + field);
    check(typeof row.id === 'string' && /^[a-z][a-z0-9-]+$/.test(row.id), 'invalid id at row ' + i);
    check(!ids.has(row.id), 'duplicate premise ' + row.id);
    ids.add(row.id);
    for (const field of ['owner','rule']) check(text(row[field]), row.id + ' missing ' + field);
    check(['critical','standard'].includes(row.risk), row.id + ' invalid risk');
    check(many(row.sources), row.id + ' missing sources');
    for (const file of row.sources) {
      check(text(file) && Object.hasOwn(actual, file), row.id + ' unknown sources entry ' + file);
      covered.add(file);
    }
    check(many(row.proof), row.id + ' missing proof');
    for (const link of row.proof) {
      check(Array.isArray(link) && link.length === 2, row.id + ' needs a proof pair');
      const [file, title] = link;
      check(text(file) && Object.hasOwn(tests, file) && text(title) && title.trim().length >= 14, row.id + ' invalid proof link');
      if (!titles.has(file)) titles.set(file, testTitles(tests[file]));
      check(titles.get(file).some(name => name.includes(title)), row.id + ' missing active proof in ' + file + ' for ' + title);
    }
  }
  const gaps = Object.keys(actual).filter(file => !covered.has(file));
  check(!gaps.length, 'Unclassified workflow sources: ' + gaps.join(', '));
  const keys = new Set(Object.values(actual).flat().filter(key => /^(event|command):/.test(key)));
  for (const key of keys) check(Object.hasOwn(mapping, key), 'Missing premise for ' + key);
  for (const [key, id] of Object.entries(mapping)) {
    check(keys.has(key), 'Stale operation ' + key);
    check(ids.has(id), key + ' has no premise ' + id);
  }
}

export function reconcile(rows, hits) {
  for (const { id, proof } of rows) for (const [file, pattern] of proof) {
    const matches = hits.filter(hit => hit.path === file && hit.title.includes(pattern));
    check(matches.length && matches.every(hit => hit.status === 'passed'), id + ' requires passing proof: ' + file + ' ' + pattern);
  }
}
export function verifyCommands(mapping, hits) {
  const passed = new Set(hits.filter(hit => hit.path === 'crew/__tests__/protocol-premises.test.js'
    && hit.status === 'passed').map(hit => hit.title));
  for (const key of Object.keys(mapping)) {
    if (!key.startsWith('command:')) continue;
    for (const prefix of ['dispatches the documented operation for ', 'refuses extraneous and null fields for ']) {
      check(passed.has(prefix + key.slice(8)), key + ' needs direct proof: ' + prefix + key.slice(8));
    }
  }
}

export function detected(hits, title) {
  return hits.some(hit => hit.title.includes(title) && hit.status === 'failed'
    && hit.failureMessages.some(message => message.includes('AssertionError')));
}

const directories = ['repair-proof','server/pipelines','server/terminal-driver','server/tasks','server/agent-profiles',
  'server/evals','crew/src','crew/bin','shared/scoring'];
function scripts(dir) {
  return readdirSync(dir, { recursive: true }).filter(file => /\.[cm]?js$/.test(file)).map(file => dir + '/' + file);
}
// The shared modules that the given files import, directly or through another shared module.
export function sharedImports(files, readSource) {
  const found = new Set(), queue = [...files], visited = new Set();
  for (let next = 0; next < queue.length; next++) {
    const file = queue[next];
    if (visited.has(file)) continue;
    visited.add(file);
    walk(program(readSource(file)), node => {
      let source;
      if (['ImportDeclaration','ExportNamedDeclaration','ExportAllDeclaration'].includes(node.type)) source = node.source;
      else if (node.type === 'CallExpression' && node.callee.type === 'Import') {
        source = node.arguments[0];
        check(source?.type === 'StringLiteral', file + ' has a dynamic import whose target cannot be read');
      }
      if (!source?.value.startsWith('.')) return;
      const target = posix.join(posix.dirname(file), source.value);
      if (!target.startsWith('shared/')) return;
      found.add(target);
      queue.push(target);
    });
  }
  return [...found];
}
// The named places list the workflow's own sources. A shared module is also scanned when one of them imports it.
export function discover() {
  const listed = [...directories.flatMap(scripts),
    ...scripts('server/routes').filter(file => /\/(pipelines|tasks|team-|agent-reliability|crew-|evals|workflow-|improvements|resume-causes|terminal-drivers|objectives)/.test(file)),
    ...scripts('shared').filter(file => /^shared\/(repair-|workflow-|component-|pipeline-|quality-|round-|resume-|terminal-driver|team-|eval-|agent-|crew-|closure-|todo-|objective-|adaptive-)/.test(file)),
    ...readdirSync('server').filter(file => /^(terminal-|crew-|workflow-|pipeline-|team-|worker-terminal).*\.js$/.test(file)).map(file => 'server/' + file),
    'server/ws-handler.js','server/index.js'];
  return [...new Set([...listed, ...sharedImports(listed, read)])];
}

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Never import a previous run's results. The full suite and its proof check
// share one invocation, with fresh reports in a private temporary directory.
export function suiteHits(workspace, report) {
  const label = workspace + ' regression';
  check(plain(report) && report.success === true && many(report.testResults), label + ' requires a successful report');
  const hits = report.testResults.flatMap((file, index) => {
    check(plain(file) && text(file.name) && Array.isArray(file.assertionResults), label + ' invalid file at ' + index);
    const path = relative('.', file.name);
    check(path.startsWith(workspace + '/'), label + ' unexpected file at ' + index);
    return file.assertionResults.map((item, i) => {
      check(plain(item) && typeof item.title === 'string' && (text(item.title) || text(item.fullName))
        && ['passed', 'skipped', 'pending', 'todo'].includes(item.status),
        label + ' invalid assertion in ' + path + ' at ' + i);
      return { path, title: item.title, status: item.status };
    });
  });
  check(report.numPassedTests > 0 && hits.filter(hit => hit.status === 'passed').length === report.numPassedTests,
    label + ' inconsistent passing count');
  return hits;
}

function fullSuite(workspace) {
  const dir = mkdtempSync(resolve(tmpdir(), 'codedeck-regression-'));
  try {
    const file = resolve(dir, 'report.json');
    const out = spawnSync(process.execPath, [resolve('node_modules/vitest/vitest.mjs'), 'run', '--maxWorkers=1',
      '--reporter=default', '--reporter=json', '--outputFile.json=' + file], { cwd: workspace, stdio: 'inherit' });
    if (out.error) throw out.error;
    check(out.status === 0, workspace + ' regression failed');
    return suiteHits(workspace, JSON.parse(read(file)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Why a proof run failed. A file can fail without a failed assertion, and an error outside every test stands only in stderr. */
export function proofFailure(workspace, out, report) {
  const files = report.testResults.filter(result => result.status === 'failed').map(result => {
    const path = relative('.', result.name);
    const cases = result.assertionResults.filter(item => item.status === 'failed')
      .map(item => path + ' ' + item.title + '\n' + (item.failureMessages ?? []).join('\n').slice(0, 2000));
    return cases.length ? cases.join('\n') : path + '\n' + (result.message ?? '').slice(0, 2000);
  });
  return [workspace + ' proof failure (' + (out.signal ?? 'exit ' + out.status) + ')', ...files, 'stderr:', (out.stderr ?? '').slice(-3000)].join('\n');
}

function run(workspace, links, fault) {
  if (links === null) return fullSuite(workspace);
  const files = [...new Set(links.map(([file]) => file.slice(workspace.length + 1)))];
  const pattern = [...new Set(links.map(([, title]) => escape(title)))].join('|');
  const args = [resolve('node_modules/vitest/vitest.mjs'), 'run', '--maxWorkers=1', '--reporter=json', ...files, '-t', pattern];
  if (fault) args.push('--config', '../scripts/workflow-fault.config.mjs');
  const out = spawnSync(process.execPath, args, { cwd: workspace, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    env: fault ? { ...process.env, WORKFLOW_FAULT: fault.id } : process.env });
  if (out.error) throw out.error;
  check(out.stdout.trim().startsWith('{'), workspace + ' did not return a Vitest report');
  const report = JSON.parse(out.stdout);
  const hits = report.testResults.flatMap(result => result.assertionResults.map(item => ({...item, path: relative('.', result.name)})));
  if (fault) {
    check(out.status === 1 && detected(hits.filter(hit => hit.path === fault.test), fault.title),
      fault.id + ' escaped or failed outside its expected assertion');
    console.log('Detected fault ' + fault.id);
  } else {
    check(out.status === 0 && report.success === true, proofFailure(workspace, out, report));
    console.log(workspace + ' linked cases passed: ' + report.numPassedTests);
  }
  return hits;
}

export function render(rows, mapping, probes) {
  const table = value => value.replaceAll('|', '\\|').replaceAll('\n', ' ');
  const lines = ['# Workflow premise coverage register', '',
    'Generated from [engine](engine.json), [support](support.json) and [Crew](crew.json). See the [procedure and limits](README.md).',
    '', 'A link identifies a test file and the title fragment checked at runtime. A dash means no deliberate fault is registered for that rule.', ''];
  for (const risk of ['critical', 'standard']) {
    const group = rows.filter(row => row.risk === risk);
    lines.push('## ' + group.length + ' ' + risk + ' rules', '',
      '| ID and owner | Expected outcome | Events or commands | Test evidence | Injected faults |',
      '|---|---|---|---|---|');
    for (const row of group) {
      const keys = Object.keys(mapping).filter(key => mapping[key] === row.id);
      const proof = row.proof.map(([file, title]) => '[' + title + '](../../' + file + ')');
      const checks = probes.filter(p => row.proof.some(([file, title]) => file === p.test && title === p.title));
      lines.push('| ' + [row.id + '<br>' + row.owner, row.rule, keys.join('<br>') || '—',
        proof.join('<br>'), checks.map(p => p.id).join('<br>') || '—'].map(table).join(' | ') + ' |');
    }
    lines.push('');
  }
  return lines.join('\n');
}

// Detect edits, additions and removals during a long local run, including
// untracked source. Only inspect metadata, never the contents of local settings.
function inputStamp() {
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    'crew', 'server', 'client', 'shared', 'scripts', 'repair-proof', 'docs/workflow-audit', 'package*.json'],
    { encoding: 'utf8' });
  return files.split('\0').filter(Boolean).sort().map(file => {
    const { ino, ctimeNs } = lstatSync(file, { bigint: true });
    return file + ':' + ino + ':' + ctimeNs;
  }).join('\0');
}

function main(mode) {
  const full = mode === '--regression';
  const initial = full && inputStamp();
  const sources = Object.fromEntries(discover().map(file => [file, read(file)]));
  if (mode === '--inventory') {
    const lines = Object.entries(inventory(sources)).map(([file, ops]) => '  ' + JSON.stringify(file) + ': ' + JSON.stringify(ops));
    writeFileSync(directory + 'operations.json', '{\n' + lines.join(',\n') + '\n}\n');
    return;
  }
  check(['--check','--render','--verify','--regression'].includes(mode), 'Use --inventory, --render, --check, --verify or --regression');
  const rows = ['engine','support','crew'].flatMap(data);
  const tests = Object.fromEntries(['crew','server'].flatMap(w => scripts(w + '/__tests__')).filter(f => f.endsWith('.test.js')).map(file => [file, read(file)]));
  const mapping = data('mapping');
  validate({ rows, sources, approved: data('operations'), mapping, tests });
  const report = render(rows, mapping, faults);
  const file = directory + 'register.md';
  if (mode === '--render') return writeFileSync(file, report);
  check(read(file) === report, 'Refresh the register with node scripts/workflow-audit.mjs --render');
  console.log(Object.keys(sources).length + ' files, ' + Object.keys(mapping).length + ' events and commands, ' +
    rows.length + ' premises (' + rows.filter(row => row.risk === 'critical').length + ' critical)');
  if (mode === '--check') return;
  verify(rows, mapping, full, run, inputStamp, initial);
}

export function verify(rows, mapping, full, execute, stamp, initial = full && stamp()) {
  const links = rows.flatMap(row => row.proof);
  const unchanged = () => check(!full || initial === stamp(), 'Regression inputs changed during verification');
  const workspaces = full ? ['crew', 'server', 'client'] : ['crew', 'server'];
  const hits = workspaces.flatMap(workspace => {
    const results = execute(workspace, full ? null : links.filter(([file]) => file.startsWith(workspace + '/')));
    unchanged();
    return results;
  });
  reconcile(rows, hits);
  verifyCommands(mapping, hits);
  for (const fault of faults) {
    check(links.some(([file, title]) => file === fault.test && title === fault.title), fault.id + ' requires a passing control');
    execute(fault.test.split('/')[0], [[fault.test, fault.title]], fault);
  }
  unchanged();
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv[2]);
