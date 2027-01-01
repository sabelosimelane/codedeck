// Only the local CLI runs tests. Checking a handoff never runs commands from a note or receipt.
// Receipts guard against missing, stale and misassigned runs, not a malicious writer of .git.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const script = import.meta.url.startsWith('file:') ? fileURLToPath(import.meta.url) : null;
const hash = input => createHash('sha256').update(input).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max) => typeof value === 'string' && value.length <= max && value.trim().length > 0
  && !/[\x00-\x1f\x7f]/.test(value);
function requireField(ok, message) {
  if (!ok) throw new Error('Repair proof: ' + message);
}

// Hash the *whole* contract so changing a rule or adding one required case voids earlier receipts.
function plan(id, rules, notesDir) {
  requireField(typeof id === 'string' && /^[a-zA-Z0-9._-]{1,160}$/.test(id), 'invalid assignment id');
  requireField(notesDir === null || (typeof notesDir === 'string' && /^\.codedeck\/runs\/[a-f0-9]{8}$/.test(notesDir)),
    'invalid notesDir');
  requireField(Array.isArray(rules) && rules.length > 0, 'expected repair rules');
  const keys = new Set();
  const items = [];
  for (const rule of rules) {
    requireField(record(rule) && typeof rule.key === 'string' && /^[a-zA-Z][\w.-]{0,63}$/.test(rule.key)
      && !keys.has(rule.key), 'invalid or duplicate rule key');
    keys.add(rule.key);
    requireField(Array.isArray(rule.cases) && rule.cases.length >= 3, 'each rule needs at least three cases');
    const names = new Set();
    const outcomes = new Set();
    for (const item of rule.cases) {
      requireField(record(item) && text(item.name, 120) && !names.has(item.name.trim().toLowerCase())
        && ['pass','fail'].includes(item.outcome), 'invalid or duplicate rule case');
      names.add(item.name.trim().toLowerCase());
      outcomes.add(item.outcome);
      items.push({key:rule.key, name:item.name, outcome:item.outcome});
    }
    requireField(rule.cases[0].outcome === 'fail', 'original rule case must fail');
    requireField(outcomes.size === 2, 'each rule needs a failure and a passing control case');
  }
  const scope = hash(JSON.stringify([id, rules.map(r => r.key), items, notesDir]));
  return items.map((item, index) => ({
    ...item, token:(item.outcome === 'pass' ? 'P' : 'F') + (notesDir === null ? '' : notesDir.slice(-8))
      + '_' + hash(scope + ':' + index),
  }));
}

const testRepair = 'If the test itself needs repair, write a separate unchanged test that runs the exact named test on both revisions. '
  + 'Require its expected assertion failure before the fix and a real pass after. Reject skips, missing cases and setup errors. '
  + 'Keep the original coverage and run all red cases before the repair, then all green cases.';

export function proofInstructions(id, rules, notesDir = null, scriptPath = script) {
  requireField(text(scriptPath,4096) && path.isAbsolute(scriptPath), 'invalid script path');
  const cases = plan(id,rules,notesDir);
  return [
    'Executable repair proof for ' + id + '. Write all focused tests before changing the implementation.',
    'From the Git root run each CASE separately with red on the old code, then each with green after the fix.',
    'node \'' + scriptPath.replaceAll("'", "'\\''") + '\' <red|green> <token> <relative-test-file> <unique-test-name> -- <executable> <arguments...>',
    'Use a distinct named test per case. Keep files, test names and commands identical across stages. Include the test path in the command.',
    testRepair,
    'Use Node --test --test-reporter=tap --test-name-pattern=NAME FILE, Vitest run --maxWorkers=1 --reporter=verbose FILE -t NAME or pytest -v FILE -k NAME.',
    'Red must show the listed outcome (fail requires assertion failure). Green must pass. Rerun every green if sources change. Report any blockage.',
    ...cases.map(c => 'CASE ' + c.token + ' ' + c.key + ' red=' + c.outcome + ' ' + JSON.stringify(c.name)),
  ].join('\n');
}

function repository(cwd) {
  requireField(text(cwd,4096) && path.isAbsolute(cwd), 'cwd must be an absolute Git root');
  const root = realpathSync(cwd);
  const git = (...args) => execFileSync('git',['-c','core.fsmonitor=false',...args],
    {cwd:root, encoding:'utf8', maxBuffer:64*1024*1024, stdio:['ignore','pipe','pipe']});
  const [top, dir] = git('rev-parse','--show-toplevel','--absolute-git-dir').trimEnd().split('\n');
  requireField(top === root && text(dir,4096) && path.isAbsolute(dir), 'cwd must be the Git root');
  const store = path.join(dir,'repair-proof');
  requireField(lstatSync(store,{throwIfNoEntry:false})?.isSymbolicLink() !== true, 'invalid receipt directory');
  return {root,git,store};
}

// Hash files rather than HEAD so editing a pending patch invalidates proof but committing it does not.
function snapshot({root,git}, notesDir) {
  const files = git('ls-files','--cached','--others','--exclude-standard','-z').split('\0').filter(Boolean);
  const checked = new Set([root]);
  const state = createHash('sha256');
  for (const name of [...new Set(files)].sort()) {
    if (notesDir !== null && name.startsWith(notesDir+'/')) continue;
    const target = path.join(root, name);
    const stat = lstatSync(target,{throwIfNoEntry:false});
    if (!stat) continue; // A tracked deletion before staging.
    const parent = path.dirname(target);
    if (!checked.has(parent)) {
      requireField(realpathSync(parent) === parent, 'symlink in indexed file path');
      checked.add(parent);
    }
    requireField(stat.isFile() || stat.isSymbolicLink(), 'unsupported non-file Git entry');
    const content = stat.isSymbolicLink() ? readlinkSync(target,{encoding:'buffer'}) : readFileSync(target);
    state.update(JSON.stringify([name,stat.mode & 0o170111,hash(content)]));
  }
  return state.digest('hex');
}

function validFile(file) {
  return text(file,4096) && !file.includes('\\') && !file.split('/').some(s => ['', '.', '..', '.git'].includes(s));
}

function fixtureDigest({root}, file) {
  requireField(validFile(file), 'expected a repository-relative test file');
  const target = path.join(root,file);
  requireField(lstatSync(target,{throwIfNoEntry:false})?.isFile() && realpathSync(target) === target,
    'expected a regular test file inside this checkout');
  return hash(readFileSync(target));
}

const receiptFile = ({store},token,stage) => path.join(store,token+'.'+stage+'.json');
function write(file, value) {
  const temp = file + '.' + randomUUID();
  writeFileSync(temp,JSON.stringify(value),{flag:'wx',mode:0o600});
  renameSync(temp,file);
}

function receipt(repo, token, stage) {
  const file = receiptFile(repo,token,stage);
  const stat = lstatSync(file,{throwIfNoEntry:false});
  requireField(stat, 'missing ' + stage + ' receipt for ' + token);
  const error = 'invalid ' + stage + ' receipt for ' + token;
  requireField(stat.isFile() && stat.size <= 16384, error);
  let row;
  try { row = JSON.parse(readFileSync(file,'utf8')); }
  catch { throw new Error('Repair proof: ' + error); }
  requireField(record(row) && Object.keys(row).length === 11 && row.token === token && row.stage === stage
    && digest(row.revision) && digest(row.command) && digest(row.selector) && digest(row.fixture)
    && validFile(row.file) && digest(row.execution)
    && row.status === (stage === 'red' && token.startsWith('F') ? 1 : 0)
    && Number.isSafeInteger(row.durationMs) && row.durationMs >= 0 && row.durationMs <= 300_000
    && (stage === 'red' ? row.baseline === null : digest(row.baseline)), error);
  return row;
}

function compare(red, green) {
  requireField(red.command === green.command && red.selector === green.selector, 'test command or selector changed');
  requireField(red.file === green.file && red.fixture === green.fixture, 'test file changed. ' + testRepair);
  requireField(red.revision !== green.revision, 'implementation unchanged between red and green');
  requireField(green.baseline === red.execution, 'green receipt no longer matches red');
}

export function verifyProof(request) {
  return verify(request,true);
}

export function validateRed(request) {
  return verify(request,false);
}

function verify(request, complete) {
  requireField(record(request), 'expected verification request');
  const {cwd,id,rules,notesDir = null} = request;
  const cases = plan(id,rules,notesDir);
  const repo = repository(cwd);
  const commands = new Set(), tests = new Set();
  let before, revision, durationMs = 0;
  const results = cases.map(({token,...item}) => {
    const red = receipt(repo,token,'red');
    const green = complete ? receipt(repo,token,'green') : null;
    if (complete) compare(red,green);
    requireField(!commands.has(red.command) && !tests.has(red.selector), 'each case requires a distinct focused test');
    commands.add(red.command);
    tests.add(red.selector);
    before ??= red.revision;
    revision ??= snapshot(repo,notesDir);
    const current = complete ? green : red;
    requireField(before === red.revision && revision === current.revision
      && current.fixture === fixtureDigest(repo,current.file), 'stale repair proof for ' + token);
    const time = red.durationMs + (complete ? green.durationMs : 0);
    durationMs += time;
    return {...item, before:red.status === 1 ? 'fail' : 'pass', ...(complete ? {after:'pass'} : {}), durationMs:time};
  });
  return {revision,durationMs,cases:results};
}

// A command exit code alone cannot tell an assertion from missing dependencies or an empty test run.
function checkResult(result, name, fail) {
  requireField(!result.error && !result.signal, 'focused test failed to execute or timed out');
  const output = stripVTControlCharacters(result.stdout+'\n'+result.stderr);
  const lines = output.split(/\r?\n/).map(line => line.trim());
  const runs = lines.filter(line => /^(?:(?:not )?ok \d+ - |[×✓] |.+::[^:]+ (?:FAILED|PASSED))/.test(line)
    && !/ # (?:SKIP|TODO)\b/i.test(line));
  requireField(runs.length <= 1,'use a single focused test per case');
  const named = runs.some(line => {
    const tap = /^(not ok|ok) \d+ - (.*)$/.exec(line);
    if (tap) return tap[2] === name && tap[1] === (fail ? 'not ok' : 'ok');
    const vitest = /^([×✓]) (.+?)(?: \d+ms)?$/.exec(line);
    if (vitest) return vitest[2].endsWith(' > '+name) && vitest[1] === (fail ? '×' : '✓');
    const pytest = /^.+::([^:]+?) (FAILED|PASSED)(?:\s+\[.*\])?$/.exec(line);
    return pytest && pytest[1] === name && pytest[2] === (fail ? 'FAILED' : 'PASSED');
  });
  if (fail) requireField(result.status === 1 && named && /AssertionError|ERR_ASSERTION|^E\s+assert /m.test(output),
    'expected named assertion failure on old code');
  else requireField(result.status === 0 && named, 'expected named test to pass');
}

function run([stage,token,file,name,separator,...command]) {
  requireField(['red','green'].includes(stage), 'expected stage red or green');
  const parts = /^([PF])([a-f0-9]{8})?_[a-f0-9]{64}$/.exec(token);
  requireField(parts, 'invalid case token');
  const notesDir = parts[2] ? '.codedeck/runs/'+parts[2] : null;
  requireField(text(name,512) && separator === '--' && command.length && command.every(s=>text(s,4096)),
    'expected test name and -- executable arguments');
  const repo = repository(process.cwd());
  const fixture = fixtureDigest(repo,file);
  requireField(command.some(arg=>arg === file || arg === './'+file || arg === path.resolve(file)),
    'include the test file in the command');
  const red = stage === 'green' ? receipt(repo,token,'red') : null;
  const row = {token,stage,file,fixture,selector:hash(JSON.stringify([file,name])), command:hash(JSON.stringify(command)),
    revision:snapshot(repo,notesDir), baseline:red ? red.execution : null};
  if (red) compare(red,row);
  const out = receiptFile(repo,token,stage);
  mkdirSync(repo.store,{recursive:true,mode:0o700});
  write(out,{pending:true}); // Any failed or interrupted rerun invalidates the previous success.
  const start = performance.now();
  const result = spawnSync(command[0],command.slice(1),{shell:false,encoding:'utf8',timeout:300_000,
    stdio:['ignore','pipe','pipe'],maxBuffer:8*1024*1024});
  const durationMs = Math.ceil(performance.now()-start);
  checkResult(result,name,stage === 'red' && parts[1] === 'F');
  requireField(row.revision === snapshot(repo,notesDir) && row.fixture === fixtureDigest(repo,file),
    'sources changed during focused test');
  write(out,{...row,status:result.status,durationMs,execution:hash(randomUUID())});
  console.log('Recorded ' + stage + ' ' + token + ' ' + row.revision);
}

// Node resolves an entry script through symlinks (e.g. /var -> /private/var) but preserves argv[1].
if (script && process.argv[1] && path.isAbsolute(process.argv[1]) && realpathSync(process.argv[1]) === script) {
  try { run(process.argv.slice(2)); }
  catch (error) {
    console.error(error.message.startsWith('Repair proof:') ? error.message : 'Repair proof: cannot access Git worktree or receipts');
    process.exitCode = 1;
  }
}
