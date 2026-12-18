import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';

const runId = 'a2d0b1c2-3456-4789-8abc-def012345678';
const record = { runId, stepIndex: 1, phaseNumber: 2, phaseTitle: 'Phase 2', rounds: 3 };

describe('phase round store', () => {
  it('appends completed phase records and lists in insertion order', () => {
    const db = new Database(':memory:');
    try {
      const store = createPhaseRoundStore(db, { now: () => '2026-12-18T10:00:00.000Z' });
      expect(store.append(record)).toMatchObject({ ...record, createdAt: '2026-12-18T10:00:00.000Z' });
      store.append({ ...record, phaseNumber: 3, phaseTitle: 'Phase 3', rounds: 1 });
      expect(store.listByRun(runId).map(item => item.phaseNumber)).toEqual([2, 3]);
    } finally { db.close(); }
  });

  it.each([
    ['runId', 'bad'], ['stepIndex', -1], ['phaseNumber', -1], ['phaseTitle', 'Store\nShow'], ['phaseTitle', 'x'.repeat(121)], ['rounds', 0],
  ])('rejects invalid %s on append and hydration', (field, value) => {
    const db = new Database(':memory:');
    try {
      const store = createPhaseRoundStore(db);
      expect(() => store.append({ ...record, [field]: value })).toThrow(field);
      store.append(record);
      if (field === 'runId') {
        expect(() => store.listByRun(value)).toThrow('runId');
        return;
      }
      const columns = { runId: 'run_id', stepIndex: 'step_index', phaseNumber: 'phase_number', phaseTitle: 'phase_title', rounds: 'rounds' };
      db.prepare(`UPDATE pipeline_run_phase_rounds SET ${columns[field]} = ?`).run(value);
      expect(() => store.listByRun(runId)).toThrow(field === 'runId' ? 'run_id' : columns[field]);
    } finally { db.close(); }
  });

  it('keeps a phase numbered 0 and a phase without a title: a plan may have both', () => {
    const db = new Database(':memory:');
    try {
      const store = createPhaseRoundStore(db);
      store.append({ ...record, phaseNumber: 0, phaseTitle: '' });
      expect(store.listByRun(runId)).toMatchObject([{ phaseNumber: 0, phaseTitle: '', rounds: 3 }]);
    } finally { db.close(); }
  });

  it('rejects invalid createdAt on append and hydration', () => {
    const db = new Database(':memory:');
    try {
      const store = createPhaseRoundStore(db, { now: () => 'invalid' });
      expect(() => store.append(record)).toThrow('createdAt');
      const valid = createPhaseRoundStore(db);
      valid.append(record);
      db.prepare('UPDATE pipeline_run_phase_rounds SET created_at = ?').run('invalid');
      expect(() => valid.listByRun(runId)).toThrow('created_at');
    } finally { db.close(); }
  });
});
