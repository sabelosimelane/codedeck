import { describe, it, expect } from 'vitest';
import {
  coveredList, plannedCheckTarget, composePhaseReviewBrief,
  reviewCapabilityFor,
  traceProblem, traceInstructions,
  selectReviewScope,
  closingReviewRoute,
  parseInitialReview,
  parseReconciliation,
  composeIndependentBrief,
  composeReconciliationBrief,
  validateReviewEventBody,
} from '../pipelines/review-scope.js';

const DIGEST = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const phases = (...pairs) => pairs.map(([done, total], i) => ({ number: i + 1, title: `P${i + 1}`, done, total }));

describe('reviewCapabilityFor (pinned at launch)', () => {
  const steps = [
    { kind: 'node', name: 'Develop', role: 'Developer' },
    { kind: 'node', name: 'Review', role: 'Reviewer' },
    { kind: 'node', name: 'Report', role: 'Reviewer' },
    { kind: 'node', name: 'Review & Test', role: 'Tester' },
    { kind: 'node', name: 'Test', role: 'Tester' },
    { kind: 'setup', name: 'Setup', role: '' },
  ];
  it('marks the first Reviewer step independent', () => expect(reviewCapabilityFor(steps, 1)).toBe('independent'));
  it('leaves a later Reviewer step (Report reconfirms findings) without the capability', () => expect(reviewCapabilityFor(steps, 2)).toBeNull());
  it('marks the combined Review & Test step combined', () => expect(reviewCapabilityFor([{ ...steps[3], repeat:{mode:'loop_back'} }], 0)).toBe('combined'));
  it('gives Test, Develop and Setup nothing', () => {
    expect(reviewCapabilityFor(steps, 4)).toBeNull();
    expect(reviewCapabilityFor(steps, 0)).toBeNull();
    expect(reviewCapabilityFor(steps, 5)).toBeNull();
  });
  it('matches the role without regard to case', () => expect(reviewCapabilityFor([{ kind: 'node', name: 'Audit', role: ' reviewer ' }], 0)).toBe('independent'));
  it('rejects an index outside the steps', () => expect(() => reviewCapabilityFor(steps, 9)).toThrow(/stepIndex/));
  it('rejects steps that are not a list', () => expect(() => reviewCapabilityFor(null, 0)).toThrow(/steps/));
});

describe('selectReviewScope (Spec §5.1)', () => {
  it('uses phase scope while more than one phase is open (early phase)', () => {
    expect(selectReviewScope({ plan: { status: 'phased', required: true, phases: phases([1, 2], [0, 3], [0, 1]) } }))
      .toEqual({ scope: 'phase', reason: 'phases_remaining', completionBlocked: false, phase: { number: 1, title: 'P1' }, openPhases: 3 });
  });
  it('keeps phase scope while the last outstanding phase still has unticked tasks', () => {
    expect(selectReviewScope({ plan: { status: 'phased', required: true, phases: phases([2, 2], [1, 3]) } }))
      .toEqual({ scope: 'phase', reason: 'phases_remaining', completionBlocked: false, phase: { number: 2, title: 'P2' }, openPhases: 1 });
  });
  it('keeps phase scope for one open phase whatever its position', () => {
    expect(selectReviewScope({ plan: { status: 'phased', required: true, phases: phases([0, 2], [3, 3]) } }))
      .toMatchObject({ scope: 'phase', reason: 'phases_remaining', phase: { number: 1, title: 'P1' }, openPhases: 1 });
  });
  it('goes back to phase scope when the last phase is reopened after a whole-change review', () => {
    expect(selectReviewScope({ plan: { status: 'phased', required: true, phases: phases([2, 2], [2, 3]) }, previousScope: 'whole_change' }))
      .toMatchObject({ scope: 'phase', reason: 'reopened', phase: { number: 2, title: 'P2' }, openPhases: 1 });
  });
  describe('at a planned check', () => {
    const plan = { status: 'phased', required: true, phases: phases([2, 2], [1, 1], [0, 3], [0, 1]) };
    const covered = [{ position: 1, number: 1, title: 'P1', turn: 1 }, { position: 2, number: 2, title: 'P2', turn: 2 }];
    it('names the phases it covers, not the next open one', () => {
      expect(selectReviewScope({ plan, previousScope: 'whole_change', plannedCheck: { kind: 'planned', covered } })).toEqual({
        scope: 'phase', reason: 'planned', completionBlocked: false, phase: null, phases: [{ number: 1, title: 'P1' }, { number: 2, title: 'P2' }], openPhases: 2 });
    });
    it.each([null, 'phase', 'whole_change'])('names no phase when it covers none, and not the next open one (after %s)', previousScope => {
      expect(selectReviewScope({ plan, previousScope, plannedCheck: { kind: 'planned', covered: [] } })).toEqual({
        scope: 'phase', reason: 'planned', completionBlocked: false, phase: null, phases: [], openPhases: 2 });
    });
    it('keeps the old scope for a final check, and for a run without planned checks', () => {
      expect(selectReviewScope({ plan })).toMatchObject({ reason: 'phases_remaining', phase: { number: 3 } });
      const done = { ...plan, phases: phases([2, 2], [1, 1]) };
      expect(selectReviewScope({ plan: done, plannedCheck: { kind: 'final', covered } })).toMatchObject({ scope: 'whole_change', reason: 'all_ticked' });
    });
    it('still blocks completion when the required plan cannot be read', () => {
      expect(selectReviewScope({ plan: { status: 'unreadable', required: true, phases: [] }, plannedCheck: { kind: 'planned', covered } }))
        .toMatchObject({ reason: 'plan_unreadable', completionBlocked: true });
    });
    it.each([[{ kind: 'weekly', covered }, /kind/], [{ kind: 'planned', covered: null }, /covered/], [{ kind: 'planned', covered: [{ title: 'P1' }] }, /covered\[0\]/], ['planned', /plannedCheck/]])('refuses the check %j', (plannedCheck, problem) => {
      expect(() => selectReviewScope({ plan, plannedCheck })).toThrow(problem);
    });
  });
  it('uses whole-change scope once every task is ticked', () => {
    expect(selectReviewScope({ plan: { status: 'phased', required: false, phases: phases([2, 2], [1, 1]) } }))
      .toMatchObject({ scope: 'whole_change', reason: 'all_ticked', phase: null, openPhases: 0 });
  });
  it('uses whole-change scope for an unphased fix (absent optional plan)', () => {
    expect(selectReviewScope({ plan: { status: 'absent', required: false, phases: [] } }))
      .toEqual({ scope: 'whole_change', reason: 'unphased', completionBlocked: false, phase: null, openPhases: 0 });
  });
  it('treats an optional plan without phases as unphased', () => {
    expect(selectReviewScope({ plan: { status: 'no_phases', required: false, phases: [] } }).reason).toBe('unphased');
  });
  it('blocks a completion claim when a required plan is missing, unreadable or has no phases', () => {
    for (const status of ['absent', 'unreadable', 'no_phases']) {
      expect(selectReviewScope({ plan: { status, required: true, phases: [] } }))
        .toMatchObject({ scope: 'whole_change', reason: 'plan_unreadable', completionBlocked: true });
    }
  });
  it('carries the reason a plan could not be read', () => {
    expect(selectReviewScope({ plan: { status: 'unreadable', required: true, phases: [], detail: 'EACCES' } }).planDetail).toBe('EACCES');
  });
  it('blocks a completion claim when an optional plan exists but cannot be read', () => {
    expect(selectReviewScope({ plan: { status: 'unreadable', required: false, phases: [] } }))
      .toMatchObject({ reason: 'plan_unreadable', completionBlocked: true });
  });
  it('recomputes to phase scope when an earlier phase is reopened after a whole-change review', () => {
    expect(selectReviewScope({ plan: { status: 'phased', required: true, phases: phases([1, 2], [0, 1]) }, previousScope: 'whole_change' }))
      .toMatchObject({ scope: 'phase', reason: 'reopened', phase: { number: 1, title: 'P1' } });
  });
  it('rejects an unknown plan status, a non-boolean required, bad phases and an unknown previous scope', () => {
    expect(() => selectReviewScope({ plan: { status: 'odd', required: true, phases: [] } })).toThrow(/plan.status/);
    expect(() => selectReviewScope({ plan: { status: 'absent', required: 'yes', phases: [] } })).toThrow(/plan.required/);
    expect(() => selectReviewScope({ plan: { status: 'phased', required: true, phases: [{ number: 1, title: 'x', done: 3, total: 2 }] } })).toThrow(/plan.phases\[0\]/);
    expect(() => selectReviewScope({ plan: { status: 'phased', required: true, phases: [] } })).toThrow(/plan.phases/);
    expect(() => selectReviewScope({ plan: { status: 'absent', required: false, phases: [] }, previousScope: 'all' })).toThrow(/previousScope/);
    expect(() => selectReviewScope({})).toThrow(/plan/);
  });
});

describe('closingReviewRoute (Spec §5.1: Test closes the last task without a whole-change review)', () => {
  it('routes once to the review step when no whole-change review covers the candidate', () => {
    expect(closingReviewRoute({ reviewStepIndex: 1, candidateDigest: DIGEST, reviewedDigests: [], routedDigests: [] }))
      .toEqual({ route: true, stepIndex: 1, reason: 'no_whole_change_review' });
  });
  it('does not route when a whole-change review covers the candidate', () => {
    expect(closingReviewRoute({ reviewStepIndex: 1, candidateDigest: DIGEST, reviewedDigests: [DIGEST], routedDigests: [] }).route).toBe(false);
  });
  it('does not route twice for the same candidate', () => {
    expect(closingReviewRoute({ reviewStepIndex: 1, candidateDigest: DIGEST, reviewedDigests: [OTHER], routedDigests: [DIGEST] }))
      .toEqual({ route: false, stepIndex: null, reason: 'already_routed' });
  });
  it('does not route a workflow without an independent review step', () => {
    expect(closingReviewRoute({ reviewStepIndex: null, candidateDigest: DIGEST, reviewedDigests: [], routedDigests: [] }).reason).toBe('no_review_step');
  });
  it('rejects a malformed digest', () => {
    expect(() => closingReviewRoute({ reviewStepIndex: 1, candidateDigest: 'x', reviewedDigests: [], routedDigests: [] })).toThrow(/candidateDigest/);
  });
});

describe('parseInitialReview', () => {
  const content = `INITIAL 2 ${DIGEST}\nFINDING high | src/api.js:40 | refuses a valid report | post a report with an extra field and expect 400\nnotes after`;
  it('reads the attempt-bound header and each finding', () => {
    expect(parseInitialReview(content, { attempt: 2, candidateDigest: DIGEST })).toEqual({
      ok: true,
      findings: [{ severity: 'high', location: 'src/api.js:40', consequence: 'refuses a valid report', check: 'post a report with an extra field and expect 400' }],
    });
  });
  it('accepts NO FINDINGS', () => {
    expect(parseInitialReview(`INITIAL 1 ${DIGEST}\nNO FINDINGS`, { attempt: 1, candidateDigest: DIGEST })).toEqual({ ok: true, findings: [] });
  });
  it('refuses a header for another attempt or candidate', () => {
    expect(parseInitialReview(content, { attempt: 3, candidateDigest: DIGEST })).toMatchObject({ ok: false, missing: expect.stringMatching(/INITIAL 3/) });
    expect(parseInitialReview(content, { attempt: 2, candidateDigest: OTHER })).toMatchObject({ ok: false, missing: expect.stringMatching(/candidate/) });
  });
  it('refuses a finding without location, consequence or falsifying check, and an unknown severity', () => {
    expect(parseInitialReview(`INITIAL 1 ${DIGEST}\nFINDING high | a.js | x`, { attempt: 1, candidateDigest: DIGEST })).toMatchObject({ ok: false });
    expect(parseInitialReview(`INITIAL 1 ${DIGEST}\nFINDING grave | a.js | x | y`, { attempt: 1, candidateDigest: DIGEST })).toMatchObject({ ok: false });
  });
  it('refuses a judgement with neither findings nor NO FINDINGS', () => {
    expect(parseInitialReview(`INITIAL 1 ${DIGEST}\n`, { attempt: 1, candidateDigest: DIGEST })).toMatchObject({ ok: false });
  });
  it('refuses missing content', () => {
    expect(parseInitialReview(null, { attempt: 1, candidateDigest: DIGEST })).toMatchObject({ ok: false });
  });
});

describe('parseReconciliation', () => {
  it('needs a RECONCILED line for this attempt', () => {
    expect(parseReconciliation('x\nRECONCILED 2\nNO FINDINGS\n', { attempt: 2 })).toEqual({ ok: true, findings: [] });
    expect(parseReconciliation('RECONCILED 1', { attempt: 2 })).toMatchObject({ ok: false });
    expect(parseReconciliation(null, { attempt: 2 })).toMatchObject({ ok: false });
  });
});

describe('composed briefs', () => {
  const brief = composeIndependentBrief({
    stepName: 'Review',
    scope: { scope: 'whole_change', reason: 'last_phase', completionBlocked: false, phase: { number: 2, title: 'P2' }, openPhases: 1 },
    requirements: [{ id: 'R1', excerpt: 'Reports are saved' }],
    decisions: [{ id: 'D1', action: 'defer', reason: 'consumer offline' }],
    candidate: { digest: DIGEST, repositories: [{ repository: 'app', baseCommit: 'c'.repeat(40), headCommit: 'd'.repeat(40) }] },
    initialPath: '.codedeck/runs/12345678/02-review.initial.md',
    attempt: 1,
    notesDir: '.codedeck/runs/12345678',
  });
  it('states scope, requirements, decisions and the base and current tree before anything else', () => {
    expect(brief).toMatch(/whole change/i);
    expect(brief).toContain('R1');
    expect(brief).toContain('Reports are saved');
    expect(brief).toContain('D1');
    expect(brief).toContain('c'.repeat(40));
    expect(brief).toContain(`INITIAL 1 ${DIGEST}`);
  });
  it('withholds earlier notes until the first judgement is written', () => {
    expect(brief).toMatch(/do not read/i);
    expect(brief).not.toMatch(/README\.md before you start/);
  });
  it('says when no requirements were captured instead of inventing them', () => {
    const empty = composeIndependentBrief({ stepName: 'Review', scope: { scope: 'whole_change', reason: 'unphased', completionBlocked: false, phase: null, openPhases: 0 }, requirements: [], decisions: [], candidate: { digest: DIGEST, repositories: [] }, initialPath: '.codedeck/runs/12345678/02-review.initial.md', attempt: 1, notesDir: '.codedeck/runs/12345678' });
    expect(empty).toMatch(/no requirements were captured/i);
  });
  it('keeps Review notes out of a tracked todo, which is part of the candidate it judges', () => {
    const scope = { scope: 'whole_change', reason: 'unphased', completionBlocked: false, phase: null, openPhases: 0 };
    const compose = progressFile => composeIndependentBrief({ stepName: 'Review', scope, requirements: [], decisions: [], candidate: { digest: DIGEST, repositories: [] },
      initialPath: '.codedeck/runs/12345678/02-review.initial.md', attempt: 1, notesDir: '.codedeck/runs/12345678', ...(progressFile === undefined ? {} : { progressFile }) });
    const told = compose('docs/todos/feature.md');
    expect(told).toContain('Leave the tracked todo file docs/todos/feature.md unchanged throughout Review');
    expect(told).toContain('only in the run notes under .codedeck/runs/12345678');
    expect(told.indexOf('Leave the tracked todo')).toBeLessThan(told.indexOf('Do not read'));
    for (const none of [undefined, null, '', '  ']) expect(compose(none)).not.toContain('tracked todo');
    expect(brief).not.toContain('tracked todo');
  });
  it('reconciliation brief releases the earlier notes and asks for RECONCILED', () => {
    const text = composeReconciliationBrief({ notesDir: '.codedeck/runs/12345678', notePath: '.codedeck/runs/12345678/02-review.md', attempt: 1 });
    // Releasing the notes means naming all three sources, not the README alone.
    expect(text).toContain('Now read .codedeck/runs/12345678/README.md, .codedeck/runs/12345678/brief.md and the earlier step notes in .codedeck/runs/12345678.');
    expect(text).toContain('with the line RECONCILED 1.');
    expect(text).toMatch(/mock assumptions/);
    expect(text).toMatch(/owner decisions/);
    // The line carries the attempt it is asked for, not a fixed number.
    const third = composeReconciliationBrief({ notesDir: '.codedeck/runs/12345678', notePath: '.codedeck/runs/12345678/02-review.md', attempt: 3 });
    expect(third).toContain('with the line RECONCILED 3.');
    expect(third).not.toContain('RECONCILED 1');
  });
});

describe('validateReviewEventBody', () => {
  const scope = { version: 1, stepIndex: 1, stepName: 'Review', attempt: 1, capability: 'independent', scope: 'whole_change', reason: 'last_phase', completionBlocked: false, phase: null, openPhases: 1, candidateDigest: DIGEST, context: 'fresh', independent: true };
  it('accepts a complete scope body', () => expect(validateReviewEventBody('scope', scope)).toBe(scope));
  it('holds the covered phases exactly when the scope is that of a planned check', () => {
    const planned = { ...scope, scope: 'phase', independent: false, reason: 'planned', phase: null, phases: [{ number: 1, title: 'P1' }] };
    expect(validateReviewEventBody('scope', planned)).toBe(planned);
    const empty = { ...planned, phases: [] };
    expect(validateReviewEventBody('scope', empty)).toBe(empty);
    for (const phases of [undefined, null, {}, [{ number: 1 }], [{ number: '1', title: 'P1' }]]) {
      expect(() => validateReviewEventBody('scope', { ...planned, phases })).toThrow(/phases/);
    }
    expect(() => validateReviewEventBody('scope', { ...planned, reason: 'phases_remaining' })).toThrow(/phases/);
  });
  it('requires a pinned progress digest on version 2 independent review scopes only', () => {
    const pinned = { ...scope, version: 2, progressDigest: 'b'.repeat(64) };
    expect(validateReviewEventBody('scope', pinned)).toBe(pinned);
    for (const progressDigest of [undefined, null, 23, '', 'g'.repeat(64), 'b'.repeat(63)]) {
      expect(() => validateReviewEventBody('scope', { ...pinned, progressDigest })).toThrow(/progressDigest/);
    }
    expect(() => validateReviewEventBody('scope', { ...scope, version: 2 })).toThrow(/progressDigest/);
    expect(() => validateReviewEventBody('scope', { ...pinned, version: 1 })).toThrow(/progressDigest/);
    expect(() => validateReviewEventBody('scope', { ...pinned, independent: false })).toThrow(/independent/);
    expect(() => validateReviewEventBody('scope', { ...pinned, capability: 'combined' })).toThrow(/capability/);
    expect(() => validateReviewEventBody('initial_review', { ...pinned, pass: 1, findings: [] })).toThrow(/version/);
  });
  it('names every invalid field', () => {
    expect(() => validateReviewEventBody('scope', { ...scope, scope: 'all', context: 'warm', independent: 'y' })).toThrow(/scope.*context.*independent/s);
  });
  it('refuses an independent label on a reused context', () => {
    expect(() => validateReviewEventBody('scope', { ...scope, context: 'reused', independent: true })).toThrow(/independent/);
  });
  it('validates initial_review findings and candidate digest', () => {
    const body = { version: 1, stepIndex: 1, attempt: 1, pass: 1, candidateDigest: DIGEST, findings: [{ severity: 'low', location: 'a', consequence: 'b', check: 'c' }] };
    expect(validateReviewEventBody('initial_review', body)).toBe(body);
    expect(() => validateReviewEventBody('initial_review', { ...body, candidateDigest: 'x' })).toThrow(/candidateDigest/);
    expect(() => validateReviewEventBody('initial_review', { ...body, findings: [{ severity: 'low' }] })).toThrow(/findings\[0\]/);
  });
  it('validates reconciliation', () => {
    const body = { version: 1, stepIndex: 1, attempt: 1, pass: 1, candidateDigest: DIGEST };
    expect(validateReviewEventBody('reconciliation', body)).toBe(body);
    expect(() => validateReviewEventBody('reconciliation', { ...body, pass: 0 })).toThrow(/pass/);
  });
  it('passes other kinds through untouched', () => expect(validateReviewEventBody('check', { a: 1 })).toEqual({ a: 1 }));
});

it('does not grant review from a display name', () => {
  expect(reviewCapabilityFor([{kind:'node',name:'Review & Test',role:'Developer'}],0)).toBeNull();
  expect(reviewCapabilityFor([{kind:'node',name:'Contrôle',role:'Tester',repeat:{mode:'loop_back'}}],0)).toBe('combined');
});

it('rejects missing, malformed or contradictory reconciled records and captures explicit resolution', () => {
  for (const line of ['','FINDING bad','FINDING high | a | b | c\nNO FINDINGS','FINDING high | a | b | ']) {
    expect(parseReconciliation('RECONCILED 3\n'+line,{attempt:3}).ok).toBe(false);
  }
  expect(parseReconciliation('RECONCILED 3\nNO FINDINGS',{attempt:3})).toEqual({ok:true,findings:[]});
});

describe('standalone behavioural evidence', () => {
  const parse = records => parseInitialReview(
    ['INITIAL 1 '+DIGEST,'NO FINDINGS','NO BOUNDARIES | no limits',...records].join('\n'),
    {attempt:1,candidateDigest:DIGEST,requireBoundaries:true,requireTraces:true});
  const excluded = ['state','recovery','handoff'].map(kind => 'NO TRACE '+kind+' | docs-only spelling change');
  const base = 'TRACE state | cart.js:8 | empty | add one | one | one';
  const trace = base+' | EXECUTED | node --test cart.test.js | count=0 | count=1';
  it('requires a local counterexample or an explicit feasibility or impact justification for each state path', () => {
    const blocked = base+' | BLOCKED | device absent | driver requires hardware | count unknown';
    const minor = base+' | MINOR | ephemeral display only';
    for (const line of [trace,blocked,minor]) {
      expect(parse([line,...excluded.slice(1)]).ok).toBe(true);
      for (let i=1;i<line.split('|').length;i++) {
        const parts=line.split('|'); parts[i]=' ';
        expect(parse([parts.join('|'),...excluded.slice(1)]).ok).toBe(false);
      }
    }
    for (const line of [base,base+' | STATIC | looks fine',trace+' | extra',base+' | BLOCKED | no access'])
      expect(parse([trace,line,...excluded.slice(1)]).ok).toBe(false);
  });
  it('accepts justified exclusions and multiple paths', () => {
    expect(parse(excluded).ok).toBe(true);
    expect(parse([trace,trace.replace('add one','restore one'),...excluded.slice(1)]).ok).toBe(true);
  });
  it('rejects absent, unknown, contradictory and malformed records', () => {
    for (const missing of excluded) expect(parse(excluded.filter(line => line !== missing)).ok).toBe(false);
    for (const bad of [trace,excluded[0],'NO TRACE other | reason','TRACE other | a | b | c | d | e'])
      expect(parse([...excluded,bad]).ok).toBe(false);
    for (const bad of ['NO TRACE state | ',trace+' | extra', ...trace.split('|').map((_,i,parts) => {
      parts[i]=' ';return parts.join('|');
    })]) expect(parse([bad,...excluded.slice(1)]).ok).toBe(false);
  });
});

describe('boundary execution by mode', () => {
  const parse = (...records) => parseInitialReview(
    ['INITIAL 1 '+DIGEST,'NO FINDINGS',...records].join('\n'),
    {attempt:1,candidateDigest:DIGEST,requireBoundaries:true});
  const matrix = 'BOUNDARY quota.js:7 limit 10 | node probe Q | default EXECUTED 9 ok;10 ok;11 denied | enabled EXECUTED ok;ok;deny | disabled EXECUTED ok;ok;ok | explicit BLOCKED device missing | bypass NA no other routes';
  it('accepts mixed evidence and justified infeasibility', () => {
    expect(parse(matrix).ok).toBe(true);
    expect(parse(matrix.replaceAll(/EXECUTED [^|]+/g,'BLOCKED unavailable device ')).ok).toBe(true);
    expect(parse('NO BOUNDARIES | spelling only').ok).toBe(true);
  });
  it('rejects a static summary, missing or duplicate modes and incomplete outcomes', () => {
    for (const bad of ['BOUNDARY quota | below | at | above | checked',
      matrix.replace('disabled','enabled'),matrix.replace('ok;ok;ok','ok;ok'),matrix.replace('ok;ok;ok','ok; ;ok'),
      matrix.replace('ok;ok;ok','a;b;c;d'),matrix.replace('device missing',''),matrix.replace('no other routes',''),
      matrix.replace('disabled EXECUTED','disabled STATIC'),matrix.replaceAll(/(EXECUTED|BLOCKED) [^|]+/g,'NA irrelevant '),
      ...matrix.split('|').map((_,i,parts)=>{parts[i]=i?' ':'BOUNDARY ';return parts.join('|')})]) {
      expect(parse(matrix,bad).ok,bad).toBe(false);
    }
    expect(parse('BOUNDARY quota | below | at | above | checked').ok).toBe(false);
    expect(parse(matrix,'NO BOUNDARIES | none').ok).toBe(false);
  });
});

describe('TRACE evidence corrections', () => {
  it.each(['recovery', 'handoff'])('accepts optional complete evidence on %s and pinpoints malformed rows', kind => {
    const base = 'TRACE '+kind+' | probe | before | retry | expected | observed';
    const check = row => traceProblem(['', base, row], [kind]);
    for (const suffix of ['', ' | EXECUTED | node probe | control | changed', ' | BLOCKED | device | isolated | unknown', ' | MINOR | display only']) {
      const row = base+suffix;
      expect(check(row)).toBeNull();
      const parts = row.split('|');
      for (let i=1; i<parts.length; i++) {
        const broken = [...parts];
        broken[i] = ' ';
        expect(check(broken.join('|'))).toContain('field '+i+' ');
      }
    }
    const error = check(base+' | EXECUTED | private-command | ok');
    expect(error).toContain('line 3');
    expect(error).toContain('TRACE '+kind);
    expect(error).toContain('expected 9 fields');
    expect(error).toContain('got 8');
    expect(error).toContain('changed output');
    expect(error).not.toContain('private-command');
    expect(check(base+' | OTHER')).toMatch(/field 6 .*EXECUTED.*BLOCKED.*MINOR/);
    expect(check(base+' | MINOR | reason | extra')).toMatch(/expected 7 fields.*got 8.*pipe/);
    expect(check(base+' | BLOCKED | device')).toContain('remaining uncertainty');
    expect(traceInstructions).toContain('optional for TRACE recovery and TRACE handoff');
  });
  it('preserves physical line numbers in review feedback', () => {
    const note = 'INITIAL 1 '+DIGEST+'\n\nNO FINDINGS\nTRACE state | a | b | c | d | e';
    expect(parseInitialReview(note, {attempt:1,candidateDigest:DIGEST,requireTraces:true}).missing).toMatch(/line 4.*field 6 .*EXECUTED/);
  });
});

describe('the phases a planned check names in its briefs', () => {
  const phases = (count, step = 1) => Array.from({ length: count }, (_, index) => ({ number: index * step + 1, title: 'T'.repeat(100) }));
  it('gives their titles while they are short, and then every number', () => {
    expect(plannedCheckTarget(phases(2))).toContain(`(Phase 1: ${'T'.repeat(100)}, Phase 2: ${'T'.repeat(100)})`);
    expect(plannedCheckTarget(phases(400))).toContain('(Phases 1 to 400)');
    expect(composePhaseReviewBrief(phases(400)).length).toBeLessThan(composePhaseReviewBrief(phases(1)).length);
    expect(plannedCheckTarget(phases(100, 2)).match(/\d+/g)).toHaveLength(100);
  });
  it('refers to the one list in the brief where the numbers are long too', () => {
    const target = plannedCheckTarget(phases(400, 2));
    expect(target).toContain('the 400 phases listed after "Covered phases of this check:" in the brief of this step');
    expect(coveredList(phases(400, 2), 'text', target).match(/\d+/g)).toHaveLength(400);
    expect(coveredList(phases(400, 2), 'text')).toBeNull();
  });
});

describe('a repairs scope event', () => {
  const inputs = [{ repository: 'app', baseCommit: 'a'.repeat(40), files: [['src/app.js', 'b'.repeat(64)], ['src/gone.js', 'DELETED']] }];
  const body = { version: 1, stepIndex: 1, stepName: 'Verify', attempt: 2, capability: 'combined', scope: 'whole_change', reason: 'repairs',
    completionBlocked: false, phase: null, openPhases: 0, candidateDigest: 'c'.repeat(64), context: 'fresh', independent: true,
    repairs: { sinceAttempt: 1, fullAttempt: 1 }, inputs };
  it('accepts one with its baseline', () => expect(validateReviewEventBody('scope', body)).toBe(body));
  it.each([
    ['no baseline', { repairs: undefined }, /repairs/],
    ['a baseline on another reason', { reason: 'all_ticked' }, /repairs/],
    ['a later baseline', { repairs: { sinceAttempt: 2, fullAttempt: 1 } }, /repairs/],
    ['a full review after the baseline', { attempt: 3, repairs: { sinceAttempt: 1, fullAttempt: 2 } }, /repairs/],
    ['a dedicated reviewer', { capability: 'independent' }, /repairs/],
    ['a review that is not independent', { independent: false, context: 'reused' }, /repairs/],
    ['inputs that are not a list', { inputs: {} }, /inputs/],
    ['inputs without a repository', { inputs: [{ ...inputs[0], repository: '' }] }, /inputs\[0\]/],
    ['inputs without a base', { inputs: [{ ...inputs[0], baseCommit: 'x' }] }, /inputs\[0\]/],
    ['a file without a path', { inputs: [{ ...inputs[0], files: [['', 'b'.repeat(64)]] }] }, /inputs\[0\]/],
    ['a file without a digest', { inputs: [{ ...inputs[0], files: [['a.js', 'nope']] }] }, /inputs\[0\]/],
  ])('rejects %s', (_, change, message) => expect(() => validateReviewEventBody('scope', { ...body, ...change })).toThrow(message));
});
