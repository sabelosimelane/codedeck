/** An invented objective, as contract 4 answers it: one verified run with everything measured. */
export function objectiveFixture(over = {}) {
  const run = 'a1a1a1a1-1111-4111-8111-111111111111';
  return {
    objectiveId: run, runId: run, runIds: [run], project: 'Demo', purpose: 'work', revision: 3,
    registeredAt: '2030-01-01T10:00:00.000Z', asOf: '2030-01-01T12:00:00.000Z', scope: 'phase', scopeRevision: 1, state: 'complete',
    required: 2, verified: 2, missed: 0, unverified: 0, ready: null, held: null,
    activeMs: 600000, agentMs: 900000, wallMs: 1200000, ownerWaitMs: 60000,
    roles: { implementation: 600000, verification: 240000, diagnosis: 0, coordination: 60000, setup: 0 },
    timingCoverage: { observed: 2, eligible: 2 }, tokenCoverage: { observed: 2, eligible: 2 }, totalTokens: 1234,
    costs: [], costCoverage: { observed: 0, eligible: 2 }, complete: true, gaps: [],
    outcome: {
      verification: { id: 'v4', status: 'verified', at: '2030-01-01T10:20:00.000Z', candidateDigest: 'c'.repeat(64) },
      owner: { decision: 'unknown', at: null, reason: null }, reopenings: [],
    },
    ...over,
  };
}
