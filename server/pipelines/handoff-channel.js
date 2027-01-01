import path from 'node:path';
import { createHash } from 'node:crypto';
import { redactReviewText } from '../cli-naming-client.js';
import { constants } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { NOTES_DIR, verifiedRunFolder, writeHandoffFile } from './run-notes.js';

const requestPattern = /^(\d{1,2}-[1-9]\d*) ([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}) (COMPLETE|CONTINUE)$/;
/** Opens the line that names the pinned list of covered phases in a sent command. */
export const COVERAGE_PREFIX = 'Covered phases brief SHA-256: ';
const clean = text => redactReviewText(text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ''));
async function inspect(fs, target) {
  try { return await fs.lstat(target); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// Only inspect known project manifests. Absence of a local runner is advisory:
// the project may intentionally use a different environment.
async function runnerHints(fs, root) {
  const hints = [];
  for (const dir of ['', 'frontend', 'client', 'server', 'backend']) {
    const base = path.join(root,dir);
    if (dir && !(await inspect(fs,base))?.isDirectory()) continue;
    const file = path.join(base, 'package.json');
    const stat = await inspect(fs,file);
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 262144) continue;
    const raw = await fs.readFile(file,'utf8');
    const invalid = () => new TypeError('Invalid runner manifest '+path.posix.join(dir,'package.json'));
    const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    let manifest;
    try { manifest = JSON.parse(raw); } catch { throw invalid(); }
    if (!record(manifest)) throw invalid();
    for (const field of ['dependencies','devDependencies']) {
      if (!Object.hasOwn(manifest,field)) continue;
      const entries = manifest[field];
      if (!record(entries)) throw invalid();
      for (const tool of ['vitest','jest']) {
        if (Object.hasOwn(entries,tool) && (typeof entries[tool] !== 'string' || !entries[tool].trim())) throw invalid();
      }
    }
    for (const tool of ['vitest','jest']) {
      if (!manifest.devDependencies?.[tool] && !manifest.dependencies?.[tool]) continue;
      const bin = 'node_modules/.bin/' + tool;
      if (!(await inspect(fs,path.join(base,bin))) && (!dir || !(await inspect(fs,path.join(root,bin)))))
        hints.push(path.posix.join(dir,bin));
    }
  }
  return hints.length ? 'Declared runners missing in this checkout: '+hints.join(', ')+'. Verify the project’s documented setup before running those checks. ' : '';
}

function describe(answer) {
  if (typeof answer?.ok !== 'boolean') throw new TypeError('Expected handoff validation outcome');
  if (answer.action !== undefined && !(answer.ok ? ['accept'] : ['correct','advance','wait','blocked','restart']).includes(answer.action))
    throw new TypeError('Invalid handoff action');
  if (answer.stage !== undefined && (typeof answer.stage !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(answer.stage)))
    throw new TypeError('Invalid handoff stage');
  if (answer.ok) return 'Ready to submit. Final verification still runs.';
  if (typeof answer.reason !== 'string' || !answer.reason.trim()) throw new TypeError('Expected handoff reason');
  for (const field of ['report','correction']) {
    if (answer[field] !== undefined && (typeof answer[field] !== 'string' || !answer[field].trim()))
      throw new TypeError('Expected handoff ' + field);
  }
  const guidance = answer.action === 'restart' ? 'Submit CONTINUE to request a fresh attempt. The controller will recheck your inputs.' : null;
  return clean([...new Set([answer.reason,answer.report,answer.correction,guidance].filter(Boolean))].join('\n\n'));
}

// The controller services one preview at a time on its normal observation tick.
// No request can choose a path, submit a signal, or mutate the quality journal.
export async function openHandoffChannel({worktreePath,notesDir,stepIndex,attempt,fs,inspectRunners=false}) {
  if (typeof worktreePath !== 'string' || !path.isAbsolute(worktreePath)) throw new TypeError('Invalid worktreePath');
  if (typeof notesDir !== 'string' || !NOTES_DIR.test(notesDir)) throw new TypeError('Invalid notesDir');
  if (!Number.isInteger(stepIndex) || stepIndex<0 || stepIndex>99) throw new TypeError('Invalid stepIndex');
  if (!Number.isSafeInteger(attempt) || attempt<1) throw new TypeError('Invalid attempt');
  if (!fs || ['realpath','lstat','open','writeFile','readFile','rename','rm'].some(k=>typeof fs[k]!=='function'))
    throw new TypeError('Expected handoff fs');
  if (typeof inspectRunners !== 'boolean') throw new TypeError('Expected inspectRunners boolean');
  const scope = stepIndex+'-'+attempt;
  const write = (name,content) => writeHandoffFile(fs,worktreePath,notesDir,name,content);
  const source = await readFile(new URL('./validate-handoff.mjs',import.meta.url),'utf8');
  await write('validate-handoff.mjs',source.replace('__STEP_ATTEMPT__',scope));
  const hints = inspectRunners ? await runnerHints(fs,worktreePath) : '';
  const guidance = hints+'Before submitting a handoff, from the worktree root run node '+notesDir+
    '/validate-handoff.mjs with your proposed status (CONTINUE or COMPLETE) if Node is available. Fix rejected evidence before submitting. READY applies only to this stage. Record an essential check you cannot run as skipped, with what you tried. Never substitute a skip for a pass.';
  const request = path.join(worktreePath,notesDir,'handoff-request.txt');
  // A step has an independent brief, a repair brief or a list of covered phases. Each must survive
  // previews and restarts without being overwritten by proof instructions.
  const briefName = 'handoff-brief-'+scope+'.txt';
  const digest = text => createHash('sha256').update(text).digest('hex');
  let briefDigest;
  async function verifyBrief() {
    if (briefDigest === undefined) return;
    const folder = await verifiedRunFolder(fs,worktreePath,notesDir);
    const handle = await fs.open(path.join(folder,briefName),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1048576) throw new Error('Unsafe handoff brief');
      const text = await handle.readFile('utf8');
      if (digest(text) !== briefDigest) throw new Error('Handoff brief changed during verification');
      return text;
    } finally { await handle.close(); }
  }
  async function pin(text) {
    if (typeof text !== 'string' || !text.trim() || /[\x00-\x08\x0b-\x1f\x7f]/.test(text)) throw new TypeError('Invalid handoff brief');
    await write(briefName,text);
    briefDigest = digest(text);
    await verifyBrief();
  }
  let lastNonce, lastRequest;
  return {
    guidance,
    verifyBrief,
    async restoreBrief(value) {
      if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new TypeError('Invalid handoff brief digest');
      briefDigest = value;
      return verifyBrief();
    },
    async pinBrief(text) {
      await pin(text);
      return 'Independent brief SHA-256: '+briefDigest+'\nRead '+notesDir+'/'+briefName+
        ' in full first. All its instructions and requirements apply. Do not read earlier notes, brief.md or verdicts before reconciliation. Use NEEDS_INPUT if the file is unavailable or its hash differs.';
    },
    async pinRepairBrief(text) {
      await pin(text);
      return 'Repair brief SHA-256: '+briefDigest+'\nRead '+notesDir+'/'+briefName+
        ' in full before editing. Follow all findings and any DESIGN and REGRESSION requirements. Use NEEDS_INPUT if the file is unavailable or its hash differs.';
    },
    // For a step without an independent brief: nothing it may read is withheld from it.
    async pinCoverage(text, { includesPrompt = false } = {}) {
      if (typeof includesPrompt !== 'boolean') throw new TypeError('Expected includesPrompt boolean');
      await pin(text);
      const describes = includesPrompt
        ? 'It holds the step prompt and every phase this check covers.'
        : 'It lists every phase this check covers.';
      return COVERAGE_PREFIX+briefDigest+'\nRead '+notesDir+'/'+briefName+
        ' in full first. '+describes+' Use NEEDS_INPUT if the file is unavailable or its hash differs.';
    },
    async pinDeliveries(text) {
      const name = 'handoff-deliveries-'+scope+'.txt';
      await write(name,text);
      return notesDir+'/'+name+' (SHA-256 '+digest(text)+')';
    },
    async publish(answer) {
      const name = 'handoff-'+scope+'.txt';
      await write(name,describe(answer));
      const published = {...answer,reportPath:notesDir+'/'+name};
      for (const field of ['reason','report','correction'])
        if (answer[field] !== undefined) published[field] = clean(answer[field]);
      return published;
    },
    async poll(validate) {
      if (typeof validate !== 'function') throw new TypeError('Expected handoff validator');
      const stat = await inspect(fs,request);
      if (!stat) return;
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128) throw new Error('Unsafe handoff request');
      // Local atomic replacements change inode. Remote stats use whole seconds,
      // so reread periodically even when size and timestamp are identical.
      const keyStamp = [stat.ino,stat.mtimeMs,stat.ctimeMs,stat.size].join('/');
      if (lastRequest?.stamp === keyStamp && (stat.ino || Date.now()-lastRequest.at < 10000)) return;
      await verifiedRunFolder(fs,worktreePath,notesDir);
      const handle = await fs.open(request,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let match;
      try {
        const actual = await handle.stat();
        if (!actual.isFile() || actual.nlink !== 1 || actual.size > 128) throw new Error('Unsafe handoff request');
        match = requestPattern.exec(await handle.readFile('utf8'));
      } finally { await handle.close(); }
      if (!match) throw new Error('Invalid handoff request');
      lastRequest = {stamp:keyStamp,at:Date.now()};
      const [,key,nonce,signal] = match;
      if (key!==scope || nonce===lastNonce) return;
      lastNonce=nonce;
      const answer = await validate(signal);
      const text = describe(answer);
      const ready = answer.ok || answer.action === 'advance';
      await write('handoff-response.txt',nonce+'\n'+(ready?'READY':'REJECTED')+'\n'+text);
    },
  };
}
