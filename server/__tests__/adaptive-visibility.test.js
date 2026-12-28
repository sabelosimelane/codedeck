import { describe, expect, it } from 'vitest';
import {
  RECORD_KINDS,
  RECORD_STATES,
  filterAndPageRecords,
  projectReuseRecords,
  projectStaffingRecords,
  summarizeStopLag,
  validateRecordIdentity,
} from '../pipelines/adaptive-visibility.js';

const at = (seconds) => `2030-01-01T10:00:${String(seconds).padStart(2, '0')}.000Z`;

describe('adaptive-visibility pure helpers', () => {
  describe('validateRecordIdentity', () => {
    it('accepts a valid record with positive seq, non-blank id, known kind and ISO timestamp', () => {
      const record = { id: 'e1', seq: 1, kind: 'decision', createdAt: at(0) };
      expect(validateRecordIdentity(record)).toEqual({ ok: true });
    });

    it('rejects missing or invalid identity fields', () => {
      expect(validateRecordIdentity(null)).toEqual({ ok: false, field: 'record', message: 'Record must be an object' });
      expect(validateRecordIdentity({ id: '', seq: 1, kind: 'decision', createdAt: at(0) })).toMatchObject({ ok: false, field: 'id' });
      expect(validateRecordIdentity({ id: 'e1', seq: 0, kind: 'decision', createdAt: at(0) })).toMatchObject({ ok: false, field: 'seq' });
      expect(validateRecordIdentity({ id: 'e1', seq: 1.5, kind: 'decision', createdAt: at(0) })).toMatchObject({ ok: false, field: 'seq' });
      expect(validateRecordIdentity({ id: 'e1', seq: 1, kind: 'unknown', createdAt: at(0) })).toMatchObject({ ok: false, field: 'kind' });
      expect(validateRecordIdentity({ id: 'e1', seq: 1, kind: 'decision', createdAt: 'not-a-date' })).toMatchObject({ ok: false, field: 'createdAt' });
    });
  });

  describe('filterAndPageRecords', () => {
    const sample = [
      { id: 'b', seq: 2, kind: 'decision', state: 'recruit', criterionId: 'R1', memberId: 'm2', round: 1, createdAt: at(2) },
      { id: 'a', seq: 2, kind: 'decision', state: 'wake', criterionId: 'R1', memberId: 'm1', round: 1, createdAt: at(2) },
      { id: 'c', seq: 1, kind: 'hold', state: 'blocked', criterionId: 'R2', round: 1, createdAt: at(1) },
      { id: 'd', seq: 3, kind: 'measurement', phase: 'closed', memberId: 'm1', round: 2, createdAt: at(3) },
      { id: 'e', seq: 4, kind: 'progress', criterionId: 'R1', round: 2, createdAt: at(4) },
    ];

    it('orders deterministically by seq ascending with id tiebreaker and pins throughSeq', () => {
      const page = filterAndPageRecords(sample, { page: 0, size: 2, direction: 'asc', throughSeq: 3 });
      expect(page.throughSeq).toBe(3);
      expect(page.data.map(r => r.id)).toEqual(['c', 'a']);
      expect(page.page).toEqual({
        currentPage: 0,
        size: 2,
        totalElements: 4,
        totalPages: 2,
        hasNextPage: true,
      });

      const page2 = filterAndPageRecords(sample, { page: 1, size: 2, direction: 'asc', throughSeq: 3 });
      expect(page2.data.map(r => r.id)).toEqual(['b', 'd']);
      expect(page2.page.hasNextPage).toBe(false);
    });

    it('orders deterministically by seq descending with id ascending tiebreaker', () => {
      const page = filterAndPageRecords(sample, { page: 0, size: 5, direction: 'desc' });
      expect(page.throughSeq).toBe(4);
      expect(page.data.map(r => r.id)).toEqual(['e', 'd', 'a', 'b', 'c']);
    });

    it('filters by kind, state, criterionId, memberId and round', () => {
      expect(filterAndPageRecords(sample, { kind: 'decision', state: 'recruit' }).data.map(r => r.id)).toEqual(['b']);
      expect(filterAndPageRecords(sample, { criterionId: 'R2' }).data.map(r => r.id)).toEqual(['c']);
      expect(filterAndPageRecords(sample, { memberId: 'm1', round: 2 }).data.map(r => r.id)).toEqual(['d']);
    });

    it('excludes records above throughSeq even when new records arrive during paging', () => {
      const later = [...sample, { id: 'f', seq: 9, kind: 'hold', state: 'blocked', criterionId: 'R1', round: 3, createdAt: at(9) }];
      const page = filterAndPageRecords(later, { kind: 'hold', throughSeq: 4 });
      expect(page.data.map(r => r.id)).toEqual(['c']);
      expect(page.page.totalElements).toBe(1);
    });
  });

  describe('projectStaffingRecords', () => {
    it('projects decided and observed staffing rows with benefit estimates and codes', () => {
      const rows = [
        {
          seq: 10, at: at(10), phase: 'decided', boardId: 'board-1', round: 1, decisionId: 'dec-1',
          requester: 'm1', action: 'recruit', code: 'positive_gain', pieceId: 'p2', memberId: 'm2',
          withoutMs: 600000, withMs: 420000, gainMs: 180000, addedAgentMs: 60000,
          estimate: { basis: 'independent_paths', stopCondition: 'tests pass' },
          result: null, elapsedMs: null,
        },
        {
          seq: 14, at: at(14), phase: 'observed', boardId: 'board-1', round: 1, decisionId: 'dec-1',
          requester: 'm1', action: 'recruit', code: 'positive_gain', pieceId: 'p2', memberId: 'm2',
          withoutMs: 600000, withMs: 420000, gainMs: 180000, addedAgentMs: 60000,
          estimate: { basis: 'independent_paths', stopCondition: 'tests pass' },
          result: 'merged', elapsedMs: 120000,
        },
      ];
      const projected = projectStaffingRecords(rows);
      expect(projected).toHaveLength(2);
      expect(projected[0]).toMatchObject({
        id: 'staffing:board-1:10',
        seq: 10,
        kind: 'decision',
        state: 'recruit',
        action: 'recruit',
        code: 'positive_gain',
        memberId: 'm2',
        pieceId: 'p2',
        round: 1,
        withoutMs: 600000,
        withMs: 420000,
        gainMs: 180000,
        addedAgentMs: 60000,
        result: null,
      });
      expect(projected[1]).toMatchObject({
        id: 'staffing:board-1:14',
        seq: 14,
        kind: 'decision',
        state: 'merged',
        result: 'merged',
        elapsedMs: 120000,
      });
    });

    it('returns an empty array for empty or missing input', () => {
      expect(projectStaffingRecords()).toEqual([]);
      expect(projectStaffingRecords([])).toEqual([]);
    });
  });

  describe('projectReuseRecords and summarizeStopLag', () => {
    const reuseRows = [
      {
        seq: 20, at: '2030-01-01T10:00:20.000Z', kind: 'hypothesis', subject: 'h1', actor: 'm1', boardId: 'board-1', round: 1,
        body: { hypothesis: { symptoms: ['blank preview'], predictedCause: 'null ref' } },
      },
      {
        seq: 21, at: '2030-01-01T10:00:21.000Z', kind: 'hypothesis_state', subject: 'h1', actor: 'board', boardId: 'board-1', round: 1,
        body: { state: 'confirmed' },
      },
      {
        seq: 22, at: '2030-01-01T10:00:22.000Z', kind: 'stop_requested', subject: 'stop-1', actor: 'board', boardId: 'board-1', round: 1,
        body: { memberId: 'm2', reason: 'redundant_hypothesis' },
      },
      {
        seq: 25, at: '2030-01-01T10:00:25.000Z', kind: 'stop_confirmed', subject: 'stop-1', actor: 'board', boardId: 'board-1', round: 1,
        body: { memberId: 'm2' },
      },
      {
        seq: 26, at: '2030-01-01T10:00:26.000Z', kind: 'check_result', subject: 'chk-1', actor: 'board', boardId: 'board-1', round: 1,
        body: { status: 'pass', reused: true },
      },
      {
        seq: 27, at: '2030-01-01T10:00:27.000Z', kind: 'stop_requested', subject: 'stop-2', actor: 'board', boardId: 'board-1', round: 1,
        body: { memberId: 'm3', reason: 'redundant_hypothesis' },
      },
    ];

    it('projects hypotheses, stop lag, and check reuse outcomes', () => {
      const records = projectReuseRecords(reuseRows);
      expect(records.find(r => r.id === 'reuse:board-1:20')).toMatchObject({ kind: 'hypothesis', state: 'open', memberId: 'm1' });
      expect(records.find(r => r.id === 'reuse:board-1:21')).toMatchObject({ kind: 'hypothesis', state: 'confirmed' });
      expect(records.find(r => r.id === 'reuse:board-1:25')).toMatchObject({
        kind: 'decision', state: 'stop_confirmed', memberId: 'm2', stopLagMs: 3000,
      });
      expect(records.find(r => r.id === 'reuse:board-1:26')).toMatchObject({ kind: 'proof', state: 'verified' });
    });

    it('computes stop lag summary distinguishing confirmed vs pending stops', () => {
      expect(summarizeStopLag(reuseRows)).toEqual({
        requested: 2,
        confirmed: 1,
        unconfirmed: 1,
        maxLagMs: 3000,
        totalLagMs: 3000,
      });
    });

    it('exports record kinds and states covering all seven spec kinds', () => {
      expect(RECORD_KINDS).toEqual(['decision', 'work', 'hold', 'hypothesis', 'measurement', 'proof', 'progress']);
      for (const kind of ['decision', 'hold', 'hypothesis', 'measurement', 'proof']) {
        expect(RECORD_STATES[kind].length).toBeGreaterThan(0);
      }
    });
  });
});
