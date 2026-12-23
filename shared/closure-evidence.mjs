// The ledger and Task view must agree on what can be presented as a successful decision.
export function validateClosure(body) {
  const check = (ok, field) => {
    if (!ok) throw new TypeError('Invalid closure ' + field);
  };
  check(
    body !== null &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Object.keys(body).length === (body.version === 2 ? 10 : 9) + (Object.hasOwn(body, 'knownFailures') ? 1 : 0),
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
  if (body.status === 'blocked') check(body.reasons.length > 0, 'reasons');
  else check((body.status === 'deferred') === body.deferrals.length > 0, 'deferrals');
}
