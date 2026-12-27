// A deterministic CLI peer. Its only inputs are the terminal prompt and the
// checkout. It has no handle to CodeDeck, the database or the test runner.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const coverage = [
  'NO BOUNDARIES | one static heading', 'NO TRACE state | static output',
  'NO TRACE handoff | single module', 'NO TRACE recovery | no persistent operation',
  'NO RETRY local | no client', 'NO RETRY service | no network', 'NO RETRY resume | no saved request',
  'NO SUPPORT withdrawn | no decision', 'NO SUPPORT superseded | no decision', 'NO SUPPORT invalidated | no decision',
];
const proof = {
  checkId: 'AC-1', risk: 'recovery', scenario: 'Read heading', assertion: 'Exact heading',
  expectedFailure: 'Wrong heading', observed: '# pipeline live', outcome: 'pass',
  procedure: 'Read README.md', evidence: 'README.md', disposition: null, contract: null, baseline: null, repair: null,
};
const read = file => readFileSync(file, 'utf8');
const node = (...args) => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 15000 });
let current;

module.exports = function reply(prompt, mode) {
  const start = prompt.match(/Iteration identifier: ([\w-]+)\n/);
  const followUp = prompt.match(/again using the iteration identifier ([\w-]+)\./);
  if (!start && !followUp) return;
  if (start) {
    const [, dir] = prompt.match(/(\.codedeck\/runs\/[0-9a-f]{8})\//);
    const brief = prompt.match(/\.codedeck\/runs\/[0-9a-f]{8}\/handoff-brief-1-\d+\.txt/);
    const instructions = brief ? read(brief[0]) : prompt;
    const [header, number] = prompt.match(/TEST-PROOF (\d+) [a-f0-9]{64}/);
    const [initial] = instructions.match(/INITIAL \d+ [a-f0-9]{64}/);
    assert.equal(read('README.md').trim(), proof.observed);
    current = { dir, header, attempt: Number(number) };
    writeFileSync(dir + '/01-verify.initial.md',
      [initial, 'NO FINDINGS', ...coverage, header, 'PROOF ' + JSON.stringify(proof)].join('\n'));
    return '[[CDW:' + start[1] + ':COMPLETE]]';
  }

  const { dir, header, attempt } = current;
  const file = 'readme.test.cjs';
  const before = node('--test', file);
  const testProof = { ...proof, checkId: 'heading', procedure: 'node --test', evidence: file };
  if (before.status === 1) {
    assert.match(before.stdout, /ERR_ASSERTION/);
    const repair = { path: file, before: '# pipeline obsolete', after: proof.observed };
    writeFileSync(file, read(file).replace(repair.before, repair.after));
    testProof.repair = repair;
  }
  const suite = node('--test');
  assert.equal(suite.status, 0, suite.stdout);
  assert.match(suite.stdout, /pass 1\b/);
  writeFileSync(dir + '/01-verify.md', [header, 'RECONCILED ' + attempt, 'NO FINDINGS', ...coverage,
    'PROOF ' + JSON.stringify(proof), 'PROOF ' + JSON.stringify(testProof),
    'VERDICT ' + attempt + ' PASS', 'SUITE codedeck | node --test | exit 0'].join('\n'));
  // Either submit COMPLETE directly, or ask the installed validator whether
  // COMPLETE is safe and follow its explicit fresh-attempt instruction.
  let signal = 'COMPLETE';
  let preview = 'direct';
  if (mode === 'guided') {
    const result = node(dir + '/validate-handoff.mjs', signal);
    preview = result.stdout.split(' ')[0];
    if (preview === 'READY') {
      assert.equal(result.status, 0);
    } else {
      assert.equal(result.status, 1, result.stderr);
      const instruction = result.stdout.match(/Submit (CONTINUE) to request a fresh attempt/);
      assert.ok(instruction, result.stdout);
      signal = instruction[1];
    }
  }
  appendFileSync('../trace.ndjson', JSON.stringify({ attempt, before: before.status, suite: suite.status, preview, signal }) + '\n');
  return '[[CDW:' + followUp[1] + ':' + signal + ']]';
};
