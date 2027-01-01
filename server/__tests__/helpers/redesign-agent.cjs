// Two isolated CLI peers. Only terminal prompts and the checkout connect them
// to CodeDeck. In particular neither peer can start or resume a workflow.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const read = file => readFileSync(file, 'utf8');
const cases = {
  duplicate: [['a','a'], 1], distinct: [['a','b'], 2], single: [['a'], 1],
  mixed: [['a','A'], 1], upper: [['B','b'], 1], empty: [[], 0],
};

function develop(prompt, dir) {
  const repair = prompt.match(/Repair brief SHA-256: [a-f0-9]{64}\nRead (\S+\.txt)/);
  if (repair) prompt = read(repair[1]);
  const note = dir + '/00-develop.md';
  if (!prompt.includes('REPAIR_PLAN ')) {
    writeFileSync(note, 'Implemented counting distinct names.');
    return 'CONTINUE';
  }
  const pinned = prompt.match(/Read the full focused test instructions in (\S+\.txt)/);
  const instructions = pinned ? read(pinned[1]) : prompt;
  assert.match(instructions, /REDESIGN 2 names\.unique /);
  const [, runner] = instructions.match(/node '([^']+)' <red\|green>/);
  const tests = [...instructions.matchAll(/^CASE (\w+) names\.unique red=\w+ "(\w+)"/gm)];
  assert.equal(tests.length, 6);
  const file = 'count.test.cjs';
  writeFileSync(file, [
    "const test = require('node:test'), assert = require('node:assert/strict'), count = require('./count.cjs');",
    ...tests.map(([, , name]) => {
      const [names, expected] = cases[name];
      return "test('" + name + "', () => assert.equal(count(" + JSON.stringify(names) + '), ' + expected + '));';
    }),
  ].join('\n'));
  for (const stage of ['red','green']) {
    if (stage === 'green') writeFileSync('count.cjs', 'module.exports = names => new Set(names.map(n => n.toLowerCase())).size;\n');
    for (const [, token, name] of tests) {
      execFileSync(process.execPath, [runner, stage, token, file, name, '--', process.execPath,
        '--test', '--test-reporter=tap', '--test-name-pattern=' + name, file]);
    }
  }
  writeFileSync(note, 'REDESIGN 2 names.unique | case was assumed canonical | normalize before counting | count.cjs callers');
  return 'COMPLETE';
}

const coverage = [
  'NO BOUNDARIES | no limits', 'NO TRACE state | pure function',
  'NO TRACE handoff | single module', 'NO TRACE recovery | no persistent operation',
  'NO RETRY local | no client', 'NO RETRY service | no network', 'NO RETRY resume | no saved request',
  'NO SUPPORT withdrawn | no decision', 'NO SUPPORT superseded | no decision', 'NO SUPPORT invalidated | no decision',
];
let initial;
function verify(prompt, dir) {
  const brief = prompt.match(/\.codedeck\/runs\/[0-9a-f]{8}\/handoff-brief-1-\d+\.txt/);
  const instructions = brief ? read(brief[0]) : prompt;
  const [header, number] = prompt.match(/TEST-PROOF (\d+) [a-f0-9]{64}/);
  const [marker] = instructions.match(/INITIAL \d+ [a-f0-9]{64}/);
  // A reused verifier terminal must load the repaired file, even if the same
  // CLI process already read the previous implementation.
  const count = names => JSON.parse(execFileSync(process.execPath,
    ['-p', "require('./count.cjs')(JSON.parse(process.argv[1]))", JSON.stringify(names)], { encoding: 'utf8' }));
  const observed = count(['a','A']);
  const failed = observed !== 1;
  const proof = {
    checkId:'AC-1', risk:'recovery', scenario:'Mixed case', assertion:'One distinct name',
    expectedFailure:'Two distinct names', observed:String(observed), outcome:failed ? 'fail' : 'pass',
    procedure:'Count a and A', evidence:'count.cjs', disposition:failed ? 'Repair normalization' : null,
    contract:null, baseline:null, repair:null,
  };
  initial = {dir, number, failed, count, lines:['NO FINDINGS', ...coverage, header, 'PROOF ' + JSON.stringify(proof)]};
  writeFileSync(dir + '/01-verify.initial.md', [marker, ...initial.lines].join('\n'));
  return failed ? 'CONTINUE' : 'COMPLETE';
}

function reconcile() {
  const {dir, number, failed, count, lines} = initial;
  const note = [...lines, 'RECONCILED ' + number];
  if (failed) {
    assert.equal(count(['B','b']), 2);
    assert.equal(count([]), 0);
    note.push('REPAIR 1 AC-1 | count.cjs | Names differing only by case counted twice',
      'IMPACT 1 AC-1 product', 'REPAIR_CAUSE 1 AC-1 implementation | Missing normalization',
      'PREMISE 1 AC-1 names.unique', 'PROBES 1 AC-1 | text | count names | vary case and order',
      'CASES 1 AC-1 | Count names once ignoring case | mixed=fail; upper=fail; empty=pass',
      'REPAIR_ORIGIN 1 AC-1 b2d0b1c2-3456-4789-8abc-def012345678/P67');
  } else {
    assert.equal(count(['Sam','sam','SAM']), 1);
    execFileSync(process.execPath, ['--test']);
    note.push('HOLDOUT 2 names.unique | three spellings | pass', 'VERDICT 2 PASS', 'SUITE codedeck | node --test | exit 0');
  }
  writeFileSync(dir + '/01-verify.md', note.join('\n'));
  return failed ? 'CONTINUE' : 'COMPLETE';
}

module.exports = function reply(prompt, role) {
  const start = prompt.match(/Iteration identifier: ([\w-]+)\n/);
  const follow = prompt.match(/again using the iteration identifier ([\w-]+)\./);
  if (!start && !follow) return;
  const signal = start
    ? (role === 'develop' ? develop : verify)(prompt, prompt.match(/\.codedeck\/runs\/[0-9a-f]{8}/)[0])
    : reconcile();
  return '[[CDW:' + (start || follow)[1] + ':' + signal + ']]';
};
