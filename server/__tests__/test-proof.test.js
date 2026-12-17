import { expect, it } from 'vitest';
import { parseTestProofs, validateTestProof, PROOF_GUIDANCE } from '../pipelines/test-proof.js';

const contract = {
  version: '2.0', source: 'contracts/v2.schema.json', level: 'local', validAccepted: true,
  invalidRefused: true, mockDifference: 'Mock also accepts unknown keys',
};
const proof = {
  checkId: 'A04.report', risk: 'contract', scenario: 'Send a report beside actions',
  assertion: 'Consumer permits reports', expectedFailure: 'Unknown report rejected',
  observed: 'Report accepted, extra field rejected', outcome: 'pass', procedure: 'Run strict exchange test',
  evidence: 'fixtures/result.json', disposition: null, contract, baseline: null, repair: null,
};
const suite = { ...proof, risk: 'suite', contract: null };
const baseline = { base: 'a'.repeat(40), checkId: proof.checkId, environment: 'Node 22', failure: 'Delivery duplicated' };
const prior = { ...suite, outcome: 'baseline', observed: baseline.failure, baseline, disposition: 'Investigate separately' };
const repair = { path: 'src/report.spec.ts', before: 'Missing assertion', after: 'Extra field now asserted' };
const line = value => 'PROOF ' + JSON.stringify(value);

// 1. Preserve multiple distinct cases and reject ambiguous or malformed evidence.
it('reads only proof lines and preserves case order', () => {
  const second = { ...suite, checkId: 'A06.retry' };
  expect(parseTestProofs('results\r\n' + line(proof) + '\r\n' + line(second))).toEqual([proof, second]);
  expect(parseTestProofs(PROOF_GUIDANCE).length).toBeGreaterThan(0);
});
it.each([null, 1, '', 'PASS', 'PROOF', 'PROOF {', 'PROOF []', line(proof) + '\n' + line(proof),
  line(proof) + '\nPROOF {"secret":"hidden"', line(proof).replace('{', '{"outcome":"fail",')])(
  'rejects absent, malformed and duplicate evidence %#', note => {
    expect(() => parseTestProofs(note)).toThrow(/PROOF/);
  },
);

// 2. Validate all fields at ingestion and on stored record reads.
for (const [name, object, wrap] of [
  ['proof', proof, item => item],
  ['contract', contract, item => ({ ...proof, contract: item })],
  ['baseline', baseline, item => ({ ...prior, baseline: item })],
  ['repair', repair, item => ({ ...suite, repair: item })],
]) {
  it('rejects missing, extra or mistyped ' + name + ' fields', () => {
    expect(() => validateTestProof(wrap({ ...object, extra: 1 }))).toThrow();
    for (const key of Object.keys(object)) {
      const partial = { ...object };
      delete partial[key];
      expect(() => validateTestProof(wrap(partial)), key).toThrow(key);
      for (const bad of [123, '', ' ', ['pass']]) {
        expect(() => validateTestProof(wrap({ ...object, [key]: bad })), key).toThrow(key);
      }
    }
  });
}
it.each([{ outcome: 'ok' }, { risk: 'happy' }, { checkId: 'bad id' }, { checkId: 'bad:id' }, { checkId: 'a'.repeat(65) }, { scenario: '\u0000' },
  { evidence: '../server/result' }, { evidence: '/tmp/result' }, { evidence: 'user/.env' },
  { evidence: 'https://test.invalid' }, { evidence: 'data%2f..' }, { evidence: 'key.pem' },
  { observed: 'Bearer hidden' }, { assertion: 'password=hidden' }, { procedure: 'a'.repeat(5000) }])(
  'rejects unsafe or unknown values %# without echoing them', patch => {
    expect(() => validateTestProof({ ...suite, ...patch })).toThrow(/^((?!hidden).)*PROOF((?!hidden).)*$/);
  },
);

// 3. Distinguish provenance and mock disagreement from an actual passing contract.
it.each(['local', 'round-trip'])('retains the %s proof level', level => {
  const item = { ...proof, contract: { ...contract, level } };
  expect(validateTestProof(item)).toEqual(item);
});
it.each([{ source: 'mock.json' }, { source: 'fakes/report.js' }, { source: 'test-double' },
  { source: '../schema' }, { level: 'live' }, { validAccepted: false }, { invalidRefused: false }])(
  'rejects incomplete contract passes %#', patch => {
    expect(() => validateTestProof({ ...proof, contract: { ...contract, ...patch } })).toThrow();
  },
);
it('records contract refusal and rejects omitted or misplaced contract details', () => {
  const refusal = { ...proof, outcome: 'fail', disposition: 'Return to Develop', contract: { ...contract, validAccepted: false } };
  expect(validateTestProof(refusal)).toEqual(refusal);
  expect(() => validateTestProof({ ...proof, contract: null })).toThrow();
  expect(() => validateTestProof({ ...suite, contract })).toThrow();
});

// 4. Handle recovery, unsupported decisions, disabled limits and combinations explicitly.
it.each(['current-support', 'retry-before', 'retry-after', 'disabled', 'boundary', 'recovery',
  'cancellation', 'permissions', 'concurrency', 'duplicates', 'stale', 'combination', 'suite'])(
  'preserves the %s risk', risk => expect(validateTestProof({ ...suite, risk }).risk).toBe(risk),
);
it.each(['fail', 'skip', 'flaky', 'excluded', 'baseline'])('requires a disposition for %s', outcome => {
  const item = { ...(outcome === 'baseline' ? prior : suite), outcome, disposition: 'Documented reason' };
  expect(validateTestProof(item)).toEqual(item);
  expect(() => validateTestProof({ ...item, disposition: null })).toThrow('disposition');
});

// 5. Match baseline claims to this check and failure. Restrict repairs to tests.
it.each([{ base: 'main' }, { checkId: 'A05' }, { failure: 'Another error' }])('rejects unsupported baseline %#', patch => {
  expect(() => validateTestProof({ ...prior, baseline: { ...baseline, ...patch } })).toThrow();
});
it('requires baseline evidence only for a baseline claim', () => {
  expect(() => validateTestProof({ ...suite, baseline })).toThrow();
  expect(() => validateTestProof({ ...prior, baseline: null })).toThrow();
});
it('retains test-only changes and rejects behaviour edits', () => {
  expect(validateTestProof({ ...suite, repair }).repair).toEqual(repair);
  for (const path of ['src/report.js', '../bad.test.js', 'report.test.js/impl.js', 'test.js.txt']) {
    expect(() => validateTestProof({ ...suite, repair: { ...repair, path } })).toThrow('path');
  }
  expect(() => validateTestProof({ ...suite, repair: { ...repair, after: repair.before } })).toThrow('after');
});

it('preserves duplicate requirement suffixes through a repair', async () => {
  const {repairFindings} = await import('../pipelines/repair-evidence.js');
  const {PROOF_GUIDANCE,parseTestProofs} = await import('../pipelines/test-proof.js');
  expect(parseTestProofs(PROOF_GUIDANCE.replace('sample.units','AC1#2'))[0].checkId).toBe('AC1#2');
  expect(repairFindings('REPAIR 1 AC1#2 | app.js | stale',1)).toEqual(['AC1#2 | app.js | stale']);
});

it('permits run note paths only as evidence', () => {
  const evidence = '.codedeck/runs/012aef89/evidence/test.json';
  expect(parseTestProofs(line({ ...proof, evidence }))[0].evidence).toBe(evidence);
  expect(() => validateTestProof({ ...proof, contract: { ...contract, source: evidence } })).toThrow('contract.source');
  expect(() => validateTestProof({ ...suite, repair: { ...repair, path: evidence + '.test.ts' } })).toThrow('repair.path');
});
it.each(['.codedeck/runs/012aef89/../file.json', '.codedeck/runs/012aef89/.hidden.json',
  '.codedeck/runs/012aef89/evidence/secret.json', '.codedeck/runs/012aef89/',
  '.codedeck/runs/012aef89/report.env.json', '.codedeck/runs/012aef89',
  '.codedeck/runs/012aef89x/file.json', '.codedeck/runs/abcdefgx/file.json'])(
  'rejects malformed run references %#', evidence => {
    expect(() => validateTestProof({ ...suite, evidence })).toThrow('evidence');
  },
);

it('distinguishes generated evidence from a contract source using a neutral example',()=>{
  expect(PROOF_GUIDANCE).toContain('contract.source must be an independent repository file');
  expect(parseTestProofs(PROOF_GUIDANCE)[0].scenario).not.toMatch(/report|actions/i);
});

it('identifies unsafe references by check and field without disclosing sensitive paths', () => {
  for (const [evidence, reason] of [['dir/secret.json','sensitive'], ['../outside.log','project-relative']]) {
    const validate = () => validateTestProof({...proof, evidence});
    expect(validate).toThrow(new RegExp('A04.report.*evidence.*'+reason));
    expect(validate).not.toThrow(evidence);
  }
});

it('screens sensitive directory segments and identifies mock contract paths', () => {
  expect(() => validateTestProof({...proof, evidence:'private.pem/report.log'})).toThrow(/sensitive/);
  expect(() => validateTestProof({...proof, contract:{...contract,source:'mocks/contract.dbml'}}))
    .toThrow(/A04.report.*contract.source.*mocks\/contract.dbml.*independent/);
});
