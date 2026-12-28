import { describe, expect, it } from 'vitest';
import { adaptiveReadiness, REQUIRED_ADAPTIVE_SAFEGUARDS } from '../pipelines/adaptive-readiness.js';

const wired = () => Object.fromEntries(REQUIRED_ADAPTIVE_SAFEGUARDS.map(name => [name, true]));

describe('adaptive release readiness', () => {
  it('refuses publication when the independent trial developer is missing', () => {
    const safeguards = wired();
    delete safeguards.independentTrialDeveloper;
    expect(adaptiveReadiness(safeguards)).toEqual({ ready: false, missing: ['independentTrialDeveloper'] });
  });

  it('requires the named product gaps and reports them together', () => {
    const gaps = ['creditedProgress', 'isolatedFirstAssessment', 'testOnlyVerification',
      'failureClassificationAndRiskRetention', 'verifiedClosure', 'staffingAndReuseVisibility', 'independentTrialDeveloper'];
    const safeguards = wired();
    for (const gap of gaps) safeguards[gap] = 'unknown';
    expect(adaptiveReadiness(safeguards)).toEqual({ ready: false, missing: gaps });
  });

  it('requires each named capability to be explicitly true', () => {
    expect(REQUIRED_ADAPTIVE_SAFEGUARDS.length).toBeGreaterThan(0);
    for (const capability of REQUIRED_ADAPTIVE_SAFEGUARDS) {
      for (const value of [false, null, undefined, 1, 'true']) {
        expect(adaptiveReadiness({ ...wired(), [capability]: value })).toEqual({ ready: false, missing: [capability] });
      }
    }
    const inherited = Object.create(wired());
    Object.defineProperty(inherited, 'creditedProgress', { get: () => { throw new Error('untrusted accessor'); } });
    expect(adaptiveReadiness(inherited)).toEqual({ ready: false, missing: REQUIRED_ADAPTIVE_SAFEGUARDS });
    expect(adaptiveReadiness(null)).toEqual({ ready: false, missing: REQUIRED_ADAPTIVE_SAFEGUARDS });
  });

  it('allows the unchanged release policy with all safeguards proved', () => {
    const evidence = Object.freeze({ ...wired(), unrelated: true });
    expect(adaptiveReadiness(evidence)).toEqual({ ready: true, missing: [] });
  });
});
