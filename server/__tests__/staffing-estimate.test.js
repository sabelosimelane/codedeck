import { describe, expect, it } from 'vitest';
import { checkedEstimate } from '../../shared/staffing-estimate.mjs';

const estimate = () => ({
  basis: { kind: 'comparable', evidence: 'two earlier rounds of this size' },
  work: [{ piece: 'P1', ms: 60_000 }, { piece: 'P2', ms: 90_000 }],
  startupMs: 1000, briefingMs: 2000, integrationMs: 3000, verificationMs: 4000,
  exclusive: [{ resource: 'browser', pieces: ['P1', 'P2'] }],
  output: 'two merged pieces', stop: 'both pieces pass',
});
const requireField = (condition, name) => { if (!condition) throw new Error('refused ' + name); };
const check = value => checkedEstimate(value, requireField);

describe('checkedEstimate', () => {
  it('accepts a complete estimate and returns only the fields it checked', () => {
    expect(check({ ...estimate(), note: 'not part of it' })).toEqual(estimate());
  });

  it('accepts an unknown basis only without evidence', () => {
    expect(check({ ...estimate(), basis: { kind: 'unknown', evidence: null } }).basis)
      .toEqual({ kind: 'unknown', evidence: null });
    expect(() => check({ ...estimate(), basis: { kind: 'unknown', evidence: 'a guess' } }))
      .toThrow('refused estimate.basis.evidence');
  });

  it.each([
    ['basis', null], ['basis.kind', { kind: 'hope', evidence: 'x' }], ['basis.evidence', { kind: 'judgement', evidence: ' ' }],
  ])('refuses a wrong %s', (field, basis) => {
    expect(() => check({ ...estimate(), basis })).toThrow('refused estimate.' + field);
  });

  it.each([
    ['work', []], ['work[0]', [null]], ['work[0].piece', [{ piece: 'x', ms: 1 }]], ['work[0].ms', [{ piece: 'P1', ms: 0 }]],
    ['work', [{ piece: 'P1', ms: 1 }, { piece: 'P1', ms: 2 }]],
  ])('refuses work that fails at %s', (field, work) => {
    expect(() => check({ ...estimate(), work })).toThrow('refused estimate.' + field);
  });

  it.each(['startupMs', 'briefingMs', 'integrationMs', 'verificationMs'])('refuses a missing or negative %s', field => {
    for (const value of [undefined, -1, 86_400_001]) {
      expect(() => check({ ...estimate(), [field]: value })).toThrow('refused estimate.' + field);
    }
  });

  it.each([
    ['exclusive', null], ['exclusive[0]', [null]], ['exclusive[0].resource', [{ resource: '', pieces: ['P1', 'P2'] }]],
    ['exclusive[0].pieces', [{ resource: 'browser', pieces: ['P1'] }]],
  ])('refuses an exclusive resource that fails at %s', (field, exclusive) => {
    expect(() => check({ ...estimate(), exclusive })).toThrow('refused estimate.' + field);
  });

  it.each(['output', 'stop'])('refuses a blank or multiline %s', field => {
    for (const value of ['', 'two\nlines', 'x'.repeat(201)]) {
      expect(() => check({ ...estimate(), [field]: value })).toThrow('refused estimate.' + field);
    }
  });

  it('refuses a value that is not an object', () => {
    for (const value of [null, [], 'estimate']) expect(() => check(value)).toThrow('refused estimate');
  });
});
