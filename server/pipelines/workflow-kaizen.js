export const recoveredStop = 'Later completion on the same task';
export const unrecoveredStop = (r) =>
  r.stopReason === 'user' && !r.reportDelivered && r.issue !== recoveredStop;

// Experiments are suggestions. Refreshing the monitor never edits the workflow.
function experiment(card, runs, escapes, minSample) {
  const propose = (bottleneck, hypothesis, target, evaluate) => ({
    bottleneck,
    hypothesis,
    target,
    evaluate,
  });
  if (escapes)
    return propose(
      'Confirmed escaped defects',
      'Turn a confirmed escape into a regression case and run it before closure.',
      'Verify the latest 5 completions and keep confirmed escapes at zero across the revision.',
      checkEscapes,
    );
  if (card.risks)
    return propose(
      'Flagged completions',
      'Add the missing or deferred check to the final verification step.',
      'Verify every completion in the latest 10 settled outcomes with zero flagged completions.',
      checkQuality,
    );
  if (card.settled > card.completed)
    return propose(
      'Failed or stalled runs',
      'Identify a repeated failure in the run evidence and check its preconditions before the affected step.',
      'Verify at least 8 of the latest 10 settled outcomes with zero flagged completions.',
      checkReliability,
    );
  if (runs.slice(0, 5).filter((r) => unrecoveredStop(r)).length >= 2)
    return propose(
      'Repeated user stops',
      'Check why runs were stopped. Confirm scope and prerequisites before launch to reduce avoidable cancellations.',
      'Aim for fewer than 2 user stops in the latest 5 updated runs. Keep deliberate stops available.',
      checkStops,
    );
  if (card.interrupted)
    return propose(
      'Interrupted work',
      'Inspect the last interrupted step and test its recovery path on a comparable task.',
      'Check the latest 5 updated runs for zero interruptions and verified closure on each completion.',
      checkInterruptions,
    );
  if (card.waiting || (card.timed >= minSample && card.medianWaitMs > card.medianActiveMs))
    return propose(
      'Pending decisions or owner wait',
      'Collect recurring inputs at launch while retaining required approvals.',
      'Keep median owner wait at or below median execution over the latest 5 timed completions in the outcome window.',
      checkWait,
    );
  if (card.unknown)
    return propose(
      'Missing verification decisions',
      'Record the final verification decision against the latest evidence snapshot before closing.',
      'Verify the latest 5 completions.',
      checkVerification,
    );
  if (card.timed < minSample)
    return propose(
      'Insufficient timing evidence',
      'Keep the definition fixed and collect complete run clocks for comparable tasks.',
      'Verify the latest 5 timed completions in the outcome window before testing a speed change.',
      checkCoverage,
    );
  return propose(
    card.level === 'watch' ? card.reason : 'No confirmed bottleneck',
    'Inspect the longest step and test removing one duplicate operation while preserving verification.',
    'Reduce median execution by at least 20% over the latest 5 timed completions without lowering verified completion or introducing quality risks.',
    checkSpeed,
  );
}

function compare(card, prior, escapes, minSample) {
  if (!prior)
    return {
      verdict: 'baseline',
      assessment: 'No earlier revision with runs for this workflow and purpose.',
    };
  if (Math.min(card.settled, prior.settled) < minSample)
    return {
      verdict: 'learning',
      assessment: `Need ${minSample} settled outcomes per revision. Revision ${prior.revision} has ${prior.settled} and revision ${card.revision} has ${card.settled}.`,
    };

  // Compare against settled outcomes in both rates so missing verification and
  // failed runs cannot disappear by changing the denominator to completions.
  const observations = [];
  const changes = [];
  function rate(field, label) {
    const numerator = card[field] * prior.settled - prior[field] * card.settled;
    const denominator = prior.settled * card.settled;
    if (10 * Math.abs(numerator) >= denominator) changes.push(Math.sign(numerator));
    observations.push(`${label} ${prior[field]}/${prior.settled} → ${card[field]}/${card.settled}`);
    return numerator;
  }
  rate('completed', 'Completed');
  const verified = rate('verified', 'Verified');
  if (Math.min(card.timed, prior.timed) >= minSample && prior.medianActiveMs > 0) {
    const delta = card.medianActiveMs - prior.medianActiveMs;
    if (5 * Math.abs(delta) >= prior.medianActiveMs) changes.push(-Math.sign(delta));
    const percent = Math.round((1000 * delta) / prior.medianActiveMs) / 10;
    observations.push(`median active time ${percent > 0 ? '+' : ''}${percent}%`);
  } else {
    observations.push('timing comparison unavailable');
  }
  const gain = changes.includes(1);
  const loss = changes.includes(-1);
  const blocked = verified < 0 || card.risks > 0 || card.unknown > 0 || escapes > 0;
  if (gain && blocked) observations.push('verification or quality concerns prevent a clear win');
  const verdict = gain ? (loss || blocked ? 'mixed' : 'improved') : loss ? 'regressed' : 'steady';
  return { verdict, assessment: `Against revision ${prior.revision}, ${observations.join(', ')}.` };
}

export function addKaizen(groups, minSample, escapeLabel) {
  const previous = new Map();
  // Preserve display order. An unused definition cannot supply a baseline.
  for (const { card, runs } of [...groups].sort((a, b) => a.card.revision - b.card.revision)) {
    const key = card.workflowId + '/' + card.purpose;
    const baseline = previous.get(key);
    const prior = baseline?.card;
    const escapes = runs.filter((r) => r.issue === escapeLabel).length;
    const { evaluate, ...advice } = experiment(card, runs, escapes, minSample);
    const evidence = {
      card,
      prior,
      escapes,
      recent: runs.slice(0, 5),
      completed: runs.filter((r) => r.status === 'complete' || r.reportDelivered).slice(0, 5),
      timed: runs.filter((r) => r.timingWindow === 'current'),
    };
    card.kaizen = {
      followUp: baseline ? baseline.evaluate(evidence) : 'No prior target for this workflow and purpose.',
      previousRevision: prior ? prior.revision : null,
      escapes,
      loopRounds: runs.reduce((sum, r) => sum + r.loops, 0),
      ...advice,
      ...compare(card, prior, escapes, minSample),
    };
    if (card.total > 0) previous.set(key, { card, evaluate });
  }
}

// Use the earlier revision's selected rule. The measurements cannot establish
// whether the suggested change was actually adopted or caused the difference.
function outcome(met, evidence) {
  return `Target ${met ? 'met' : 'missed'} on observed runs. ${evidence}. Experiment adoption unconfirmed.`;
}

function pending(n, total, unit) {
  return `Pending. ${n}/${total} ${unit} observed.`;
}

const verifiedCount = (rows) => rows.filter((r) => r.quality === 'verified').length;

function checkEscapes({ completed, escapes }) {
  if (completed.length < 5) return pending(completed.length, 5, 'completions');
  const verified = verifiedCount(completed);
  return outcome(
    verified === 5 && escapes === 0,
    `${verified}/5 verified and ${escapes} escapes across this revision`,
  );
}

function checkQuality({ card }) {
  if (card.settled < 10) return pending(card.settled, 10, 'settled outcomes');
  if (!card.completed) return 'Pending. No completions to verify in the latest 10 outcomes.';
  return outcome(
    card.verified === card.completed,
    `${card.verified}/${card.completed} completions verified and ${card.risks} flagged`,
  );
}

function checkReliability({ card }) {
  if (card.settled < 10) return pending(card.settled, 10, 'settled outcomes');
  return outcome(
    card.verified >= 8 && !card.risks,
    `${card.verified}/10 outcomes verified and ${card.risks} flagged`,
  );
}

function checkStops({ recent }) {
  const closed = recent.filter((r) => ['complete', 'error', 'stopped'].includes(r.status));
  if (closed.length < 5) return pending(closed.length, 5, 'finished runs among the latest updates');
  const count = closed.filter((r) => unrecoveredStop(r)).length;
  return outcome(count < 2, `${count} user stops in 5 runs`);
}

function checkInterruptions({ recent }) {
  const observed = recent.filter((r) => ['complete', 'error', 'stopped', 'interrupted'].includes(r.status));
  if (observed.length < 5)
    return pending(observed.length, 5, 'outcomes or interruptions among the latest updates');
  const count = observed.filter((r) => r.status === 'interrupted').length;
  const completed = observed.filter((r) => r.status === 'complete' || r.reportDelivered).length;
  const verified = verifiedCount(observed);
  if (!count && !completed) return 'Pending. No completions to verify in the latest 5 runs.';
  return outcome(
    !count && verified === completed,
    `${count} interruptions in 5 runs and ${verified}/${completed} completions verified`,
  );
}

function checkVerification({ completed }) {
  if (completed.length < 5) return pending(completed.length, 5, 'completions');
  const verified = verifiedCount(completed);
  return outcome(verified === 5, `${verified}/5 completions verified`);
}

function checkCoverage({ timed }) {
  if (timed.length < 5) return pending(timed.length, 5, 'timed completions');
  const verified = verifiedCount(timed);
  return outcome(verified === 5, `${verified}/5 timed completions verified`);
}

function checkWait({ card, timed }) {
  if (timed.length < 5) return pending(timed.length, 5, 'timed completions');
  const met = card.medianWaitMs <= card.medianActiveMs;
  return outcome(
    met,
    `Median owner wait was ${met ? 'at or below' : 'above'} median execution over 5 completions`,
  );
}

function checkSpeed({ card, prior, timed, escapes }) {
  if (timed.length < 5) return pending(timed.length, 5, 'timed completions');
  if (!prior.medianActiveMs) return 'Pending. A positive earlier execution median is required.';
  const fast = 5 * card.medianActiveMs <= 4 * prior.medianActiveMs;
  const safe =
    card.verified * prior.settled >= prior.verified * card.settled &&
    !card.unknown &&
    !card.risks &&
    !escapes;
  return outcome(
    fast && safe,
    `Median execution ${fast ? 'fell by at least 20%' : 'did not fall by 20%'}. Quality checks ${safe ? 'passed' : 'incomplete or worse'}`,
  );
}
