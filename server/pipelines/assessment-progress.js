// A reviewer reservation buys one chunk. A prior revision cannot complete a newer assessment.
export function createAssessmentProgress(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS team_assessment_progress (
    run TEXT NOT NULL, signature TEXT NOT NULL, revision INTEGER NOT NULL, manifest TEXT NOT NULL,
    total INTEGER NOT NULL, completed INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL,
    PRIMARY KEY(run,signature,revision));
    CREATE TABLE IF NOT EXISTS team_assessment_chunks (
    run TEXT NOT NULL, signature TEXT NOT NULL, revision INTEGER NOT NULL, ordinal INTEGER NOT NULL,
    chunk_id TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY(run,signature,revision,ordinal));`);
  // Existing checkpoints predate configurable delivery rubrics and used the built-in policy.
  if (!db.pragma('table_info(team_assessment_progress)').some((c) => c.name === 'rubric_revision'))
    db.exec('ALTER TABLE team_assessment_progress ADD COLUMN rubric_revision INTEGER NOT NULL DEFAULT 1');
  const read = db.prepare(
    'SELECT rubric_revision,revision,manifest,total,completed,status,reason FROM team_assessment_progress WHERE run=? AND signature=? ORDER BY revision DESC LIMIT 1',
  );
  const write = db.prepare('INSERT OR REPLACE INTO team_assessment_progress VALUES(?,?,?,?,?,?,?,?,?)');
  const results = db.prepare(
    'SELECT ordinal,chunk_id,response FROM team_assessment_chunks WHERE run=? AND signature=? AND revision=? ORDER BY ordinal',
  );
  const insert = db.prepare('INSERT INTO team_assessment_chunks VALUES(?,?,?,?,?,?)');
  const args = (row) => [row.id, row.signature, row.revision];
  const hash = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
  return {
    summary(id, signature, assessment) {
      const record = read.get(id, signature);
      if (
        record &&
        (!Number.isSafeInteger(record.rubric_revision) ||
          record.rubric_revision < 1 ||
          !Number.isSafeInteger(record.revision) ||
          record.revision < 0 ||
          !hash(record.manifest) ||
          !Number.isSafeInteger(record.total) ||
          record.total < 1 ||
          !Number.isSafeInteger(record.completed) ||
          record.completed < 0 ||
          record.completed > record.total ||
          !['incomplete', 'failed', 'deferred', 'assessed'].includes(record.status) ||
          typeof record.reason !== 'string' ||
          !record.reason.trim())
      )
        throw new Error('Invalid team assessment progress for ' + id);
      const { coverageComplete, originalVerdict, policyVersion, assessmentReason, assessed } = assessment;
      const status = assessed ? 'assessed' : (record?.status ?? 'pending');
      return {
        coverageComplete,
        originalVerdict,
        policyVersion,
        assessmentReason: assessed
          ? assessmentReason
          : (record?.reason ??
            (assessment.revision ? 'Evidence or policy changed. Awaiting reassessment.' : assessmentReason)),
        status,
        chunksComplete: record?.completed ?? 0,
        chunksTotal: record?.total ?? 0,
      };
    },
    restore(row, bundle, validate) {
      const saved = read.get(row.id, row.signature);
      if (saved?.revision === row.revision && saved.completed > 0) row.rubricRevision = saved.rubric_revision;
      if (!Number.isSafeInteger(row.rubricRevision) || row.rubricRevision < 1)
        throw new Error('Invalid assessment progress rubric');
      const chunks = results.all(...args(row));
      if (
        saved?.revision === row.revision &&
        (saved.manifest !== bundle.manifest ||
          saved.total !== bundle.chunks.length ||
          saved.completed !== chunks.length ||
          saved.completed === saved.total)
      )
        throw new Error('Invalid team assessment manifest for ' + row.id);
      return chunks.map(({ ordinal, chunk_id, response }, i) => {
        if (
          ordinal !== i ||
          !hash(chunk_id) ||
          chunk_id !== bundle.chunks[i]?.id ||
          typeof response !== 'string'
        )
          throw new Error('Invalid team assessment chunk for ' + row.id);
        return validate(bundle, i, JSON.parse(response));
      });
    },
    append(row, index, id, response) {
      insert.run(...args(row), index, id, JSON.stringify(response));
    },
    update(row, bundle, completed, status, reason) {
      write.run(
        ...args(row),
        bundle.manifest,
        bundle.chunks.length,
        completed,
        status,
        reason,
        row.rubricRevision,
      );
    },
  };
}
