import { redactReviewText } from '../cli-naming-client.js';
import { deliveryVerdict } from '../../shared/scoring/index.mjs';
import { isActualCriterion } from '../../shared/scoring/team.mjs';
import { isUuid } from '../../shared/pipeline-definitions.mjs';

const nonempty = (text, max) => typeof text === 'string' && text.trim().length > 0 && text.length <= max;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const verdicts = ['met', 'missed', 'unverified'];
const sourceId = (id) =>
  typeof id === 'string' &&
  /^(request|(note|question|answer|review|owner|link|requirement|event|signal|decision):[1-9]\d*)$/.test(id);
function requireField(condition, field) {
  if (!condition)
    throw Object.assign(new Error('Invalid delivery evidence field ' + field), { status: 400, field });
}
function exact(object, fields) {
  return (
    object &&
    typeof object === 'object' &&
    !Array.isArray(object) &&
    Object.keys(object).length === fields.length &&
    fields.every((k) => Object.hasOwn(object, k))
  );
}
function checkSources(sources) {
  requireField(Array.isArray(sources) && sources.length > 0, 'sources');
  const ids = new Set();
  for (const item of sources) {
    requireField(exact(item, ['id', 'text']) && sourceId(item.id) && !ids.has(item.id), 'sources.id');
    requireField(typeof item.text === 'string', 'sources.text');
    ids.add(item.id);
  }
  requireField(ids.has('request'), 'sources.request');
  return sources;
}
function validateCriteria(criteria, sources, idsOnly = false) {
  const index = new Map(sources.map((s) => (idsOnly ? [s, null] : [s.id, s.text])));
  const cited = (id, text) => index.has(id) && (idsOnly || index.get(id).includes(text));
  requireField(Array.isArray(criteria), 'criteria');
  const ids = new Set();
  for (const c of criteria) {
    requireField(exact(c, ['id', 'text', 'source', 'verdict', 'proof', 'evidenceRefs']), 'criterion');
    requireField(nonempty(c.id, 100) && !ids.has(c.id), 'criterion.id');
    ids.add(c.id);
    requireField(nonempty(c.text, 2000), 'criterion.text');
    requireField(index.has(c.source), 'criterion.source');
    requireField(verdicts.includes(c.verdict), 'criterion.verdict');
    requireField(
      Array.isArray(c.proof) && c.proof.length <= 8 && (c.verdict === 'unverified' || c.proof.length > 0),
      'criterion.proof',
    );
    for (const ref of c.proof) {
      const note = typeof ref?.source === 'string' && ref.source.startsWith('note:');
      requireField(
        exact(ref, note ? ['source', 'quote', 'check'] : ['source', 'quote']) &&
          sourceId(ref.source) &&
          ref.source !== 'request' &&
          !ref.source.startsWith('requirement:') &&
          !ref.source.startsWith('decision:') &&
          !ref.source.startsWith('question:'),
        'proof.source',
      );
      if (note) {
        requireField(
          nonempty(ref.check, 2000) &&
            nonempty(ref.quote, 2000) &&
            !ref.check.includes(ref.quote) &&
            !ref.quote.includes(ref.check) &&
            cited(ref.source, ref.check),
          'proof.check',
        );
      }
      if (ref.source.startsWith('review:')) requireField(c.verdict === 'missed', 'proof.review');
      requireField(nonempty(ref.quote, 2000) && cited(ref.source, ref.quote), 'proof.quote');
    }
    requireField(
      Array.isArray(c.evidenceRefs) &&
        JSON.stringify(c.evidenceRefs) === JSON.stringify([...new Set(c.proof.map((r) => r.source))]),
      'criterion.evidenceRefs',
    );
  }
  return criteria;
}
const conflict = () =>
  Object.assign(new Error('The delivery evidence changed. Reopen the run evidence.'), { status: 409 });
const policy = 2;
function metadata(row) {
  requireField(nonempty(row.delivery, 128), 'review.delivery');
  requireField([1, policy].includes(row.policy_version), 'review.policyVersion');
  requireField(nonempty(row.assessment_reason, 1500), 'review.reason');
  requireField([0, 1].includes(row.coverage_complete), 'review.coverage');
  return {
    policyVersion: row.policy_version,
    assessmentReason: row.assessment_reason,
    coverageComplete: row.coverage_complete === 1,
  };
}

export function createDeliveryEvidence({ db, now = () => new Date().toISOString() }) {
  requireField(typeof db?.transaction === 'function' && typeof now === 'function', 'store');
  db.exec(`CREATE TABLE IF NOT EXISTS team_delivery_reviews (
    run TEXT NOT NULL, signature TEXT NOT NULL, revision INTEGER NOT NULL, author TEXT NOT NULL,
    at TEXT NOT NULL, sources TEXT NOT NULL, criteria TEXT NOT NULL, PRIMARY KEY(run,revision))`);
  // Earlier reviews used the delivery identity directly as their signature.
  if (!db.pragma('table_info(team_delivery_reviews)').some((c) => c.name === 'delivery')) {
    db.transaction(() => {
      db.exec(`ALTER TABLE team_delivery_reviews ADD COLUMN delivery TEXT;
        ALTER TABLE team_delivery_reviews ADD COLUMN source_ids TEXT;
        UPDATE team_delivery_reviews SET delivery=signature,
          source_ids=(SELECT json_group_array(json_extract(value,'$.id')) FROM json_each(sources));`);
    }).immediate();
  }
  if (!db.pragma('table_info(team_delivery_reviews)').some((c) => c.name === 'policy_version')) {
    db.transaction(() => {
      db.exec(`ALTER TABLE team_delivery_reviews ADD COLUMN policy_version INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE team_delivery_reviews ADD COLUMN assessment_reason TEXT NOT NULL DEFAULT 'Historical assessment without source coverage';
        ALTER TABLE team_delivery_reviews ADD COLUMN coverage_complete INTEGER NOT NULL DEFAULT 0;`);
    }).immediate();
  }
  db.exec('CREATE INDEX IF NOT EXISTS team_delivery_latest ON team_delivery_reviews(run,delivery,revision)');
  function hydrate(row) {
    if (!row) return null;
    requireField(
      isUuid(row.run) && positive(row.revision) && nonempty(row.signature, 128),
      'review.identity',
    );
    requireField(['owner', 'reviewer', 'link'].includes(row.author), 'review.author');
    requireField(Number.isFinite(Date.parse(row.at)), 'review.at');
    const sources = checkSources(JSON.parse(row.sources));
    requireField(JSON.stringify(sources.map((s) => s.id)) === row.source_ids, 'review.sourceIds');
    return {
      ...metadata(row),
      runId: row.run,
      signature: row.signature,
      revision: row.revision,
      author: row.author === 'link' ? 'owner' : row.author,
      at: row.at,
      sources,
      criteria: validateCriteria(JSON.parse(row.criteria), sources),
    };
  }
  const current = (id, signature) => {
    requireField(isUuid(id) && nonempty(signature, 128), 'run identity');
    return hydrate(
      db
        .prepare(
          'SELECT * FROM team_delivery_reviews WHERE run=? AND signature=? ORDER BY revision DESC LIMIT 1',
        )
        .get(id, signature),
    );
  };
  const byDelivery = db.prepare(
    "SELECT * FROM team_delivery_reviews WHERE run=? AND delivery=? AND author!='link' ORDER BY revision DESC LIMIT 1",
  );
  const projection =
    "SELECT delivery,signature,revision,criteria,source_ids,policy_version,assessment_reason,coverage_complete FROM team_delivery_reviews WHERE run=? AND delivery=? AND author!='link' ORDER BY revision";
  const revisionFor = db.prepare(
    'SELECT COALESCE(MAX(revision),0) n FROM team_delivery_reviews WHERE run=? AND delivery=?',
  );
  const byDeliverySummary = db.prepare(projection + ' DESC LIMIT 1');
  const firstReview = db.prepare(projection + ' ASC LIMIT 1');
  const reviewed = db.prepare(
    "SELECT 1 FROM team_delivery_reviews WHERE run=? AND signature=? AND author='reviewer' AND policy_version=2 LIMIT 1",
  );
  const ownerCriterion = (c) => c.proof.some((p) => p.source.startsWith('owner:'));
  function provisional(criteria) {
    return criteria.map((c) =>
      ownerCriterion(c) ? c : { ...c, verdict: 'unverified', proof: [], evidenceRefs: [] },
    );
  }
  function mergeSources(live, earlier, criteria) {
    const merged = new Map(live.map((s) => [s.id, s]));
    const needed = new Set(criteria.flatMap((c) => [c.source, ...c.evidenceRefs]));
    for (const s of earlier) if (needed.has(s.id) && !merged.has(s.id)) merged.set(s.id, s);
    return [...merged.values()];
  }
  function state(id, signature, delivery, sources) {
    const previous = hydrate(byDelivery.get(id, delivery));
    if (!previous) return null;
    const actual = previous.criteria.filter((c) => isActualCriterion(c.text));
    if (previous.signature === signature && previous.policyVersion === policy) return previous;
    const criteria = provisional(actual);
    return {
      ...previous,
      signature,
      coverageComplete: false,
      sources: mergeSources(sources, previous.sources, criteria),
      criteria,
    };
  }
  // Validate projected fields without loading note bodies for every scorecard.
  function readProjection(row) {
    requireField(positive(row.revision) && nonempty(row.signature, 128), 'review.identity');
    const evidenceRefs = JSON.parse(row.source_ids);
    requireField(
      Array.isArray(evidenceRefs) && evidenceRefs.includes('request') && evidenceRefs.every(sourceId),
      'review.sourceIds',
    );
    const info = metadata(row);
    const criteria = validateCriteria(JSON.parse(row.criteria), evidenceRefs, true);
    const verdict = deliveryVerdict(criteria, evidenceRefs, info.coverageComplete, info.policyVersion);
    return { criteria, evidenceRefs, verdict, info };
  }
  function summary(id, signature, delivery) {
    const row = byDeliverySummary.get(id, delivery);
    const revision = revisionFor.get(id, delivery).n;
    if (!row)
      return {
        revision,
        criteria: [],
        evidenceRefs: [],
        assessed: false,
        coverageComplete: false,
        assessmentReason: 'Awaiting assessment',
        originalVerdict: null,
        policyVersion: policy,
      };
    const { criteria: original, evidenceRefs, verdict, info } = readProjection(row);
    const originalVerdict =
      row.revision === 1 ? verdict : readProjection(firstReview.get(id, delivery)).verdict;
    const fresh = row.signature === signature && info.policyVersion === policy;
    const actual = original.filter((c) => isActualCriterion(c.text));
    return {
      ...info,
      revision,
      criteria: fresh ? actual : provisional(actual),
      evidenceRefs,
      assessed: !!reviewed.get(id, signature),
      originalVerdict,
      coverageComplete: fresh && info.coverageComplete,
    };
  }
  function save(id, signature, revision, author, sources, criteria, delivery, complete, reason) {
    requireField(nonempty(reason, 1500), 'review.reason');
    checkSources(sources);
    validateCriteria(criteria, sources);
    db.prepare(
      'INSERT INTO team_delivery_reviews (run,signature,revision,author,at,sources,criteria,delivery,source_ids,policy_version,assessment_reason,coverage_complete) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      id,
      signature,
      revision,
      author,
      now(),
      JSON.stringify(sources),
      JSON.stringify(criteria),
      delivery,
      JSON.stringify(sources.map((s) => s.id)),
      policy,
      redactReviewText(reason),
      Number(complete && criteria.length > 0),
    );
    return current(id, signature);
  }
  const nextRevision = (id) =>
    db.prepare('SELECT COALESCE(MAX(revision),0)+1 n FROM team_delivery_reviews WHERE run=?').get(id).n;
  return {
    current,
    state,
    summary,
    recordLink(id, signature, delivery, sources, criteria, complete, reason) {
      return save(id, signature, nextRevision(id), 'link', sources, criteria, delivery, complete, reason);
    },
    history(id) {
      requireField(isUuid(id), 'run identity');
      return db
        .prepare('SELECT * FROM team_delivery_reviews WHERE run=? ORDER BY revision')
        .all(id)
        .map(hydrate);
    },
    record: db.transaction((id, signature, sources, response, delivery = signature, reason) => {
      if (reviewed.get(id, signature)) throw conflict();
      checkSources(sources);
      requireField(typeof response?.complete === 'boolean', 'complete');
      requireField(Array.isArray(response.criteria), 'criteria');
      const texts = new Set();
      const criteria = response.criteria.map((c, i) => {
        requireField(exact(c, ['text', 'source', 'verdict', 'proof']) && Array.isArray(c.proof), 'criterion');
        requireField(
          nonempty(c.text, 2000) && isActualCriterion(c.text) && !texts.has(c.text),
          'criterion.text',
        );
        texts.add(c.text);
        requireField(
          sources.some((s) => s.id === c.source && s.text.includes(c.text)),
          'criterion.source',
        );
        return {
          ...c,
          id: 'criterion-' + (i + 1),
          evidenceRefs: [...new Set(c.proof.map((r) => r?.source))],
        };
      });
      validateCriteria(criteria, sources);
      const previous = hydrate(byDelivery.get(id, delivery));
      for (const corrected of previous?.criteria.filter(
        (c) => ownerCriterion(c) && isActualCriterion(c.text),
      ) ?? []) {
        const index = criteria.findIndex((c) => c.text === corrected.text);
        if (index < 0) criteria.push(corrected);
        else criteria[index] = corrected;
      }
      return save(
        id,
        signature,
        nextRevision(id),
        'reviewer',
        mergeSources(sources, previous?.sources ?? [], criteria),
        criteria,
        delivery,
        response.complete && response.criteria.length > 0,
        reason === undefined
          ? !previous
            ? 'Initial assessment'
            : previous.policyVersion !== policy
              ? 'Policy updated'
              : 'Evidence changed'
          : reason,
      );
    }).immediate,
    correct: db.transaction((id, signature, sources, body, delivery = signature) => {
      requireField(exact(body, ['revision', 'text', 'verdict', 'reason']), 'correction');
      requireField(Number.isSafeInteger(body.revision) && body.revision >= 0, 'revision');
      requireField(nonempty(body.text, 2000) && isActualCriterion(body.text), 'criterion.text');
      requireField(verdicts.includes(body.verdict), 'verdict');
      requireField(nonempty(body.reason, 1500), 'reason');
      const latest = state(id, signature, delivery, sources);
      if (body.revision !== revisionFor.get(id, delivery).n) throw conflict();
      const reason = redactReviewText(body.reason.trim());
      const text = redactReviewText(body.text.trim());
      const revision = nextRevision(id);
      const ref = 'owner:' + revision;
      const evidence = [...(latest?.sources ?? checkSources(sources)), { id: ref, text: reason }];
      const criteria = [...(latest?.criteria ?? [])];
      const i = criteria.findIndex((c) => c.text === text);
      const c = {
        id: 'owner-criterion-' + revision,
        text,
        source: i < 0 ? ref : criteria[i].source,
        verdict: body.verdict,
        proof: [{ source: ref, quote: reason }],
        evidenceRefs: [ref],
      };
      if (i < 0) criteria.push(c);
      else criteria[i] = c;
      const complete = latest
        ? latest.coverageComplete
        : text === sources.find((s) => s.id === 'request').text;
      return save(id, signature, revision, 'owner', evidence, criteria, delivery, complete, reason);
    }).immediate,
  };
}
