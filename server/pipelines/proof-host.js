import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { proofInstructions } from '../../repair-proof/index.mjs';
import { NOTES_DIR, writeHandoffFile } from './run-notes.js';

const script = fileURLToPath(new URL('../../repair-proof/index.mjs',import.meta.url));
const source = await readFile(script,'utf8');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value);

function requireProof(ok, message) {
  if (!ok) throw new Error('Repair proof: ' + message);
}

function scope(run) {
  requireProof(record(run) && record(run.definition),'expected a workflow run');
  requireProof(text(run.host) && run.host === run.host.trim(),'invalid host');
  requireProof(text(run.worktreePath) && path.isAbsolute(run.worktreePath),'invalid worktreePath');
  const notesDir = run.definition.notesDir;
  requireProof(typeof notesDir === 'string' && NOTES_DIR.test(notesDir),'invalid notesDir');
  return notesDir;
}

function remoteTools(host,resolveHostTools) {
  requireProof(typeof resolveHostTools === 'function','missing remote host resolver');
  try { return resolveHostTools(host); }
  catch { throw new Error('Repair proof: cannot reach selected host'); }
}

export async function proofScript(run,resolveHostTools) {
  const notesDir = scope(run);
  if (run.host === 'local') return script;
  const fs = remoteTools(run.host,resolveHostTools)?.fs;
  requireProof(fs && ['realpath','lstat','open','writeFile','rename','rm'].every(k => typeof fs[k] === 'function'),
    'missing remote fs capability');
  const name = 'repair-proof.mjs';
  try { await writeHandoffFile(fs,run.worktreePath,notesDir,name,source); }
  catch { throw new Error('Repair proof: cannot provision executable in the run notes'); }
  return path.join(run.worktreePath,notesDir,name);
}

// The remote notes folder and checkout are writable by the agents. Only the application copy of
// the checker is executable here. Send case names as data in a separate, shell-safe argument.
const checker = source + `
try {
  const request = JSON.parse(Buffer.from(process.argv[1],'base64url').toString('utf8'));
  console.log(JSON.stringify(verifyProof({...request,cwd:process.cwd()})));
} catch (error) {
  console.log(JSON.stringify({error:error.message}));
}`;

const invalid = 'invalid host verification response';
function validateResult(result,rules) {
  requireProof(record(result),invalid);
  if (Object.keys(result).length === 1 && typeof result.error === 'string') {
    const safe = /^Repair proof: (?:(?:(?:missing|invalid) (?:red|green) receipt for|stale repair proof for) [PF](?:[a-f0-9]{8})?_[a-f0-9]{64}|test command or selector changed|test file changed|implementation unchanged between red and green|green receipt no longer matches red|each case requires a distinct focused test|expected a regular test file inside this checkout|unsupported non-file Git entry|symlink in indexed file path)$/;
    if (safe.test(result.error)) throw new Error(result.error);
    throw new Error('Repair proof: host could not check this worktree');
  }
  const {revision,durationMs,cases} = result;
  const expected = rules.flatMap(rule => rule.cases.map(item => ({...item,key:rule.key})));
  requireProof(Object.keys(result).length === 3 && typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision)
    && Number.isSafeInteger(durationMs) && durationMs >= 0 && Array.isArray(cases) && cases.length === expected.length,invalid);
  let total = 0;
  for (const [i,item] of cases.entries()) {
    const {key,name,outcome} = expected[i];
    requireProof(record(item) && Object.keys(item).length === 6 && item.key === key && item.name === name
      && item.outcome === outcome && item.before === outcome && item.after === 'pass'
      && Number.isSafeInteger(item.durationMs) && item.durationMs >= 0 && item.durationMs <= 600_000,
      invalid + ' at case ' + (i+1));
    total += item.durationMs;
  }
  requireProof(total === durationMs,invalid + ' duration');
  return result;
}

export async function verifyOnHost(run,resolveHostTools,request) {
  const notesDir = scope(run);
  requireProof(record(request) && request.notesDir === notesDir,'wrong assignment scope');
  const {id,rules} = request;
  proofInstructions(id,rules,notesDir); // Same case, identity and scope preconditions as the local CLI.
  const targets = rules.map(({key,cases})=>({key,cases:cases.map(({name,outcome})=>({name,outcome}))}));
  const payload = Buffer.from(JSON.stringify({id,rules:targets,notesDir})).toString('base64url');
  const local = run.host === 'local';
  const execute = local ? execFile : remoteTools(run.host,resolveHostTools)?.execFile;
  requireProof(typeof execute === 'function','missing remote execFile capability');
  const options = {cwd:run.worktreePath,timeout:30_000,maxBuffer:1024*1024,encoding:'utf8'};
  let stdout;
  try {
    stdout = await new Promise((resolve,reject) => {
      execute(local ? process.execPath : 'node',['--input-type=module','-e',checker,payload],options,
        (error,output) => error ? reject(error) : resolve(output));
    });
  } catch {
    // execFile errors include the command and SSH diagnostics. Never put those into a workflow note.
    throw new Error('Repair proof: cannot run the host checker. Check Git and Node availability on this host.');
  }
  requireProof(typeof stdout === 'string',invalid);
  let result;
  try { result = JSON.parse(stdout); }
  catch { throw new Error('Repair proof: ' + invalid); }
  return validateResult(result,targets);
}
