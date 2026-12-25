/** The checks a completion decision left open: deferred by the owner, or left for them after the run. */
export function openCheckIds({ deferrals = [], unverified = [] }) {
  return [...deferrals, ...unverified.map(({ id }) => id)];
}

/** The same in words, saying whose decision each was, or null when none is open. */
export function describeOpenChecks({ deferrals = [], unverified = [] }) {
  return [
    deferrals.length ? 'Owner deferred ' + deferrals.join(', ') : null,
    unverified.length ? 'Left for the owner after the run: ' + unverified.map(({ id }) => id).join(', ') : null,
  ].filter(Boolean).join('. ') || null;
}

// The ledger and Task view must agree on what can be presented as a successful decision.
export function validateClosure(body) {
  const check = (ok, field) => {
    if (!ok) throw new TypeError('Invalid closure ' + field);
  };
  check(
    body !== null &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Object.keys(body).length === (body.version === 2 ? 10 : 9)
        + ['knownFailures', 'unverified'].filter((key) => Object.hasOwn(body, key)).length,
    'fields',
  );
  check(body.version === 1 || body.version === 2, 'version');
  if (body.version === 2) {
    check(body.stage === 'completion' && ['verified', 'deferred'].includes(body.status), 'ancestry stage');
    check(Array.isArray(body.ancestry) && body.ancestry.length > 0 && body.ancestry.length <= 32, 'ancestry');
    const hash = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
    const commit = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
    let count = 0;
    for (const item of body.ancestry) {
      check(item && typeof item === 'object' && Object.keys(item).length === 4, 'ancestry entry');
      check(hash(item.repository), 'ancestry.repository');
      check(commit(item.headCommit), 'ancestry.headCommit');
      check(commit(item.baseCommit), 'ancestry.baseCommit');
      check(Array.isArray(item.files) && item.files.length && item.files.every(hash), 'ancestry.files');
      count += item.files.length;
      check(count <= 384, 'ancestry file count');
    }
  }
  check(Number.isSafeInteger(body.stepIndex) && body.stepIndex >= 0, 'stepIndex');
  check(Number.isSafeInteger(body.attempt) && body.attempt >= 1, 'attempt');
  check(['test', 'commit', 'completion', 'limit'].includes(body.stage), 'stage');
  check(['verified', 'deferred', 'blocked'].includes(body.status), 'status');
  if (body.stage === 'limit') check(body.status === 'blocked', 'limit status');
  check(
    (body.candidateDigest === null && body.status === 'blocked') ||
      (typeof body.candidateDigest === 'string' && /^[a-f0-9]{64}$/.test(body.candidateDigest)),
    'candidateDigest',
  );
  check(
    body.route === null ||
      (body.status === 'blocked' && ['repair', 'review', 'test', 'owner'].includes(body.route)),
    'route',
  );
  for (const key of ['reasons', 'deferrals']) {
    check(
      Array.isArray(body[key]) && body[key].every((item) => typeof item === 'string' && item.trim()),
      key,
    );
  }
  // Test failures shown to exist without the change. Left out when there are none.
  if (Object.hasOwn(body, 'knownFailures')) {
    const words = (v) => typeof v === 'string' && v.trim() !== '';
    check(
      Array.isArray(body.knownFailures) && body.knownFailures.length > 0 &&
        body.knownFailures.every((item) => item !== null && typeof item === 'object' &&
          Object.keys(item).length === 2 && words(item.id) && words(item.observed)),
      'knownFailures',
    );
  }
  // Checks no agent could settle, left for the owner after the run. Left out when there are none.
  const unverified = Object.hasOwn(body, 'unverified');
  if (unverified) {
    const words = (v) => typeof v === 'string' && v.trim() !== '';
    check(
      body.status === 'deferred' && Array.isArray(body.unverified) && body.unverified.length > 0 &&
        body.unverified.every((item) => item !== null && typeof item === 'object' &&
          Object.keys(item).length === 3 && words(item.id) && words(item.reason) &&
          words(item.outcome) && item.outcome !== 'pass') &&
        new Set(body.unverified.map((item) => item.id)).size === body.unverified.length,
      'unverified',
    );
  }
  if (body.status === 'blocked') check(body.reasons.length > 0, 'reasons');
  else check((body.status === 'deferred') === (body.deferrals.length > 0 || unverified), 'deferrals');
}
