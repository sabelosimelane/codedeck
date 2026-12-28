import { describe, expect, it } from 'vitest';
import { relatedPiece } from '../src/admission.js';
import {
  duplicateOf, forScheduling, qualifies, settle, unitsOf, validateEvidence, validateHypothesis,
} from '../src/investigation.js';

const hypothesis = {
  cause: { key: 'stale-index', claim: 'A stale index hides a row' },
  symptoms: ['T1.missing-row'],
  prediction: 'The row is hidden with a stale index',
  probe: { file: 'test/index.test.js', name: 'reads a stale index' },
  control: { file: 'test/index.test.js', name: 'reads a fresh index' },
  falsifier: 'The row is visible with a stale index',
  stop: 'Report the controlled contrast',
  purpose: 'cause',
  paths: ['src/index.js'],
  separate: null,
};
const evidence = {
  hypothesis: 'H1', relation: 'supports', explains: ['T1.missing-row'],
  basis: { kind: 'contrast', failing: 'C1', control: 'C2' },
  observation: 'Only the stale index hid the row', paths: ['src/index.js'],
};

function withField(object, field, value) {
  const copy = structuredClone(object);
  const parts = field.split('.');
  const key = parts.pop();
  parts.reduce((current, part) => current[part], copy)[key] = value;
  return copy;
}

describe('write proposals', () => {
  const given = { covers: ['T1'], paths: ['src/index.js', 'src/cache.js'] };
  const piece = { id: 'P1', kind: 'work', status: 'open', covers: ['T2'], paths: [...given.paths].reverse() };
  const find = (candidate, sharedPaths = []) => relatedPiece({ given, pieces: [candidate], sharedPaths });

  it('attaches the same write paths in reverse order under a different unit', () => {
    expect(find(piece)).toBe(piece);
  });

  it('leaves partially overlapping work under a different unit to serialise', () => {
    expect(find({ ...piece, paths: ['src/'] })).toBeNull();
  });

  it('skips investigations and purely shared paths', () => {
    expect(find({ ...piece, covers: ['T1'], investigation: 'H1' })).toBeNull();
    expect(find(piece, given.paths)).toBeNull();
  });
});

describe('investigation rules', () => {
  describe('hypothesis input', () => {
    it.each([
      ['cause', null], ['cause.key', 'Mixed Case'], ['cause.claim', ' '],
      ['symptoms', ['T1', 'T1']], ['prediction', 'line\nbreak'],
      ['probe', null], ['probe.file', '../outside.js'], ['probe.name', ''],
      ['control', hypothesis.probe], ['control.file', 'test/'], ['control.name', null],
      ['falsifier', undefined], ['stop', 'x'.repeat(301)], ['purpose', 'final'],
      ['paths', ['*.js']], ['separate', {}], ['extra', true],
    ])('rejects invalid %s', (field, value) => {
      expect(() => validateHypothesis(withField(hypothesis, field, value))).toThrow(`hypothesis.${field}`);
    });

    it.each([['from', 'P1'], ['prerequisite', ' ']])('checks separate.%s', (key, value) => {
      const separate = { from: 'H1', prerequisite: 'A partial update', [key]: value };
      expect(() => validateHypothesis({ ...hypothesis, separate })).toThrow(`hypothesis.separate.${key}`);
    });

    it('returns a valid hypothesis and extracts distinct units in order', () => {
      const valid = { ...hypothesis, symptoms: ['T2', 'T1.missing-row', 'T1.wrong-row'] };
      expect(validateHypothesis(valid)).toBe(valid);
      expect(unitsOf(valid.symptoms)).toEqual(['T2', 'T1']);
    });
  });

  describe('evidence input', () => {
    it.each([
      ['hypothesis', 'P1'], ['relation', 'confirms'], ['explains', []],
      ['basis', null], ['basis.kind', 'guess'], ['basis.failing', 'H1'], ['basis.control', 'C1'],
      ['observation', '\t'], ['paths', ['/src/index.js']], ['extra', 0],
    ])('rejects invalid %s', (field, value) => {
      expect(() => validateEvidence(withField(evidence, field, value))).toThrow(`evidence.${field}`);
    });

    it.each([
      [{ kind: 'trace', receipt: 'E1', rulesOut: [] }, 'receipt'],
      [{ kind: 'trace', receipt: 'C1', rulesOut: ['H2', 'H2'] }, 'rulesOut'],
      [{ kind: 'assertion', receipt: 'C1' }, 'receipt'],
    ])('validates basis-specific fields in %j', (basis, field) => {
      expect(() => validateEvidence({ ...evidence, basis })).toThrow(`evidence.basis.${field}`);
    });

    it('returns valid evidence and permits inconclusive evidence without explained symptoms', () => {
      expect(validateEvidence(evidence)).toBe(evidence);
      const valid = { ...evidence, relation: 'inconclusive', explains: [], basis: { kind: 'assertion' }, paths: [] };
      expect(validateEvidence(valid)).toBe(valid);
    });
  });

  describe('duplicates and scheduling', () => {
    const existing = { ...hypothesis, id: 'H1' };
    const different = {
      ...hypothesis, cause: { key: 'partial-write', claim: 'A partial write omitted the row' },
      probe: { ...hypothesis.probe, name: 'reads a partial write' },
    };

    it.each([
      { ...different, cause: { ...different.cause, key: hypothesis.cause.key } },
      { ...different, probe: hypothesis.probe },
      { ...different, cause: { ...different.cause, claim: '  A STALE index, hides a row! ' } },
    ])('joins a renamed operation using cause, probe or equivalent claim %#', given => {
      expect(duplicateOf({ given, live: [existing] })).toBe('H1');
    });

    it('keeps distinct hypotheses on the same symptom and file separate', () => {
      expect(duplicateOf({ given: different, live: [existing] })).toBeNull();
      expect(duplicateOf({ given: { ...hypothesis, symptoms: ['T2'] }, live: [existing] })).toBeNull();
    });

    it('permits a distinct prerequisite once', () => {
      const given = { ...hypothesis, separate: { from: 'H1', prerequisite: 'During remapping' } };
      expect(duplicateOf({ given, live: [existing] })).toBeNull();
      const alreadySeated = { ...given, id: 'H2', separate: { from: 'H1', prerequisite: ' DURING remapping! ' } };
      expect(duplicateOf({ given, live: [existing, alreadySeated] })).toBe('H2');
    });

    it('removes read-only paths and coverage from scheduling without mutating the pieces', () => {
      const write = Object.freeze({ paths: ['src/index.js'], covers: ['T1'], investigation: null });
      const read = Object.freeze({ ...write, investigation: 'H1' });
      expect(forScheduling(Object.freeze([write, read]))).toEqual([write, { ...read, paths: [], covers: [] }]);
      expect(read.paths).toEqual(['src/index.js']);
      expect(read.covers).toEqual(['T1']);
    });
  });

  describe('qualifying evidence', () => {
    const current = { ...hypothesis, id: 'H1' };
    const probe = { ...hypothesis.probe, id: 'C1', result: 'fail', stable: true, material: 'tree', purpose: 'focused' };
    const control = { ...hypothesis.control, id: 'C2', result: 'pass', stable: true, material: 'tree', purpose: 'focused' };
    const qualify = (given = evidence, rows = [probe, control], live = [current]) => qualifies({
      evidence: given, hypothesis: current, receipts: new Map(rows.map(row => [row.id, row])), live,
    });
    const refuted = { ...evidence, relation: 'contradicts', explains: [] };

    it('accepts a stable failing probe and passing matched control', () => {
      expect(qualify()).toEqual({ ok: true, reason: 'contrast' });
    });

    it.each([
      ['missing_receipt', [probe]],
      ['unstable', [probe, { ...control, stable: false }]],
      ['wrong_case', [probe, { ...control, name: probe.name }]],
      ['wrong_case', [{ ...probe, file: 'test/other.js' }, control]],
      ['wrong_result', [{ ...probe, result: 'pass' }, control]],
      ['different_inputs', [probe, { ...control, material: 'changed-tree' }]],
    ])('rejects contrast proof with %s', (reason, rows) => {
      expect(qualify(evidence, rows)).toEqual({ ok: false, reason });
    });

    it('accepts the opposite contrast and rejects an unchanged contrast offered as contradiction', () => {
      expect(qualify(refuted, [{ ...probe, result: 'pass' }, control])).toEqual({ ok: true, reason: 'contrast' });
      expect(qualify(refuted, [probe, { ...control, result: 'fail' }])).toEqual({ ok: true, reason: 'contrast' });
      expect(qualify(refuted)).toEqual({ ok: false, reason: 'wrong_result' });
    });

    it.each(['correlation', 'assertion'])('does not settle a cause by %s', kind => {
      expect(qualify({ ...evidence, basis: { kind } })).toEqual({ ok: false, reason: 'unproven' });
    });

    it('checks evidence refers to the given hypothesis and only explains its symptoms', () => {
      expect(() => qualify({ ...evidence, hypothesis: 'H2' })).toThrow('evidence.hypothesis');
      expect(() => qualify({ ...evidence, explains: ['T2'] })).toThrow('evidence.explains');
    });

    it('requires a passing trace to rule out every live competing cause for the explained symptom', () => {
      const live = [
        current, { ...current, id: 'H2' }, { ...current, id: 'H3' },
        { ...current, id: 'H4', purpose: 'control' }, { ...current, id: 'H5', symptoms: ['T2'] },
      ];
      const trace = { ...evidence, basis: { kind: 'trace', receipt: 'C2', rulesOut: ['H2'] } };
      expect(qualify(trace, [control], live)).toEqual({ ok: false, reason: 'competing' });
      expect(qualify({ ...trace, basis: { ...trace.basis, rulesOut: ['H2', 'H3'] } }, [control], live))
        .toEqual({ ok: true, reason: 'trace' });
    });
  });

  describe('settling hypotheses', () => {
    const open = { id: 'H2', state: 'open', symptoms: ['T1.missing-row'], purpose: 'cause', explains: [] };
    const confirmed = { ...open, id: 'H1', state: 'confirmed', explains: open.symptoms };
    const hypotheses = [
      confirmed, open, { ...open, id: 'H3', symptoms: [...open.symptoms, 'T2'] },
      { ...open, id: 'H4', purpose: 'control' }, { ...open, id: 'H5', state: 'refuted', symptoms: ['T3'] },
    ];

    it('keeps necessary controls and partially explained causes live', () => {
      expect(settle({ hypotheses, contradicted: [] })).toEqual({
        resolved: ['T1.missing-row'], redundant: ['H2'], unexplained: ['T2'],
      });
    });

    it('withdraws the resolution when confirmed evidence is contradicted', () => {
      expect(settle({ hypotheses, contradicted: ['H1'] })).toEqual({
        resolved: [], redundant: [], unexplained: ['T1.missing-row', 'T2'],
      });
    });
  });
});
