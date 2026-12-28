import { describe, expect, it } from 'vitest';
import { admit, projectFinish, relatedPiece, validateEstimate } from '../src/admission.js';

const minute = 60_000;

function piece(number, fields = {}) {
  return {
    id: `P${number}`, kind: 'work', status: 'open', claimed_by: null, covers: [`T${number}`],
    paths: [`src/file${number}.js`], depends_on: [], merge_after: [], turns_used: 0, ...fields,
  };
}

function member(id, status = 'working', resting = false) {
  return { id, status, resting };
}

function board() {
  return {
    request: { requester: 'm1', pieceId: 'P2' },
    pieces: [piece(1, { status: 'claimed', claimed_by: 'm1' }), piece(2)],
    units: ['T1', 'T2'],
    estimate: {
      basis: { kind: 'comparable', evidence: 'Two comparable pieces timed last round' },
      work: [{ piece: 'P1', ms: 8 * minute }, { piece: 'P2', ms: 6 * minute }],
      startupMs: 2 * minute, briefingMs: 0, integrationMs: minute, verificationMs: 0,
      exclusive: [], output: 'One tested commit', stop: 'After handing over the commit',
    },
    sharedPaths: [],
    members: [member('m1')],
    limits: { active: 3, total: 3, turnsPerPiece: 3 },
    started: 1,
    budget: { minutes: { limit: 20, used: 0 }, tokens: { limit: 100, used: 0, unknownTurns: 0 } },
  };
}

function addWork(input, number, ms, fields = {}) {
  input.pieces.push(piece(number, fields));
  input.estimate.work.push({ piece: `P${number}`, ms });
}

describe('adaptive staffing estimate', () => {
  it('returns the same fully checked estimate, including unknown evidence', () => {
    const { estimate } = board();
    expect(validateEstimate(estimate)).toBe(estimate);
    estimate.basis = { kind: 'unknown', evidence: null };
    expect(validateEstimate(estimate)).toBe(estimate);
  });

  it.each([
    ['negative', -1], ['fraction', 0.5], ['NaN', NaN], ['string', '1'],
    ['too large', 86_400_001], ['infinite', Infinity], ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('rejects %s work and overhead durations', (_, value) => {
    const { estimate } = board();
    for (const key of ['startupMs', 'briefingMs', 'integrationMs', 'verificationMs']) {
      expect(() => validateEstimate({ ...estimate, [key]: value })).toThrow(key);
    }
    estimate.work[0].ms = value;
    expect(() => validateEstimate(estimate)).toThrow('work[0].ms');
  });

  it.each([
    ['root', value => value],
    ['basis', value => value.basis],
    ['work[0]', value => value.work[0]],
    ['exclusive[0]', value => value.exclusive[0]],
  ])('rejects every missing or extra field at %s', (_, select) => {
    const { estimate } = board();
    estimate.exclusive = [{ resource: 'writer', pieces: ['P1', 'P2'] }];
    for (const key of Object.keys(select(estimate))) {
      const missing = structuredClone(estimate);
      delete select(missing)[key];
      expect(() => validateEstimate(missing, 'proposal')).toThrow(key);
    }
    select(estimate).extraField = true;
    expect(() => validateEstimate(estimate, 'proposal')).toThrow('extraField');
  });

  it.each([
    ['basis.kind', { basis: { kind: 'guess', evidence: 'example' } }],
    ['basis.evidence', { basis: { kind: 'judgement', evidence: null } }],
    ['basis.evidence', { basis: { kind: 'unknown', evidence: 'example' } }],
    ['basis.evidence', { basis: { kind: 'comparable', evidence: 'one\ntwo' } }],
    ['basis.evidence', { basis: { kind: 'judgement', evidence: 'x'.repeat(301) } }],
    ['work', { work: [] }],
    ['work[1].piece', { work: [{ piece: 'P1', ms: 1 }, { piece: 'P1', ms: 2 }] }],
    ['work[0].piece', { work: [{ piece: 'task', ms: 1 }] }],
    ['work[0].ms', { work: [{ piece: 'P1', ms: 0 }] }],
    ['exclusive[0].pieces', { exclusive: [{ resource: 'db', pieces: ['P1'] }] }],
    ['exclusive[0].pieces', { exclusive: [{ resource: 'db', pieces: ['P1', 'P1'] }] }],
    ['exclusive[0].resource', { exclusive: [{ resource: 'db\tfixture', pieces: ['P1', 'P2'] }] }],
    ['output', { output: ' ' }],
    ['stop', { stop: 'x'.repeat(201) }],
  ])('rejects an invalid %s', (field, fields) => {
    expect(() => validateEstimate({ ...board().estimate, ...fields })).toThrow(field);
  });

  it('rejects unpaired surrogates in journalled text', () => {
    const { estimate } = board();
    estimate.output = '\uD800';
    expect(() => validateEstimate(estimate)).toThrow('output');
    estimate.output = 'The 🔍 result';
    expect(validateEstimate(estimate)).toBe(estimate);
  });
});

describe('adaptive staffing admission', () => {
  const cases = [
    ['not_open', input => { input.request.pieceId = 'P9'; }],
    ['uncovered', input => { input.units.push('T9'); }],
    ['cycle', input => {
      input.pieces[0].depends_on = ['P2'];
      input.pieces[1].merge_after = ['P1'];
    }],
    ['dependency', input => { input.pieces[1].depends_on = ['P1']; }],
    ['path_conflict', input => { input.pieces[1].paths = input.pieces[0].paths; }],
    ['turn_limit', input => { input.pieces[1].turns_used = 3; }],
    ['requester_free', input => { input.request.requester = 'm2'; input.members.push(member('m2')); }],
    ['no_basis', input => { input.estimate.basis = { kind: 'unknown', evidence: null }; }],
    ['stale_estimate', input => { input.estimate.work.pop(); }],
    ['minutes_limit', input => { input.budget.minutes.used = 20; }],
    ['token_usage_unknown', input => { input.budget.tokens.unknownTurns = 1; }],
    ['token_limit', input => { input.budget.tokens.used = 100; }],
    ['idle_peer', input => { input.members.push(member('m2', 'waiting')); }],
    ['active_limit', input => { input.limits.active = 1; }],
    ['total_limit', input => { input.limits.total = 1; }],
    ['no_gain', input => { input.estimate.startupMs = 8 * minute; }],
    ['gain', () => {}],
  ];

  it.each(cases)('returns %s on its own', (code, set) => {
    const input = board();
    set(input);
    expect(admit(input).code).toBe(code);
  });

  it.each(cases.slice(0, -2).map(([code, first], index) => [code, cases[index + 1][0], first, cases[index + 1][1]]))(
    'checks %s before %s when both apply', (code, _, first, second) => {
      const input = board();
      second(input);
      first(input);
      expect(admit(input).code).toBe(code);
    },
  );

  it.each(['claimed', 'merging', 'merged', 'stuck', 'dropped'])('keeps a %s requested piece', status => {
    const input = board();
    input.pieces[1].status = status;
    expect(admit(input)).toMatchObject({ code: 'not_open', action: 'keep', withMs: null });
  });

  it('keeps the single small edit solo when no independent piece exists', () => {
    const input = board();
    input.pieces = [input.pieces[0]];
    input.units = ['T1'];
    input.estimate.work = [{ piece: 'P1', ms: 2 * minute }];
    expect(admit(input)).toMatchObject({ code: 'not_open', action: 'keep', withMs: null });
  });

  it('waits for the split to finish', () => {
    const input = board();
    input.pieces.unshift(piece(0, { kind: 'split' }));
    expect(admit(input).code).toBe('not_open');
    input.pieces[0].status = 'merged';
    expect(admit(input).code).toBe('gain');
  });

  it.each([['depends_on', 'depends_on'], ['merge_after', 'merge_after'], ['depends_on', 'merge_after']])(
    'detects a cycle through %s and %s even outside the requested piece', (first, second) => {
      const input = board();
      addWork(input, 3, minute, { [first]: ['P4'] });
      addWork(input, 4, minute, { [second]: ['P3'] });
      expect(admit(input).code).toBe('cycle');
    },
  );

  it.each(['depends_on', 'merge_after'])('requires the requested piece’s %s to be merged', field => {
    const input = board();
    input.pieces[1][field] = ['P1'];
    expect(admit(input).code).toBe('dependency');
    input.pieces[1][field] = ['P3'];
    input.pieces.push(piece(3, { status: 'merged' }));
    expect(admit(input).code).toBe('gain');
  });

  it.each([
    ['same file', ['src/a.js'], ['src/a.js'], [], 'path_conflict'],
    ['ancestor folder', ['src/'], ['src/a.js'], [], 'path_conflict'],
    ['whole checkout', ['./'], ['src/a.js'], [], 'path_conflict'],
    ['shared path', ['src/a.js'], ['src/a.js'], ['src/a.js'], 'gain'],
  ])('handles %s in the held paths', (_, first, second, sharedPaths, code) => {
    const input = board();
    input.pieces[0].paths = first;
    input.pieces[1].paths = second;
    input.sharedPaths = sharedPaths;
    expect(admit(input).code).toBe(code);
  });

  it('refuses a missing basis and an exclusive claim on work outside the estimate', () => {
    const input = board();
    const { estimate } = input;
    expect(admit({ ...input, estimate: null }).code).toBe('no_basis');
    estimate.exclusive = [{ resource: 'fixture', pieces: ['P1', 'P9'] }];
    expect(admit(input).code).toBe('stale_estimate');
  });

  it('projects 14 to 9 minutes, gains 5 minutes and records added effort separately', () => {
    expect(admit(board())).toEqual({
      action: 'recruit', code: 'gain', memberId: null, withoutMs: 14 * minute,
      withMs: 9 * minute, gainMs: 5 * minute, addedAgentMs: 3 * minute,
    });
  });

  it('rejects a tie when separate work already fits beneath the limiting path', () => {
    const input = board();
    input.estimate.work[0].ms = 14 * minute;
    input.estimate.integrationMs = 0;
    input.members.push(member('m2'));
    expect(admit(input)).toMatchObject({ code: 'no_gain', withoutMs: 14 * minute, withMs: 14 * minute, gainMs: 0 });
  });

  it('charges integration, briefing and extra verification for a slower proposal', () => {
    const input = board();
    input.estimate.briefingMs = minute;
    input.estimate.verificationMs = 5 * minute;
    expect(admit(input)).toMatchObject({ code: 'no_gain', withoutMs: 14 * minute, withMs: 15 * minute, gainMs: -minute, addedAgentMs: 9 * minute });
  });

  it('serialises the full duration of work that requires one exclusive fixture', () => {
    const input = board();
    input.estimate.exclusive = [{ resource: 'fixture', pieces: ['P1', 'P2'] }];
    expect(admit(input)).toMatchObject({ code: 'no_gain', withoutMs: 14 * minute, withMs: 15 * minute });
  });

  it('selects the lowest-numbered idle peer at both staffing ceilings', () => {
    const input = board();
    input.members.push(member('m10', 'idle'), member('m2', 'waiting'));
    input.started = 3;
    input.estimate.briefingMs = minute;
    expect(admit(input)).toMatchObject({ code: 'idle_peer', action: 'wake', memberId: 'm2', withMs: 9 * minute, addedAgentMs: 2 * minute });
    input.members.reverse();
    expect(admit(input).memberId).toBe('m2');
  });

  it('does not wake a resting, holding, preparing, working or question-blocked member', () => {
    const input = board();
    addWork(input, 3, minute, { status: 'claimed', claimed_by: 'm2' });
    input.members.push(member('m2', 'waiting'), member('m3', 'idle', true), member('m4', 'preparing'), member('m5'), member('m6', 'asked'));
    input.limits.active = 7;
    expect(admit(input)).toMatchObject({ action: 'keep', code: 'no_gain', memberId: null });
  });

  it('returns no gain for a wake even when at the staffing ceilings', () => {
    const input = board();
    input.members.push(member('m2', 'idle'));
    input.limits.active = input.limits.total = input.started = 2;
    input.estimate.briefingMs = 8 * minute;
    expect(admit(input)).toMatchObject({ code: 'no_gain', action: 'keep', memberId: null });
  });

  it.each([
    ['active', (input, count) => {
      input.members.push(...Array.from({ length: count - 1 }, (_, index) => member(`m${index + 2}`, 'preparing')));
    }, 'active_limit'],
    ['total', (input, count) => { input.started = count; }, 'total_limit'],
    ['turns', (input, count) => { input.pieces[1].turns_used = count; }, 'turn_limit'],
    ['minutes', (input, count) => { input.budget.minutes = { limit: 3, used: count }; }, 'minutes_limit'],
    ['tokens', (input, count) => { input.budget.tokens = { limit: 3, used: count, unknownTurns: 0 }; }, 'token_limit'],
  ])('checks %s at limit minus one, at limit and at limit plus one', (_, set, code) => {
    for (const [count, expected] of [[2, 'gain'], [3, code], [4, code]]) {
      const input = board();
      set(input, count);
      expect(admit(input).code).toBe(expected);
    }
  });

  it('allows unknown token use only when tokens have no limit', () => {
    const input = board();
    input.budget.tokens.unknownTurns = 1;
    expect(admit(input).code).toBe('token_usage_unknown');
    input.budget.tokens.limit = null;
    expect(admit(input).code).toBe('gain');
  });

  it('leaves its input unchanged', () => {
    const input = board();
    const before = structuredClone(input);
    admit(input);
    expect(input).toEqual(before);
  });
});

describe('adaptive staffing projection and related work', () => {
  function projection(input, workers, newcomer = null) {
    return projectFinish({ pieces: input.pieces, workers, estimate: input.estimate, sharedPaths: input.sharedPaths, newcomer });
  }

  it('keeps an overlapping writer serial even when a second worker is available', () => {
    const input = board();
    input.pieces[1].paths = ['src/'];
    expect(projection(input, [{ id: 'm1', pieceId: 'P1' }, { id: 'm2', pieceId: null }])).toBe(14 * minute);
  });

  it('uses plan order, independent of worker order, and waits for both prerequisites', () => {
    const input = board();
    addWork(input, 3, 8 * minute, { merge_after: ['P2'] });
    addWork(input, 4, 2 * minute);
    addWork(input, 5, minute, { depends_on: ['P2'], merge_after: ['P3'] });
    const workers = [{ id: 'm10', pieceId: null }, { id: 'm2', pieceId: null }, { id: 'm1', pieceId: 'P1' }];
    expect(projection(input, workers)).toBe(15 * minute);
    expect(projection(input, workers.reverse())).toBe(15 * minute);
  });

  it('uses the declared order to break ties among equally long ready pieces', () => {
    const input = board();
    addWork(input, 3, 6 * minute);
    addWork(input, 4, 20 * minute, { depends_on: ['P3'] });
    const workers = [{ id: 'm1', pieceId: 'P1' }, { id: 'm2', pieceId: null }];
    expect(projection(input, workers)).toBe(32 * minute);
    [input.pieces[1], input.pieces[2]] = [input.pieces[2], input.pieces[1]];
    expect(projection(input, workers)).toBe(28 * minute);
  });

  it('keeps capacity when other unfinished work makes either finish unprojectable', () => {
    const input = board();
    addWork(input, 3, minute, { status: 'stuck' });
    expect(admit(input)).toEqual({
      action: 'keep', code: 'no_gain', memberId: null, withoutMs: null,
      withMs: null, gainMs: null, addedAgentMs: null,
    });
  });

  it('rejects an overflowing projected finish', () => {
    const input = board();
    expect(() => projection(input, [{ id: 'm1', pieceId: 'P1' }], {
      pieceId: 'P2', readyMs: Number.MAX_SAFE_INTEGER,
    })).toThrow(/finish|sum/i);
  });

  it('attaches to the first open or claimed work piece sharing both a unit and a path', () => {
    const pieces = [
      piece(1, { status: 'merged', covers: ['T1'], paths: ['src/'] }),
      piece(2, { covers: ['T2'], paths: ['src/'] }),
      piece(3, { covers: ['T1'], paths: ['docs/'] }),
      piece(4, { status: 'claimed', covers: ['T1'], paths: ['src/'] }),
      piece(5, { covers: ['T1'], paths: ['src/'] }),
    ];
    const given = { covers: ['T1'], paths: ['src/new.js'] };
    expect(relatedPiece({ given, pieces, sharedPaths: [] })).toBe(pieces[3]);
    expect(relatedPiece({ given: { ...given, paths: ['other.js'] }, pieces, sharedPaths: [] })).toBeNull();
  });
});
