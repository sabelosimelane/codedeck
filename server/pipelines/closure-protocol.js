import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { evidenceReader, closingNoteProblem } from './test-protocol.js';
import { parseTestProofs } from './test-proof.js';
import { assessClosure, openCheckReason, requiredCheckIds } from './closure-decision.js';
import { evaluateAdaptiveAcceptance } from './adaptive-verification.js';

export function isDelivery(run) {
  return run.purpose !== 'eval' && run.definition.closureCapability === 'delivery-v1';
}

// Legacy saved mappings could take the independent checkpoint out of the
// repair loop. Preserve custom and combined workflows without a dedicated
// replacement. Use the same projection at closure, including after reattach.
export function deliveryDefinition(run) {
  const {definition} = run;
  if (!isDelivery(run)) return definition;
  const {steps} = definition;
  const assigned = steps.findIndex(step=>step.reviewCapability);
  if (assigned < 0 || steps[assigned].reviewCapability !== 'independent' ||
      steps.some((step,i)=>i!==assigned && step.reviewCapability)) return definition;
  const reviewer = steps.findIndex(step=>step.role?.trim().toLowerCase()==='reviewer');
  const test = steps.findLastIndex(step=>step.testCapability==='test-v1');
  if (reviewer<=assigned || reviewer>=test || steps[test].repeat.mode!=='loop_back' ||
      reviewer<steps[test].repeat.toStepIndex) return definition;
  const updated = steps.slice();
  const {reviewCapability,...previous} = steps[assigned];
  updated[assigned] = previous;
  updated[reviewer] = {...steps[reviewer],reviewCapability};
  return {...definition,steps:updated};
}

function noteProblem(run, testIndex, noteStore, events, manifest) {
  const attempt = run.steps[testIndex].attempt;
  const content = noteStore.lastContent(run.id, testIndex);
  if (!content) return 'Missing verification note.';
  const problem = closingNoteProblem(content, attempt, run.definition.steps[testIndex], manifest);
  if (problem) return problem;
  try {
    for (const proof of parseTestProofs(content)) {
      const latest = events.findLast(e => e.kind === 'check' && e.body.checkId === proof.checkId);
      if (latest?.body.attempt !== attempt || latest.body.stepIndex !== testIndex || !isDeepStrictEqual(latest.body.proof,proof))
        return 'Verification note differs from recorded proof for ' + proof.checkId;
    }
  } catch {
    return 'Record valid structured verification evidence for this attempt.';
  }
  return null;
}

// The preflight snapshot predates the final commit. Keep a bounded set of
// positive overlap witnesses from the verified delivery without exposing paths.
function ancestryFor(manifest) {
  const ancestry=[];
  let remaining=384;
  function hash(value){
    if(typeof value!=='string' || !value.trim()) throw new TypeError('Invalid closure repository or file');
    return createHash('sha256').update(value).digest('hex');
  }
  for(const repo of manifest.repositories){
    if(!remaining || ancestry.length===32) break;
    if(!repo.complete || repo.inheritedUncommitted!==false || !repo.committedFiles.length) continue;
    const files=repo.committedFiles.slice(0,remaining).map(file=>hash(file.path));
    ancestry.push({repository:hash(repo.repository),headCommit:repo.headCommit,baseCommit:repo.baseCommit,files});
    remaining-=files.length;
  }
  return ancestry;
}

const LIMIT_REASON = 'Round limit reached with work still open.';

// What is open, independent of the candidate it was found on: the owner of the next
// action and the set of reasons. Reasons name their check, field or open count, so a
// change in any of them is progress and a new identity.
function blockerIdentity(body) {
  return JSON.stringify([body.route, [...new Set(body.reasons)].filter(reason => reason !== LIMIT_REASON).sort()]);
}

// Take the history after the filesystem reads, so negative results arriving during
// inspection are included. Never reuse an old transition verdict as evidence.
// With record false the decision is only read: nothing is stored, so a later real decision is
// not taken for a repeat of this one. `acceptance` is what an adaptive run is also judged by
// (whether its verifier is independent, how many questions to the owner are open); null for any other run.
export async function inspectClosure({ run, store, noteStore, buildManifest, readPlan, stage, fs, record = true, acceptance = null }) {
  if (typeof record !== 'boolean') throw new TypeError('inspectClosure: record must be true or false');
  const stepIndex = run.currentStepIndex;
  const attempt = run.steps[stepIndex].attempt;
  const steps = deliveryDefinition(run).steps;
  const testIndex = steps.findLastIndex(step => step.testCapability === 'test-v1');
  const reviewIndex = steps.findLastIndex(step => step.reviewCapability);
  const plan = await readPlan(run);
  const tasksComplete = plan.status === 'phased'
    ? plan.phases.every(phase => phase.done === phase.total)
    : !plan.required && ['no_phases','absent'].includes(plan.status);
  const manifest = await buildManifest(run);
  const candidateDigest = manifest.complete && manifest.repositories.every(repo => repo.baseCommit)
    ? manifest.manifestDigest : null;
  const { snapshots, events, corruptRecords } = store.readRunHistory(run.id);
  const snapshot = snapshots.at(-1);
  if (!snapshot || corruptRecords.length) throw new Error('Cannot verify missing or corrupt workflow evidence');
  const tasksOpen = plan.status === 'phased' ? plan.phases.reduce((sum, phase) => sum + phase.total - phase.done, 0) : undefined;
  const {decision,repairs} = assessClosure({snapshot, events, candidateDigest, testIndex,
    reviewIndex: reviewIndex < 0 ? null : reviewIndex, tasksComplete, tasksOpen,
    // Unknown bases leave the candidate without a digest, which already blocks the close.
    baseCommits: manifest.repositories.map(repo => repo.baseCommit).filter(Boolean)});
  // A decision that stays open leaves nothing to the owner yet: what was not settled is tried again.
  const block = (reason, route = decision.route) => {
    const open = (decision.unverified ?? []).map(openCheckReason);
    delete decision.unverified;
    Object.assign(decision, {status:'blocked', route: route ?? (open.length ? 'test' : null)});
    decision.reasons.push(...open, reason);
  };
  let problem = noteProblem(run,testIndex,noteStore,events,manifest);
  if (!problem) {
    const latest = new Map(events.filter(e=>e.kind==='check').map(e=>[e.body.checkId,e.body]));
    let read;
    for (const body of latest.values()) {
      if (!body.evidenceDigest || body.stepIndex !== testIndex || body.candidateDigest !== candidateDigest) continue;
      read ??= evidenceReader(run,manifest.repositories,fs);
      try {
        if ((await read(body.proof.evidence)).source.digest === body.evidenceDigest) continue;
      } catch {
        // Missing or unsafe evidence cannot substantiate a previous result.
      }
      problem = 'Evidence changed or unavailable for '+body.checkId;
      break;
    }
  }
  // A note or evidence in doubt is the tester's to put right.
  if (problem) block(problem, decision.route ?? 'test');
  if (acceptance && decision.status !== 'blocked') {
    const blockers = evaluateAdaptiveAcceptance({...acceptance,
      obligationIds: run.definition.adaptive.obligations.map(item => item.id),
      settledIds: [...requiredCheckIds(snapshot,events), ...decision.deferrals],
      judgedFirst: events.some(e => e.kind === 'initial_test' && e.body.stepIndex === testIndex &&
        e.body.attempt === run.steps[testIndex].attempt)});
    for (const {route,reason} of blockers) block(reason, decision.route ?? route);
  }
  if (stage === 'limit') block(LIMIT_REASON);
  const body = {version:1,stepIndex,attempt,stage,candidateDigest,...decision};
  if(stage==='completion' && decision.status!=='blocked'){
    const ancestry=ancestryFor(manifest);
    if(ancestry.length) Object.assign(body,{version:2,ancestry});
  }
  // A repeat is the same open items after another attempt, whatever happened to the
  // fingerprint in between: a note added to the plan or a reworded handoff changes the
  // candidate without closing anything. A limit decision records a pause, not an attempt,
  // so it neither counts as the previous attempt nor hides the one before it.
  const previous = events.findLast(e => e.kind === 'closure' && e.body.stage !== 'limit');
  const repeated = stage !== 'limit' && body.status === 'blocked' && previous?.body.status === 'blocked' &&
    previous.snapshotId === snapshot.id && blockerIdentity(previous.body) === blockerIdentity(body);
  const key = createHash('sha256').update(JSON.stringify([snapshot.id,body,events.at(-1)?.id])).digest('hex');
  if (record) store.appendEvent({runId:run.id,snapshotId:snapshot.id,kind:'closure',actor:'server',body,dedupeKey:'closure:'+key});
  return { ...decision, repairs, candidateDigest, repeated, testIndex, reviewIndex };
}
