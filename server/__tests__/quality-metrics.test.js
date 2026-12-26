import { expect, it } from 'vitest';
import { qualityMetrics } from '../pipelines/quality-metrics.js';

// Completed CodeDeck regression. Only the anonymised board topology, owner slots,
// measured durations and affected counts are retained. No run IDs, files or prompts.
// [board + piece, member, internal reports, verifier reports]
const originals = [
  ['B56', 3, 1, 0],
  ['B48', 2, 0, 0],
  ['B49', 5, 0, 0],
  ['B50', 6, 0, 0],
  ['B51', 1, 0, 0],
  ['B52', 4, 0, 0],
  ['B53', 3, 0, 0],
  ['B54', 4, 0, 0],
  ['B55', 2, 1, 0],
  ['B41', 2, 0, 1],
  ['B42', 4, 0, 0],
  ['B43', 3, 0, 1],
  ['B44', 5, 0, 1],
  ['B45', 6, 0, 0],
  ['B46', 1, 0, 0],
  ['B29', 2, 0, 0],
  ['B30', 6, 0, 0],
  ['B31', 1, 0, 0],
  ['B32', 2, 0, 0],
  ['B33', 3, 1, 0],
  ['B34', 4, 0, 0],
  ['B35', 5, 0, 1],
  ['B36', 4, 0, 2],
  ['B37', 1, 0, 0],
  ['B38', 3, 0, 0],
  ['B20', 2, 0, 0],
  ['B21', 3, 0, 0],
  ['B22', 4, 1, 0],
  ['B23', 5, 0, 0],
  ['B24', 6, 0, 0],
  ['B25', 1, 0, 0],
  ['B26', 2, 0, 0],
  ['B27', 3, 0, 0],
  ['B12', 2, 1, 0],
  ['B13', 4, 0, 0],
  ['B14', 5, 0, 0],
  ['B15', 6, 0, 0],
  ['B16', 3, 0, 0],
  ['B17', 1, 1, 0],
  ['B18', 3, 1, 0],
  ['B1', 2, 1, 0],
  ['B2', 1, 0, 0],
  ['B3', 4, 0, 0],
  ['B4', 5, 0, 0],
  ['B5', 6, 1, 2],
  ['B6', 3, 0, 0],
  ['B7', 1, 0, 0],
  ['A1', 2, 0, 0],
  ['A2', 1, 0, 0],
  ['A3', 1, 0, 0],
  ['A5', 2, 1, 0],
];

// [board + piece, member, milliseconds, activity, reporting channels, source pieces]
const fixes = [
  ['B8', 1, 102365, 'internal only', 'I', ['B5']],
  ['B9', 1, 374050, 'internal only', 'I', ['B1']],
  ['B10', 2, 166069, 'internal only', 'I', ['A5']],
  ['B39', 1, 140048, 'internal only', 'I', ['B12', 'B17', 'B18', 'B22', 'B33']],
  ['B58', 2, 185709, 'implementation', 'V', ['B5']],
  ['B59', 3, 81773, 'implementation', 'V', ['B35']],
  ['B60', 4, 242951, 'implementation', 'V', ['B36', 'B41']],
  ['B61', 5, 174997, 'implementation', 'V', ['B43', 'B44']],
  ['B62', 6, 299253, 'test', 'V', ['B43', 'B44']],
  ['B63', 1, 735020, 'test', 'V', ['B35', 'B36', 'B41', 'B5']],
  ['B64', 1, 105353, 'internal only', 'I', ['B55', 'B56']],
  ['B65', 2, 51904, 'implementation', 'V', ['B5']],
  ['B67', 2, 166024, 'implementation', 'V', ['B60']],
  ['B68', 3, 125604, 'implementation', 'V', ['B58']],
  ['B69', 4, 407456, 'test', 'V', ['B60']],
  ['B70', 1, 126310, 'test', 'V', ['B58']],
  ['B71', 1, 136050, 'documentation', 'V', ['B58', 'B60']],
  ['C1', 2, 177828, 'implementation', 'V', ['B68']],
  ['C2', 1, 177700, 'implementation', 'V', ['B67']],
  ['C3', 3, 100543, 'test', 'V', ['B67']],
  ['C4', 4, 138829, 'test', 'V', ['B68']],
  ['C5', 1, 54186, 'documentation', 'IV', ['C0', 'B67', 'B68']],
  ['C6', 1, 67827, 'implementation', 'V', ['B68']],
  ['C8', 2, 380960, 'implementation', 'V', ['C2']],
  ['C9', 4, 237065, 'test', 'V', ['C2']],
  ['C10', 3, 97081, 'implementation', 'V', ['C6']],
  ['C11', 1, 96806, 'test', 'V', ['C6']],
  ['C12', 1, 45105, 'documentation', 'IV', ['C2', 'C6', 'C7']],
  ['C14', 2, 148421, 'implementation', 'V', ['C2', 'C8']],
  ['C15', 4, 226995, 'implementation', 'V', ['C2', 'C8']],
  ['C16', 1, 220164, 'test', 'V', ['C2', 'C8']],
  ['C17', 3, 106101, 'implementation', 'V', ['C10']],
  ['C18', 5, 130605, 'test', 'V', ['C10']],
  ['C19', 1, 343248, 'documentation', 'V', ['C10', 'C2', 'C8']],
  ['C20', 1, 44289, 'implementation', 'IV', ['C14', 'C2', 'C8']],
  ['C22', 2, 263067, 'implementation', 'V', ['B36']],
  ['C23', 1, 188971, 'test', 'V', ['B36']],
  ['C24', 1, 371756, 'documentation', 'V', ['B36']],
];

const owner = ([crewRunId, ...digits], n) => ({
  crewRunId, pieceId: 'P' + digits.join(''), memberId: 'm' + n, provider: 'test', model: 'model' + (n % 2),
  agentId: 'builder', agentRevision: 1, agentName: 'Builder', assignmentSource: 'override',
  teamId: null, teamRevision: null, originTeamName: 'Template team',
});
function replay() {
  const work = originals.map(([id, n, internal, verifier]) => ({ original: owner(id, n), internal, verifier }));
  const people = new Map([...originals, ...fixes, ['C0', 1], ['C7', 1]].map(([id, n]) => [id, owner(id, n)]));
  const pieces = fixes.map(([id, , , , channels]) => ({
    ...people.get(id), internal: channels.includes('I'), followUp: channels.includes('V'),
  }));
  const rows = fixes.flatMap(([id, , effortMs, activity, channels, refs]) =>
    [...channels].map(channel => ({
      original: people.get(refs[0]), additionalOriginals: refs.slice(1).map(ref => people.get(ref)),
      repair: people.get(id), effortMs, confidence: 'confirmed',
      followUps: channel === 'I' ? [] : [{ piece: people.get(id), activity, effortMs }],
    })),
  );
  // Turn totals include planning, reporting and shared turns. Board A is inherited.
  const timing = [
    ['B', [3000783, 5751483, 3000272, 2887395, 3003909, 2471035, 2297029]],
    ['C', [1700911, 1928650, 970276, 303725, 638914, 130605]],
  ].flatMap(([board, totals]) => totals.map((effortMs, i) => ({
    ...owner(board, i || 1), memberId: i ? 'm' + i : 'reporter', effortMs,
  })));
  const records = [{ source: { timing, pieces } }];
  return { records, work, rows, describeTiming: t => t };
}

it('reconciles the completed CodeDeck run across all five dimensions without double charging repairs', () => {
  for (const dimension of ['crew', 'team', 'agent', 'member', 'model']) {
    const { metrics, groups, prevention } = qualityMetrics({ ...replay(), dimension });
    expect(prevention).toMatchObject({ firstRepairs: 0, reopened: 0, repeatMs: 1718830, executions: 0 });
    expect(groups.reduce((sum, r) => sum + r.prevention.repeatMs, 0)).toBe(1718830);
    expect(metrics).toEqual({ repairMs: 7238483, linkedRepairMs: 7238483, crewMs: 28084987,
      implementationMs: 2719231, repeatMs: 1718830, linkedRepeatMs: 1718830 });
    for (const field of Object.keys(metrics))
      expect(groups.reduce((sum, r) => sum + r.metrics[field], 0)).toBe(metrics[field]);
    expect(groups.reduce((sum, r) => sum + r.originals, 0)).toBe(51);
    expect(groups.reduce((sum, r) => sum + r.firstPass, 0)).toBe(36);
    if (dimension === 'team') expect(groups.map(g => g.label)).toEqual(['Individual override']);
    if (dimension === 'member') {
      expect(groups.find(g => g.label.startsWith('C/m2 '))).toMatchObject({
        originals: 0, metrics: { crewMs: 970276, repairMs: 970276, repeatMs: 707209 },
      });
      expect(groups.find(g => g.label.startsWith('B/m2 '))).toMatchObject({
        firstPass: 5, originals: 9, metrics: { crewMs: 3000272, repairMs: 569706, linkedRepairMs: 904207 },
      });
    }
    if (dimension === 'crew') {
      expect(groups.find(g => g.originals === 4)).toMatchObject({
        firstPass: 3, metrics: { linkedRepairMs: 166069, repairMs: 0 },
      });
      expect(groups.find(g => g.originals === 47)).toMatchObject({
        firstPass: 33, metrics: { crewMs: 22411906, repeatMs: 291628 },
      });
      expect(groups.find(g => g.label === 'Shared').metrics.linkedRepairMs).toBe(54186);
    }
  }
});

it('requires all origins and all reports to support a repeat, even across boards', () => {
  const input = replay();
  const row = input.rows.find(r => r.effortMs === 166024);
  const check = () => qualityMetrics({ ...input, dimension: 'team' }).metrics.repeatMs;
  row.additionalOriginals.push(input.work[0].original);
  expect(check()).toBe(1718830 - 166024);
  row.additionalOriginals = [];
  row.attribution = { coverage: 'partial' };
  expect(check()).toBe(1718830 - 166024);
  delete row.attribution;
  input.rows.push({ ...row, confidence: 'unresolved', original: null });
  expect(check()).toBe(1718830 - 166024);
});

it('isolates pinned team revisions, leaves missing timing unavailable and excludes cross-board evidence from execution', () => {
  const input = replay();
  input.work = [1, 2].map(teamRevision => ({
    original: { ...owner('B1', 1), assignmentSource: 'team', teamId: 'one', teamName: 'One', teamRevision },
    internal: 0, verifier: 0,
  }));
  input.records.unshift({ source: { timing: [], pieces: [] }, board: 'B' });
  const source = input.records[1].source;
  source.timing = source.timing.filter(t => t.crewRunId === 'B');
  const { groups, metrics } = qualityMetrics({ ...input, dimension: 'team' });
  expect(groups.filter(g => g.originals)).toHaveLength(2);
  expect(metrics).toMatchObject({ crewMs: 22411906, repeatMs: 291628 });
  input.records.push({ source: { pieces: [] } });
  expect(qualityMetrics({ ...input, dimension: 'team' }).metrics.crewMs).toBeNull();
});

it('keeps the known P39 source assignments together without claiming complete finding coverage', () => {
  const input = replay();
  const row = input.rows.find(r => r.effortMs === 140048);
  row.attribution = { coverage: 'partial' };
  const { groups } = qualityMetrics({ ...input, dimension: 'crew' });
  expect(groups.find(g => g.originals === 47).metrics.linkedRepairMs).toBe(4941388);
  expect(groups.some(g => g.label === 'Unattributed')).toBe(false);
});
