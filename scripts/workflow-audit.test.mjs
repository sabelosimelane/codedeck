import { resolve } from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as audit from './workflow-audit.mjs';
import { discover, inventory, validate, reconcile, detected, proofFailure } from './workflow-audit.mjs';

const path = 'server/pipelines/run-machine.js';
const evidence = 'server/__tests__/sample.test.js';
const sources = { [path]: 'const HANDLERS = { start: begin }; export function begin() { store.update(); }' };
const row = { id: 'launch', owner: 'Scheduler', rule: 'Only one launch per attempt.', risk: 'critical',
  sources: [path], proof: [[evidence, 'starts exactly one session']] };
const sample = (changes = {}) => ({
  rows: [row], sources, approved: inventory(sources), mapping: {'event:start': 'launch'},
  tests: { [evidence]: "it('starts exactly one session', () => expect(launch()).toBe(1))" }, ...changes,
});

test('inventory picks up new methods, effects, commands and events independently of formatting', () => {
  const src = { ...sources, 'crew/src/service/protocol.js': "const COMMANDS = { 'piece.add': {} }" };
  const inv = inventory(src);
  assert.deepEqual(inv, inventory({ ...src, [path]: '// text\n' + sources[path] }));
  assert.ok(inv[path].includes('event:start'));
  assert.ok(inv[path].includes('begin'));
  assert.ok(inv[path].includes('begin>update'));
  assert.ok(inv['crew/src/service/protocol.js'].includes('command:piece.add'));
  for (const extra of ['function newEntry() {}', 'store.update()', 'const api = { retry() {} }', 'setTimeout(task, 2)']) {
    assert.throws(() => validate(sample({ sources: { [path]: sources[path] + ';' + extra } })), /inventory/);
  }
});
test('all discovered files and events require an owner even after an inventory refresh', () => {
  const changed = { ...sources, 'server/pipelines/new.js': 'export const y = 1;' };
  assert.throws(() => validate(sample({ sources: changed, approved: inventory(changed) })), /new.js/);
  const extra = { [path]: sources[path].replace('start: begin', 'start: begin, stop: end') };
  assert.throws(() => validate(sample({ sources: extra, approved: inventory(extra) })), /event:stop/);
  assert.throws(() => validate(sample({ mapping: { 'event:start': 'absent' } })), /absent/);
  assert.throws(() => validate(sample({ mapping: { 'event:bogus': 'launch', 'event:start': 'launch' } })), /bogus/);
  assert.doesNotThrow(() => validate(sample()));
});
test('rejects invalid record fields, orphan links, and duplicate identities', () => {
  for (const [field, value] of Object.entries({id:'Bad ID', owner:' ', rule:null, risk:'urgent', sources:[], proof:[], extra:true})) {
    assert.throws(() => validate(sample({ rows: [{ ...row, [field]: value }] })), new RegExp(field));
  }
  for (const proof of [[[evidence, null]], [[evidence, 'too short']], [[evidence, 'missing test case']], [[null, 'source must exist']], [[evidence]]]) {
    assert.throws(() => validate(sample({ rows: [{ ...row, proof }] })), /proof/);
  }
  assert.throws(() => validate(sample({ rows: [{ ...row, sources: ['wrong'] }] })), /wrong/);
  assert.throws(() => validate(sample({ rows: [row, row] })), /duplicate/);
});
test('a comment, suite name, todo or skipped test is not a direct assertion link', () => {
  for (const name of ['// it', 'describe', 'it.skip', 'it.todo']) {
    assert.throws(() => validate(sample({ tests: { [evidence]: name + "('starts exactly one session', () => {})" } })), /proof/);
  }
  validate(sample({ tests: { [evidence]: "it.each([1])('starts exactly one session %s', () => expect(1).toBe(1))" } }));
});
test('a title must actually run successfully at the linked path', () => {
  const hit = { path: evidence, title: 'starts exactly one session', status: 'passed' };
  assert.doesNotThrow(() => reconcile([row], [hit]));
  for (const hits of [[], [{...hit, path:'other'}], [{...hit, title:'other'}], [{...hit, status:'pending'}], [hit, {...hit, status:'failed'}]]) {
    assert.throws(() => reconcile([row], hits), /launch/);
  }
});
test('mutation detection requires a targeted assertion failure, never an import failure or timeout', () => {
  const hit = { title:'starts exactly one session', status:'failed', failureMessages:['AssertionError: expected value'] };
  assert.equal(detected([hit], hit.title), true);
  for (const hits of [[], [{ ...hit, status:'passed' }], [{ ...hit, title:'other' }], [{ ...hit, failureMessages:['Error: timeout'] }]]) {
    assert.equal(detected(hits, hit.title), false);
  }
});
test('CI runs inventory, linked tests and fault checks on pull requests', () => {
  const scripts = JSON.parse(readFileSync('package.json')).scripts;
  assert.match(scripts['audit:workflow'] ?? '', /node --test scripts\/workflow-audit.test.mjs && node scripts\/workflow-audit.mjs --verify/);
  assert.match(readFileSync('.github/workflows/ci.yml','utf8'), /run: npm run audit:workflow/);
});

test('links a concrete it.each case only when its label is used as the test title', () => {
  const table = "it.each([['starts exactly one session', 1]])('%s', (_, n) => expect(n).toBe(1))";
  validate(sample({ tests: { [evidence]: table } }));
  assert.throws(() => validate(sample({ tests: { [evidence]: table.replace('%s', 'different') } })), /proof/);
});

test('fault probes have distinct targets and one exact edit each, including both workspaces', async () => {
  const { faults } = await import('./workflow-faults.mjs');
  assert.ok(faults.length >= 5);
  assert.equal(new Set(faults.map(f => f.id)).size, faults.length);
  assert.deepEqual([...new Set(faults.map(f => f.test.split('/')[0]))].sort(), ['crew', 'server']);
  for (const fault of faults) {
    assert.match(fault.id, /^[a-z-]+$/);
    assert.equal(fault.test.split('/')[0], fault.source.split('/')[0]);
    assert.equal(readFileSync(fault.source,'utf8').split(fault.before).length, 2, fault.id);
    assert.notEqual(fault.before, fault.after);
    assert.equal(typeof fault.after, 'string');
    assert.ok(fault.title.trim().length >= 14);
  }
});

test('renders a reviewable register linking rules to operations, assertions and deliberate faults', async () => {
  const { render } = await import('./workflow-audit.mjs');
  const md = render([row], sample().mapping, [{ id: 'double-launch', test: evidence, title: row.proof[0][1] }]);
  for (const item of [row.id, row.owner, row.rule, row.risk, 'event:start', '../../' + evidence, row.proof[0][1], 'double-launch']) {
    assert.ok(md.includes(item), item);
  }
});

test('checks sensitivity to command replay and a conflicting team assignment', async () => {
  const { faults } = await import('./workflow-faults.mjs');
  for (const file of ['crew/src/service/protocol.js', 'server/pipelines/team-attribution.js']) {
    assert.ok(faults.some(fault => fault.source === file), file);
  }
});

test('keeps deliberate failures for the Verify 3 handoff, prior delivery and planning decision', async () => {
  const { faults } = await import('./workflow-faults.mjs');
  for (const id of ['unchecked-verifier-origin', 'lost-prior-delivery', 'lost-plan-origin']) {
    assert.ok(faults.some(fault => fault.id === id), id);
  }
});

test('a new command needs its own passing acceptance and rejection evidence', async () => {
  const { verifyCommands } = await import('./workflow-audit.mjs');
  const mapping = { 'command:check': 'verify' };
  const good = ['dispatches the documented operation for check', 'refuses extraneous and null fields for check']
    .map(title => ({ title, path: 'crew/__tests__/protocol-premises.test.js', status: 'passed' }));
  verifyCommands(mapping, good);
  for (const bad of [good.slice(1), good.map(hit => ({...hit, status:'skipped'})), good.map(hit => ({...hit, title:hit.title+'more'}))]) {
    assert.throws(() => verifyCommands(mapping, bad), /command:check/);
  }
});

test('detects skipping first repair proof, dropping earlier probes and conflating rule histories', async () => {
  const { faults } = await import('./workflow-faults.mjs');
  for (const id of ['skip-execution','forget-repair-control','allow-unproven-fix','pool-reopenings'])
    assert.ok(faults.some(f=>f.id===id),id);
  const { discover } = await import('./workflow-audit.mjs');
  for (const file of ['repair-proof/index.mjs','shared/repair-proof.mjs']) assert.ok(discover().includes(file),file);
});

test('guards against accepting a closing verdict from before a test correction', async () => {
  const { faults } = await import('./workflow-faults.mjs');
  const probe = faults.find(f => f.id === 'stale-test-verdict');
  assert.ok(probe, 'missing stale-test-verdict probe');
  const rules = JSON.parse(readFileSync('docs/workflow-audit/engine.json','utf8'));
  assert.ok(rules.find(r => r.id === 'verification').proof.some(([file, title]) =>
    file === probe.test && title === probe.title));
});

test('the reviewed inventory covers terminal suggestion ownership and control transfers', async () => {
  const { discover } = await import('./workflow-audit.mjs');
  const expected = JSON.parse(readFileSync('docs/workflow-audit/operations.json'));
  const files = ['server/index.js', 'server/terminal-driver/service.js', 'server/ws-handler.js'];
  const found = inventory(Object.fromEntries(files.map(file => [file, readFileSync(file, 'utf8')])));
  for (const file of files) {
    assert.ok(discover().includes(file));
    assert.deepEqual(expected[file], found[file]);
  }
  const rules = JSON.parse(readFileSync('docs/workflow-audit/support.json'));
  const ownership = rules.find(row => row.id === 'suggestion-terminal-ownership');
  assert.deepEqual(ownership.sources, files);
  assert.deepEqual(ownership.proof.map(([file]) => file), [
    'server/__tests__/suggestion-scheduler-integration.test.js',
    'server/__tests__/suggestion-insert-integration.test.js',
  ]);
});

test('combined regression uses unfiltered one-worker suites and still injects every fault', async () => {
  const { verify } = await import('./workflow-audit.mjs');
  const { faults } = await import('./workflow-faults.mjs');
  const proofs = faults.map(f => [f.test, f.title]);
  const rows = [{ ...row, proof: proofs }];
  const calls = [];
  const run = (workspace, links, fault) => {
    calls.push([workspace, links, fault?.id]);
    return proofs.filter(([file]) => file.startsWith(workspace + '/'))
      .map(([path, title]) => ({ path, title, status: 'passed' }));
  };
  verify(rows, {}, true, run, () => 'same');
  assert.deepEqual(calls.slice(0, 3), ['crew','server','client'].map(w => [w, null, undefined]));
  assert.deepEqual(calls.slice(3).map(call => call[2]), faults.map(f => f.id));
  calls.length = 0;
  verify(rows, {}, false, run, () => assert.fail('a focused audit needs no regression snapshot'));
  assert.deepEqual(calls.slice(0, 2), ['crew','server'].map(w =>
    [w, proofs.filter(([path]) => path.startsWith(w + '/')), undefined]));
  assert.deepEqual(calls.slice(2).map(call => call[2]), faults.map(f => f.id));
  assert.match(JSON.parse(readFileSync('package.json')).scripts['test:regression'], /workflow-audit\.mjs --regression$/);
});

test('combined verification rejects stale, missing and skipped evidence before fault injection', async () => {
  const { verify } = await import('./workflow-audit.mjs');
  let revision = 0;
  assert.throws(() => verify([row], {}, true, () => [], () => ++revision), /inputs changed/);
  assert.throws(() => verify([row], {}, true, () => [], () => 'same'), /requires passing proof/);
  assert.throws(() => verify([row], {}, true, () => [
    { path: evidence, title: row.proof[0][1], status: 'pending' },
  ], () => 'same'), /requires passing proof/);
});

test('full suite reports must contain successful, identified assertions from the requested workspace', async () => {
  const { suiteHits } = await import('./workflow-audit.mjs');
  const assertion = { title: 'works', status: 'passed' };
  const file = { name: process.cwd() + '/' + evidence, assertionResults: [assertion] };
  const report = { success: true, numPassedTests: 1, testResults: [file] };
  assert.deepEqual(suiteHits('server', report), [{ ...assertion, path: evidence }]);
  // An empty input interpolated into it.each('%s') has an empty title but a named suite.
  const emptyCase = { ...assertion, title: '', fullName: 'describeRemote' };
  assert.equal(suiteHits('server', { ...report, testResults: [{ ...file, assertionResults: [emptyCase] }] })[0].title, '');
  for (const invalid of [null, {}, { ...report, success: false }, { ...report, numPassedTests: 0 },
    { ...report, testResults: [] }, { ...report, testResults: [null] },
    ...[{ name: null }, { name: '/tmp/foreign.js' }, { assertionResults: null },
      ...[null, { title: '', status: 'passed' }, { title: 'test', status: 'invalid' },
        { title: 'test', status: 'failed' }].map(item => ({ assertionResults: [item] }))
    ].map(change => ({ ...report, testResults: [{ ...file, ...change }] }))]) {
    assert.throws(() => suiteHits('server', invalid), /server regression/);
  }
});

const recorded = () => JSON.parse(readFileSync('docs/workflow-audit/operations.json', 'utf8'));
const operationsOf = files => inventory(Object.fromEntries(files.map(file => [file, readFileSync(file, 'utf8')])));

test('the recorded inventory names every operation of the merged sources', () => {
  const actual = operationsOf(discover()), approved = recorded();
  const stale = [...new Set([...Object.keys(actual), ...Object.keys(approved)])]
    .filter(file => JSON.stringify(actual[file]) !== JSON.stringify(approved[file]));
  assert.deepEqual(stale, []);
  assert.ok(approved['server/pipelines/run-progress.js'].includes('progressSourceOf'));
});

test('the pinned block of an adaptive run is part of the scanned inventory', () => {
  const file = 'shared/adaptive-workflow.mjs';
  assert.ok(discover().includes(file), file);
  assert.deepEqual(recorded()[file], operationsOf([file])[file]);
  assert.ok(recorded()[file].includes('validateAdaptiveBlock'));
});

test('files left alone since the inventory was taken are accepted as recorded', () => {
  const files = ['repair-proof/index.mjs', 'server/pipelines/run-machine.js', 'crew/src/service/protocol.js'];
  const actual = operationsOf(files);
  for (const file of files) assert.deepEqual(actual[file], recorded()[file], file);
});

const registerRows = () => ['engine', 'support', 'crew'].flatMap(name =>
  JSON.parse(readFileSync(new URL('../docs/workflow-audit/' + name + '.json', import.meta.url), 'utf8')));

for (const [id, file, titles] of [
  ['adaptive-not-offered', 'server/__tests__/adaptive-publish.test.js', [
    'refuses to add or dismiss it while safeguards are missing',
    'adds it after the ordinary templates once every safeguard is proved',
  ]],
  ['adaptive-recovery-advance', 'crew/__tests__/adaptive-recovery-progress.test.js', [
    'is refused until its diagnosis has a regression for a case that was found since',
    'gets nothing from a repeated failure or from other work that passed',
    'goes on under the same approach once the new case has its regression',
  ]],
]) {
  test(id + ' registers both refusal and permitted behavior', () => {
    const row = registerRows().find(entry => entry.id === id);
    assert.ok(row, id);
    for (const title of titles) {
      assert.ok(row.proof.some(([path, match]) => path === file && match === title), title);
    }
  });
}

test('the Adaptive release register traces all four local journeys to named proofs', () => {
  const proof = registerRows().find(entry => entry.id === 'adaptive-release-journeys')?.proof ?? [];
  assert.equal(proof.length, 4);
  assert.equal(new Set(proof.map(([, title]) => title)).size, 4);
  assert.ok(proof.every(([file]) => file === 'server/__tests__/adaptive-journeys.test.js'));
});

// The inventory follows what the scanned sources import, so a shared module needs no list entry.
const inventoried = (file, operation) => {
  assert.ok(discover().includes(file), file);
  assert.deepEqual(recorded()[file], operationsOf([file])[file]);
  if (operation) assert.ok(recorded()[file].includes(operation), operation);
  const sources = Object.fromEntries([[file, readFileSync(file, 'utf8') + '\nfunction unlistedDecision() {}']]);
  assert.notDeepEqual(inventory(sources)[file], recorded()[file]);
};

test('shared staffing estimate', () => inventoried('shared/staffing-estimate.mjs', 'checkedEstimate'));
test('shared objective records', () => inventoried('shared/objective-records.mjs'));
test('server board records', () => inventoried('server/pipelines/board-records.js'));
test('shared/adaptive-workflow.mjs is part of the inventory',
  () => inventoried('shared/adaptive-workflow.mjs', 'validateAdaptiveBlock'));

test('--check after the progress source change was merged', () => {
  const out = execFileSync(process.execPath, ['scripts/workflow-audit.mjs', '--check'], { encoding: 'utf8' });
  assert.match(out, /files, .* premises/);
  assert.ok(recorded()['server/pipelines/run-progress.js'].includes('progressSourceOf'));
});

test('files that did not change after the inventory was taken are accepted', () => {
  const files = ['server/pipelines/run-machine.js', 'server/pipelines/verification-progress.js', 'crew/src/admission.js'];
  for (const file of files) assert.ok(discover().includes(file), file);
  const actual = operationsOf(files);
  for (const file of files) assert.deepEqual(actual[file], recorded()[file], file);
});

test('every shared module a scanned source imports is discovered without editing a list', () => {
  const sources = {
    'server/pipelines/new.js': "import { a } from '../../shared/invented-static.mjs';\n"
      + "export * from '../../shared/invented-all.mjs';\n"
      + "export { b } from '../../shared/invented-named.mjs';\n"
      + "const late = () => import('../../shared/invented-dynamic.mjs');\n"
      + "import other from '../store.js';\nimport { readFileSync } from 'node:fs';",
    'shared/invented-static.mjs': "import './nested/invented-deeper.mjs';",
    'shared/nested/invented-deeper.mjs': "import '../invented-static.mjs';",
    'shared/invented-all.mjs': '', 'shared/invented-named.mjs': '', 'shared/invented-dynamic.mjs': '',
  };
  const readSource = file => {
    assert.ok(Object.hasOwn(sources, file), 'read ' + file);
    return sources[file];
  };
  assert.deepEqual(audit.sharedImports(['server/pipelines/new.js'], readSource).sort(),
    Object.keys(sources).filter(file => file.startsWith('shared/')).sort());
});

test('an import whose target cannot be read fails the scan', () => {
  assert.throws(() => audit.sharedImports(['server/a.js'], () => 'const load = name => import(name);'), /server\/a\.js.*dynamic import/);
});

test('today\'s shared modules are followed from their importers', () => {
  const files = discover();
  for (const file of ['shared/naming-providers.mjs', 'shared/suggestion-protocol.mjs', 'shared/prompt-suggestions.mjs',
    'shared/staffing-estimate.mjs', 'shared/todo-repositories.mjs']) assert.ok(files.includes(file), file);
  assert.equal(new Set(files).size, files.length);
});

test('a failed proof run says what failed, also when no assertion did', () => {
  const report = { success: false, testResults: [
    { name: resolve('server/a.test.js'), status: 'passed', message: '', assertionResults: [{ title: 'works', status: 'passed' }] },
    { name: resolve('server/b.test.js'), status: 'failed', message: 'Cannot find module x', assertionResults: [] },
    { name: resolve('server/c.test.js'), status: 'failed', message: '', assertionResults: [{ title: 'adds', status: 'failed', failureMessages: ['expected 1 to be 2'] }] },
  ] };
  const text = proofFailure('server', { status: 1, signal: null, stderr: 'hint\nUnhandled Rejection: worker ended' }, report);
  for (const part of ['server proof failure', 'exit 1', 'server/b.test.js', 'Cannot find module x', 'server/c.test.js adds', 'expected 1 to be 2', 'Unhandled Rejection: worker ended']) assert.ok(text.includes(part), part);
  assert.ok(!text.includes('a.test.js'));
  assert.ok(proofFailure('crew', { status: null, signal: 'SIGKILL', stderr: 'x'.repeat(9000) }, { testResults: [] }).includes('SIGKILL'));
});
