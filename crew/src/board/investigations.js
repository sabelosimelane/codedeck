/**
 * Read-only investigations of an adaptive round: each tests one falsifiable cause. Accepted evidence
 * confirms or refutes it, cancels the work that has nothing left to explain and asks for the stop of
 * whoever is doing it, all in one transaction (Spec §6.1 and §6.2).
 */
import { createHash, randomBytes } from 'node:crypto';
import { demand, isObject, text } from '../guard.js';
import { duplicateOf, qualifies, settle, unitsOf, validateEvidence, validateHypothesis } from '../investigation.js';
import { Refused } from './errors.js';
import { MOST_PIECES } from './plan.js';
import { checkedRecord, detailOf } from './reuse-records.js';
import { insert, readRows } from './rows.js';

const STOP_VIA = ['no_turn', 'turn_ended', 'restart'];
const LIVE = ['open', 'confirmed', 'redundant'];
const ENDED = ['merged', 'dropped'];
const cut = (value, most) => (value.length <= most ? value : `${value.slice(0, most - 6)} (cut)`);
const sha = value => createHash('sha256').update(value).digest('hex');
const sorted = value => JSON.stringify(value, (_key, entry) => isObject(entry)
  ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
/** The fields of a hypothesis, without what the board knows about it. */
const given = ({ id, state, generation, explains, pieceId, evidenceId, by, ...hypothesis }) => hypothesis;

export function createInvestigations({ db, now, transaction, currentLink, onStops, context, piecesOf, unitsOfRun, membersOf,
  comparable, hasRepairIssues, demandBuilder, demandSplit, insertWork, newPiece, setPiece, setMember, observeStaffing, post, nextNumber }) {
  demand(typeof onStops === 'function', 'createInvestigations: onStops must be a function');

  const events = (runId, kind, subject) => readRows(db, 'events', subject === undefined ? { run_id: runId, kind } : { run_id: runId, kind, subject });
  const records = (runId, kind, subject) => events(runId, kind, subject).map(row => ({ row, detail: checkedRecord(row) }));
  const write = (run, actor, kind, subject, fields) => insert(db, 'events', {
    run_id: run.id, at: now().toISOString(), actor, kind, subject, detail: detailOf(kind, { link: currentLink(), round: run.round, ...fields }),
  });
  const inRound = (run, kind, subject) => records(run.id, kind, subject).filter(one => one.detail.round === run.round);
  const generationOf = (runId, pieceId) => events(runId, 'claim', pieceId).length;

  function hypothesesOf(run) {
    const found = new Map(inRound(run, 'hypothesis').map(({ row, detail }) => [row.subject, {
      ...detail.hypothesis, id: row.subject, pieceId: detail.pieceId, state: 'open', generation: 1, explains: [], evidenceId: null, by: null,
    }]));
    for (const { row, detail: { state, generation, explains, evidenceId, by } } of inRound(run, 'hypothesis_state')) {
      demand(found.has(row.subject), `events row ${row.id}: hypothesis_state must follow its hypothesis`);
      Object.assign(found.get(row.subject), { state, generation, explains, evidenceId, by });
    }
    return [...found.values()];
  }

  /** The hypothesis each investigation piece tests. */
  const investigationsOf = run => new Map(inRound(run, 'hypothesis').map(({ row, detail }) => [detail.pieceId, row.subject]));
  const assumptionsOf = run => new Map(inRound(run, 'assumption').map(({ row, detail }) => [row.subject, detail.hypothesisId]));

  const canonical = (run, hypothesis) => {
    const file = entry => ({ ...entry, file: comparable(run, [entry.file])[0] });
    return { ...hypothesis, paths: comparable(run, hypothesis.paths), probe: file(hypothesis.probe), control: file(hypothesis.control) };
  };

  function pendingStops(runId) {
    const confirmed = new Set(events(runId, 'stop_confirmed').map(row => row.subject));
    const unconfirmed = new Set(events(runId, 'stop_unconfirmed').map(row => row.subject));
    return records(runId, 'stop_requested').filter(({ row }) => !confirmed.has(row.subject))
      .map(({ row, detail: { memberId, turn, pieceId } }) => ({ id: row.subject, memberId, turn, pieceId, requestedAt: row.at, unconfirmed: unconfirmed.has(row.subject) }));
  }
  const stopping = runId => new Set(pendingStops(runId).map(stop => stop.memberId));

  function adaptiveContext(who) {
    const found = context(who);
    demandBuilder(found.member);
    demandSplit(found.run, piecesOf(found.run));
    if (found.run.status !== 'working') throw new Refused('investigations require a working round');
    return found;
  }

  const goalOf = hypothesis => cut([
    'Read only: change no product file.',
    `Cause: ${hypothesis.cause.claim}`,
    `Symptoms: ${hypothesis.symptoms.join(', ')}`,
    `Prediction: ${hypothesis.prediction}`,
    `Probe: ${hypothesis.probe.file} :: ${hypothesis.probe.name}`,
    `Control: ${hypothesis.control.file} :: ${hypothesis.control.name}`,
    `Falsifier: ${hypothesis.falsifier}`,
    `Stop: ${hypothesis.stop}`,
    'Run both with `crew test`, publish with `crew evidence`, then `crew conclude` if it is still yours.',
  ].join('\n'), 4000);

  function investigate(who, input) {
    return transaction(() => {
      const { run, member } = adaptiveContext(who);
      validateHypothesis(input);
      // Every work piece of such a round is linked to its declared issues, which have their cause already.
      if (hasRepairIssues(run)) throw new Refused('this round has declared repair issues: add a piece for each instead of investigating');
      const units = unitsOf(input.symptoms);
      const unknown = units.filter(unit => !unitsOfRun(run).some(one => one.id === unit));
      if (unknown.length) throw new Refused(`there is no unit ${unknown.join(', ')}: crew status shows them`);
      const all = hypothesesOf(run);
      const live = all.filter(one => LIVE.includes(one.state)).map(one => ({ ...canonical(run, given(one)), id: one.id }));
      const same = duplicateOf({ given: canonical(run, input), live });
      const pieces = piecesOf(run);
      if (same) {
        const { pieceId, state } = all.find(one => one.id === same);
        return {
          hypothesis: same, piece: pieceId, created: false, claimedBy: pieces.find(one => one.id === pieceId).claimed_by,
          reason: `${same} already investigates this and is ${state}`,
          next: `Do not repeat it. Say what you know to its owner, or set separate from ${same} with a prerequisite of its own.`,
        };
      }
      const resolved = new Set(all.filter(one => one.state === 'confirmed').flatMap(one => one.explains));
      if (input.purpose === 'cause' && input.symptoms.every(symptom => resolved.has(symptom))) {
        throw new Refused('every symptom of this cause is already explained: there is nothing left to investigate');
      }
      if (pieces.filter(one => one.kind !== 'split' && one.status !== 'dropped').length >= MOST_PIECES) {
        throw new Refused(`a round holds at most ${MOST_PIECES} pieces`);
      }
      const id = `H${nextNumber(run.id, 'hypothesis', 1)}`;
      const pieceId = `P${nextNumber(run.id, 'piece', 0)}`;
      insertWork(newPiece(run, member, pieceId, {
        title: cut(`Investigate ${id}: ${input.cause.claim}`, 120), goal: goalOf(input), covers: units, paths: input.paths, depends_on: [],
      }));
      write(run, member.id, 'hypothesis', id, { pieceId, hypothesis: input });
      return { hypothesis: id, piece: pieceId, created: true, claimedBy: null, reason: null, next: `Claim ${pieceId} or leave it to another member.` };
    });
  }

  /** Takes a piece out of the round. A holder in a turn, unless it is the actor, is told to stop. */
  function cancelPiece(run, actor, piece, { hypothesisId, by }) {
    const holder = piece.claimed_by;
    const generation = generationOf(run.id, piece.id);
    observeStaffing(run, piece, 'cancelled');
    setPiece(run, piece.id, { status: 'dropped', claimed_by: null });
    write(run, actor, 'piece_cancelled', piece.id, { memberId: holder, generation, hypothesisId, by });
    if (!holder || holder === actor) return null;
    const open = readRows(db, 'turns', { run_id: run.id, round: run.round, member_id: holder }).find(turn => turn.ended_at === null);
    post(run.id, 'service', holder, `${piece.id} is cancelled: ${by} settled what it was for. Change nothing more for it.`);
    if (!open) return null;
    const id = `S${nextNumber(run.id, 'stop', 1)}`;
    write(run, actor, 'stop_requested', id, { memberId: holder, turn: open.number, pieceId: piece.id, generation, hypothesisId, by });
    // Its token dies with the claim; the crew gives it a new one once its turn has ended.
    setMember(run.id, holder, { token_hash: sha(randomBytes(32)) });
    return id;
  }

  const setState = (run, actor, one, changes) => {
    Object.assign(one, changes);
    const { state, generation, evidenceId, by, explains } = one;
    write(run, actor, 'hypothesis_state', one.id, { state, generation, evidenceId, by, explains });
  };

  const settlement = all => settle({
    hypotheses: all.map(({ id, state, symptoms, purpose, explains }) => ({ id, state, symptoms, purpose, explains })), contradicted: [],
  });

  /** Confirms, refutes and reopens what the accepted evidence settles. Returns the pieces cancelled and the stops asked. */
  function apply(run, actor, all, target, evidence, evidenceId) {
    const cancel = [];
    const changes = { evidenceId, by: null };
    if (evidence.relation === 'supports') {
      const explains = [...new Set([...target.explains, ...evidence.explains])];
      setState(run, actor, target, { ...changes, state: 'confirmed', explains });
      cancel.push({ pieceId: target.pieceId, hypothesisId: target.id, by: target.id });
    } else {
      setState(run, actor, target, { ...changes, state: 'refuted', explains: [] });
      cancel.push({ pieceId: target.pieceId, hypothesisId: target.id, by: target.id });
    }
    const assumptions = assumptionsOf(run);
    const assuming = (hypothesisId, by) => [...assumptions].filter(([, assumed]) => assumed === hypothesisId)
      .map(([pieceId]) => ({ pieceId, hypothesisId, by }));
    if (target.state === 'refuted') cancel.push(...assuming(target.id, target.id));
    const { redundant, resolved } = settlement(all);
    for (const id of redundant) {
      const one = all.find(entry => entry.id === id);
      if (one.state !== 'open') continue;
      setState(run, actor, one, { state: 'redundant', evidenceId, by: target.id });
      cancel.push({ pieceId: one.pieceId, hypothesisId: id, by: target.id }, ...assuming(id, target.id));
    }
    for (const one of all.filter(entry => entry.state === 'redundant' && entry.symptoms.some(symptom => !resolved.includes(symptom)))) {
      setState(run, actor, one, { state: 'open', generation: one.generation + 1, evidenceId, by: null });
      if (piecesOf(run).find(piece => piece.id === one.pieceId).status === 'dropped') {
        setPiece(run, one.pieceId, { status: 'open', releases: 0, turns_used: 0 });
      }
    }
    const cancelled = [];
    const stops = [];
    // The list grows as it is walked: what is built on a cancelled piece goes with it.
    for (const { pieceId, ...why } of cancel) {
      const piece = piecesOf(run).find(entry => entry.id === pieceId);
      if (ENDED.includes(piece.status)) continue;
      cancelled.push(pieceId);
      const stop = cancelPiece(run, actor, piece, why);
      if (stop) stops.push(stop);
      for (const other of piecesOf(run).filter(entry => !ENDED.includes(entry.status))) {
        if (other.depends_on.includes(pieceId)) cancel.push({ pieceId: other.id, ...why });
        else if (other.merge_after.includes(pieceId)) setPiece(run, other.id, { merge_after: other.merge_after.filter(id => id !== pieceId) });
      }
    }
    return { cancelled, stops };
  }

  const nextAfter = (accepted, state) => {
    if (!accepted) return 'This settles nothing. Publish a controlled contrast or a conclusive trace, or conclude the investigation.';
    return state === 'confirmed' ? 'Build the fix for the confirmed cause.' : 'Go on with what is still unexplained: see crew piece list.';
  };

  function evidence(who, input) {
    const { asked, ...reply } = transaction(() => {
      const { run, member } = adaptiveContext(who);
      validateEvidence(input);
      const all = hypothesesOf(run);
      const target = all.find(one => one.id === input.hypothesis);
      if (!target) throw new Refused(`there is no hypothesis ${input.hypothesis}: crew piece list shows the investigations`);
      const foreign = input.explains.filter(symptom => !target.symptoms.includes(symptom));
      if (foreign.length) throw new Refused(`${target.id} does not ask about ${foreign.join(', ')}: explain only its own symptoms`);
      const digest = sha(sorted(input));
      const known = inRound(run, 'evidence').find(one => one.detail.digest === digest);
      if (known) {
        const { resolved, unexplained } = settlement(all);
        return {
          evidence: known.row.subject, accepted: known.detail.ok, reason: known.detail.reason, state: target.state, resolved, unexplained,
          cancelled: [], stopped: [], replayed: true, next: nextAfter(known.detail.ok, target.state), asked: [],
        };
      }
      const { ok, reason } = qualifies({
        evidence: input, hypothesis: { ...canonical(run, given(target)), id: target.id },
        live: all.filter(one => one !== target && ['open', 'confirmed'].includes(one.state)).map(one => ({ ...canonical(run, given(one)), id: one.id })),
        receipts: receiptsOf(run),
      });
      const id = `E${nextNumber(run.id, 'evidence', 1)}`;
      write(run, member.id, 'evidence', id, { evidence: input, digest, ok, reason });
      // Late findings are kept; only an open cause, or a contradiction of a confirmed one, changes anything.
      const settles = ok && (target.state === 'open' || (target.state === 'confirmed' && input.relation === 'contradicts'));
      const { cancelled, stops } = settles ? apply(run, member.id, all, target, input, id) : { cancelled: [], stops: [] };
      const { resolved, unexplained } = settlement(all);
      const asked = pendingStops(run.id).filter(stop => stops.includes(stop.id));
      return {
        evidence: id, accepted: ok, reason, state: target.state, resolved, unexplained, cancelled,
        stopped: asked.map(stop => stop.memberId), replayed: false, next: nextAfter(ok, target.state), asked,
      };
    });
    // Only once it is committed: a turn is never ended for a cancellation that did not happen.
    if (asked.length) onStops(asked);
    return reply;
  }

  /** The finished focused runs of this crew run, by check id. */
  function receiptsOf(run) {
    const results = new Map(records(run.id, 'check_result').map(({ row, detail }) => [row.subject, detail]));
    return new Map(records(run.id, 'check_run').filter(({ row }) => results.has(row.subject)).map(({ row, detail: { request, identity } }) => {
      const { result, stable } = results.get(row.subject);
      return [row.subject, {
        id: row.subject, file: comparable(run, [request.file])[0], name: request.name, result, stable, material: identity.material, purpose: request.purpose,
      }];
    }));
  }

  function conclude(who, { result, reason }) {
    return transaction(() => {
      const { run, member } = adaptiveContext(who);
      demand(['refuted', 'inconclusive'].includes(result), 'conclude: result must be refuted or inconclusive');
      text(reason, 'conclude: reason');
      const investigations = investigationsOf(run);
      const piece = piecesOf(run).find(one => one.claimed_by === member.id && investigations.has(one.id));
      if (!piece) throw new Refused('you hold no investigation to conclude');
      const target = hypothesesOf(run).find(one => one.id === investigations.get(piece.id));
      const published = inRound(run, 'evidence').filter(one => one.detail.evidence.hypothesis === target.id).at(-1);
      if (!published) throw new Refused(`publish evidence for ${target.id} with \`crew evidence\` first, even if it settles nothing`);
      setState(run, member.id, target, { state: result, evidenceId: published.row.subject, by: null, explains: [] });
      observeStaffing(run, piece, 'released');
      setPiece(run, piece.id, { status: 'dropped', claimed_by: null });
      post(run.id, member.id, member.id, `${target.id} concluded ${result}: ${reason}`);
      return { hypothesis: target.id, piece: piece.id, state: result, next: 'Claim other work: see crew piece list.' };
    });
  }

  /** A fix that makes sense only if the assumed cause is true. */
  function assumable(run, hypothesisId) {
    const found = hypothesesOf(run).find(one => one.id === hypothesisId);
    if (!found) throw new Refused(`there is no hypothesis ${hypothesisId}`);
    if (!['open', 'confirmed'].includes(found.state)) throw new Refused(`${hypothesisId} is ${found.state}: nothing is to be built on it`);
  }
  const assume = (run, actor, pieceId, hypothesisId) => write(run, actor, 'assumption', pieceId, { hypothesisId });

  function stopOf(runId, id) {
    const found = records(runId, 'stop_requested', id)[0];
    demand(found, `there is no stop request ${id}`);
    return found;
  }
  const elapsed = row => Math.max(0, now().getTime() - Date.parse(row.at));
  const serviceWrite = (runId, stop, kind, fields) => insert(db, 'events', {
    run_id: runId, at: now().toISOString(), actor: 'service', kind, subject: stop.row.subject,
    detail: detailOf(kind, { link: stop.detail.link, round: stop.detail.round, ...fields }),
  });

  function stopConfirmed(runId, id, { via, tailTokens }) {
    demand(STOP_VIA.includes(via), `stopConfirmed: via must be one of ${STOP_VIA.join(', ')}`);
    demand(tailTokens === null || (Number.isSafeInteger(tailTokens) && tailTokens >= 0), 'stopConfirmed: tailTokens must be a count or null');
    transaction(() => {
      const stop = stopOf(runId, id);
      if (events(runId, 'stop_confirmed', id).length) return;
      serviceWrite(runId, stop, 'stop_confirmed', { via, elapsedMs: elapsed(stop.row), tailTokens });
      // The stopped conversation still believes in the cancelled work: the next turn starts a new one.
      setMember(runId, stop.detail.memberId, { conversation_id: null });
    });
  }

  function stopUnconfirmed(runId, id, reason) {
    text(reason, 'stopUnconfirmed: reason');
    transaction(() => {
      const stop = stopOf(runId, id);
      if (events(runId, 'stop_confirmed', id).length || events(runId, 'stop_unconfirmed', id).length) return;
      serviceWrite(runId, stop, 'stop_unconfirmed', { reason: cut(reason.replace(/[\u0000-\u001f\u007f]+/g, ' '), 300), elapsedMs: elapsed(stop.row) });
    });
  }

  return {
    investigate, evidence, conclude, assumable, assume, investigationsOf, generationOf,
    pendingStops, stopping, stopConfirmed, stopUnconfirmed,
  };
}
