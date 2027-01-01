import { describe, expect, it } from 'vitest';
import * as recovery from '../pipelines/adaptive-recovery.js';
import { repairObligations } from '../pipelines/verification-requests.js';

const attempt = 2;
const stepIndex = 1;
const run = {id:'workflow-one',purpose:'work',definition:{adaptive:{intent:'deliver'}}};
const objectiveId = 'objective-one';
const product = [
  'REPAIR 2 AC-1 | src/save.js | Duplicate records would be published',
  'REPAIR 2 AC-2 | src/list.js | Duplicate records reach export',
  'REPAIR_ALIAS 2 AC-2 AC-1',
  'PREMISE 2 AC-1 saved.once',
  'PREMISE 2 AC-2 saved.once',
  'PROBES 2 AC-1 | state | save and export | state changes at the last await',
  'CASES 2 AC-1 | Save only once | repeated save=fail; replay before export=fail; first save=pass',
].join('\n');
const testOnly = 'REPAIR 2 AC-3 | test/save.test.js | Fixture is stale\nIMPACT 2 AC-3 test';
const infrastructure = 'REPAIR 2 AC-4 | Check unavailable | Fixture service unavailable\nREPAIR_CAUSE 2 AC-4 infrastructure | fixture service is offline';
const content = [product,testOnly,infrastructure].join('\n');
const checksOf = note => repairObligations(note,{stepIndex,attempt,stepName:'Verify',candidateDigest:null});
const prior = {episode:2,used:2,failed:[{stage:'repair',approach:'retry the write'}]};
const previous = {prior,risk:'A second publish charges the customer',cases:[
  {name:' repeated SAVE ',outcome:'pass'},
  {name:'first save after renewal',outcome:'pass'},
]};
const input = note => ({
  run, objectiveId, stepIndex, attempt, content:note, checks:checksOf(note),
  issueIds:new Map([['AC-1','issue-1'],['AC-3','issue-3'],['AC-4','issue-4']]),
  prior:new Map([['saved.once',previous]]),
});

describe('adaptive recovery handoff', () => {
  it('links aliased checks, root issue, original risk, current probes and earlier attempt history', () => {
    const line = recovery.recoveryLine(input(content));
    expect(line).toMatch(/^\nREPAIR_RECOVERY /);
    expect(JSON.parse(line.trimStart().slice('REPAIR_RECOVERY '.length))).toEqual({
      version:1,workflowRunId:run.id,objectiveId,stepIndex,attempt,verified:[],
      rules:[{key:'saved.once',checkIds:['AC-1','AC-2'],issueIds:['issue-1'],
        risk:'A second publish charges the customer',
        cases:[{name:'repeated save',outcome:'fail'},{name:'replay before export',outcome:'fail'},{name:'first save',outcome:'pass'},{name:'first save after renewal',outcome:'pass'}],prior}],
    });
  });

  it('only forwards current passing, unfenced holdouts of rules no longer failing', () => {
    const note = [product,
      'HOLDOUT 1 older.rule | old case | pass',
      'HOLDOUT 2 saved.once | other case | pass',
      'HOLDOUT 2 resolved.rule | valid neighbour | pass',
      'HOLDOUT 2 failed.rule | broken neighbour | fail',
      '```log','HOLDOUT 2 ignored.rule | sample case | pass','```',
    ].join('\n');
    expect(JSON.parse(recovery.recoveryLine(input(note)).trimStart().slice('REPAIR_RECOVERY '.length)).verified).toEqual(['resolved.rule']);
    const passing = input('HOLDOUT 2 resolved.rule | valid neighbour | pass');
    expect(JSON.parse(recovery.recoveryLine(passing).trimStart().slice('REPAIR_RECOVERY '.length))).toMatchObject({
      rules:[],verified:['resolved.rule'],
    });
  });

  it('shortens long descriptions, including one carried from an earlier run, and changes nothing else', () => {
    const risk='A second publish charges the customer '.repeat(10).trim();
    const source=input(content);
    source.prior=new Map([['saved.once',{...previous,risk}]]);
    const line=recovery.recoveryLine(source);
    const parsed=text=>JSON.parse(text.slice('\nREPAIR_RECOVERY '.length));
    expect(parsed(line).rules[0].risk).toBe(risk);
    const short=recovery.shortenRisks(line);
    expect(short).toMatch(/^\nREPAIR_RECOVERY /);
    const full=parsed(line);
    expect(parsed(short)).toEqual({...full,rules:full.rules.map(rule=>({...rule,risk:risk.slice(0,119)+'…'}))});
  });

  it('keeps a description that is already short or absent, and never splits a character', () => {
    const line=risk=>'\nREPAIR_RECOVERY '+JSON.stringify({version:1,rules:[{key:'saved.once',risk}],verified:[]});
    for (const risk of [null,'Short','x'.repeat(120)]) expect(recovery.shortenRisks(line(risk))).toBe(line(risk));
    expect(recovery.shortenRisks(line('x'.repeat(118)+'😀'.repeat(5)))).toBe(line('x'.repeat(118)+'…'));
  });

  it('omits the line for maintenance alone and for a saved non-adaptive run', () => {
    expect(recovery.recoveryLine(input(testOnly))).toBe('');
    expect(recovery.recoveryLine({...input(product),run:{...run,definition:{}}})).toBe('');
  });
});

describe('adaptive repair stop precedence', () => {
  it('defers run-wide progress stops only for findings all bounded by product rules', () => {
    expect(recovery.bounded({adaptive:true,content:product,attempt})).toBe(true);
    expect(recovery.bounded({adaptive:true,content,attempt})).toBe(false);
    expect(recovery.bounded({adaptive:true,content:testOnly,attempt})).toBe(false);
    expect(recovery.bounded({adaptive:true,content:'Clean pass',attempt})).toBe(false);
    expect(recovery.bounded({adaptive:false,content:product,attempt})).toBe(false);
  });

  it('keeps unclassified legacy repairs outside the adaptive ledger', () => {
    const unclassified = 'REPAIR 2 AC-1 | src/save.js | Duplicate records would be published';
    expect(recovery.bounded({adaptive:true,content:unclassified,attempt})).toBe(false);
    expect(recovery.bounded({adaptive:false,content:product,attempt})).toBe(false);
    expect(recovery.bounded({adaptive:true,content:product,attempt})).toBe(true);
  });
});

describe('recovery history across objective runs', () => {
  const row = (kind, body, boardId = 'board-one', subject = 'R1') => ({body:{boardId,subject,kind,body}});
  const chain = (key, episode = 1) => row('repair_chain',{key,episode,risk:null,used:0,priorFailed:[]});
  const attemptRow = (n, stage) => row('repair_attempt',{n,stage});
  const result = (n, outcome) => row('repair_outcome',{n,result:outcome});

  it('carries the diagnosis of the next dispatched stage without rewriting the first failure', () => {
    const history = recovery.earlierRecovery([
      chain('saved.once'),
      attemptRow(1,'repair'),
      result(1,'failed'),
      row('repair_diagnosis',{approach:'Fence writes using the live generation'}),
      attemptRow(2,'redesign'),
      result(2,'unable'),
      result(2,'unable'),
    ]);
    expect(history.get('saved.once')).toMatchObject({prior:{episode:1,used:2,failed:[
      {stage:'redesign',approach:'Fence writes using the live generation'},
    ]}});
  });

  it('reads separate board namespaces and opens a new episode after verified closure', () => {
    const history = recovery.earlierRecovery([
      chain('saved.once',2),
      attemptRow(1,'repair'),
      result(1,'merged'),
      row('repair_chain',{key:'list.once',episode:1,risk:null,used:0,priorFailed:[]},'board-two'),
      row('repair_outcome',{n:1,result:'verified'},'board-two'),
    ]);
    expect([...history]).toEqual([
      ['saved.once',{prior:{episode:2,used:1,failed:[]},risk:null,cases:[]}],
      ['list.once',{prior:{episode:2,used:0,failed:[]},risk:null,cases:[]}],
    ]);
  });

  it('keeps the diagnosis and one charge when a replacement takes over the same attempt', () => {
    const history = recovery.earlierRecovery([
      chain('saved.once'),attemptRow(1,'repair'),result(1,'failed'),
      attemptRow(2,'redesign'),row('repair_diagnosis',{approach:'Fence writes before publishing'}),
      row('repair_attempt',{n:2,stage:'redesign',assignee:'m2',replaces:'m1'}),
      result(2,'failed'),
    ]);
    expect(history.get('saved.once').prior).toEqual({episode:1,used:2,failed:[
      {stage:'redesign',approach:'Fence writes before publishing'},
    ]});
  });

  it('uses a recorded behavior alias to carry the same risk, controls and used attempts', () => {
    const history = recovery.earlierRecovery([
      row('repair_chain',{key:'saved.once',episode:1,risk:'Duplicate publish',used:1,priorFailed:[]}),
      row('repair_link',{type:'alias',value:'published.once'}),
      row('repair_example',{name:'original control',outcome:'pass'}),
    ]);
    expect(history.get('published.once')).toEqual({
      prior:{episode:1,used:1,failed:[]},risk:'Duplicate publish',
      cases:[{name:'original control',outcome:'pass'}],
    });
  });

});
