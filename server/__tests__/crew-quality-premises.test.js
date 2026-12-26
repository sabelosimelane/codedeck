import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import Database from 'better-sqlite3';
import { createNoteStore } from '../pipelines/note-store.js';
import { createCrewSettings } from '../crew-settings.js';
import { createCrewSettingsRouter } from '../routes/crew-settings.js';

const url = '/api/crew-performance/quality';
const crewRunId = '11111111-1111-4111-8111-111111111111';
const workflowRunId = '22222222-2222-4222-8222-222222222222';
const agentId = '33333333-3333-4333-8333-333333333333';
const teamId = '44444444-4444-4444-8444-444444444444';
const when = n => new Date(1_700_000_000_000 + n * 1000).toISOString();
const original = {
  crewRunId, workflowRunId, round: 1, stepIndex: 0, attempt: 1, pieceId: 'P1',
  provider: 'codex', model: 'dev1', effort: 'high', memberId: 'm1',
  source: 'work', paths: ['src/app.js'], status: 'merged', createdAt: when(1), mergedAt: when(2),
  effortMs: 600, originalPieceIds: [], followUp: false,
};
const second = { ...original, pieceId: 'P2', memberId: 'm2', paths: ['src/run.js'] };
const repair = { ...original, pieceId: 'P3', source: 'internal', attempt: 2, memberId: 'm3', effortMs: 300,
  createdAt: when(4), mergedAt: when(6), originalPieceIds: ['P1'] };
const assignment = { stepIndex: 0, attempt: 1, agentId, agentRevision: 1, teamId, teamRevision: 2, role: 'Developer' };
const build = { kind: 'node', name: 'Develop', role: 'Developer', prompt: 'Build', agent: {
  id: agentId, name: 'New name', assignment: { agentRevision: 2 }, launchCommand: 'codedeck-crew run --profile pair',
} };
const verify = { kind: 'node', name: 'Verify', role: 'Tester', prompt: 'Check', repeat: { mode: 'loop_back', toStepIndex: 0 } };
const attempts = [assignment, { ...assignment, attempt: 2, agentRevision: 2, teamRevision: 3 }];
let db, notes, now;
beforeEach(() => {
  db = new Database(':memory:');
  now = 8;
  notes = createNoteStore(db, { now: () => when(now) });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { db.close(); vi.restoreAllMocks(); });
function note(content, stepIndex = 1, attempt = 1) {
  notes.add({ runId: workflowRunId, stepIndex, stepName: stepIndex ? 'Verify' : 'Develop', attempt,
    pass: 1, status: 'written', summary: 'private notes', content });
}
function bridge(data = [original, second, repair], run = { id: workflowRunId, definition: { steps: [build, verify] } }, journal = attempts) {
  const execFile = vi.fn((exe, args, options, done) => {
    done(null, JSON.stringify({ asOf: when(50), data }), '');
    return { stdin: { on() {}, end() {} } };
  });
  const service = createCrewSettings({execFile});
  const pipelineRunStore = { get: () => run, participation: () => ({ teamId, teamName: 'Later', teamRevision: 3, attempts: journal }) };
  const api = supertest(express().use(createCrewSettingsRouter({service, pipelineRunStore, pipelineNoteStore: notes})));
  return { api, execFile, service };
}
it('charges both kinds to the original member and pinned assignment, once per original, never to a repairer', async () => {
  note('REPAIR 1 AC-1 | src/app.js:3 | private notes');
  const {api, execFile} = bridge();
  const {body} = await api.get(url).query({workflowRunId}).expect(200);
  expect(execFile.mock.calls[0][1][1]).toBe('quality');
  expect(body).toMatchObject({workflowRunId, crewRunId: null,
    summary: {originals: 2, affected: 1, internal: 1, verifier: 1, unlinked: 0, measured: 1, repairMs: 300},
    page: {totalElements: 2}});
  for (const row of body.data) expect(row).toMatchObject({internal: 1, verifier: 1,
    origin: {pieceId: 'P1', memberId: 'm1', model: 'dev1', agentId, agentRevision: 1, agentName: null, teamId, teamRevision: 2, teamName: null}});
  expect(body.data.find(r => r.source === 'verifier')).toMatchObject({ match: 'path', reference: 'AC-1', stepIndex: 1, effortMs: null });
  expect(body.data.find(r => r.source === 'internal')).toMatchObject({ match: 'explicit', reference: 'P3', attempt: 2, effortMs: 300 });
  expect(JSON.stringify(body)).not.toMatch(/private notes|src\/app/);
  const work = await api.get(url).query({crewRunId, source:'work'}).expect(200);
  expect(work.body.data.find(r => r.reference === 'P2')).toMatchObject({source:'work', internal:0, verifier:0, match:'original'});
});
it('does not multiply a multi-origin repair, follows chains and keeps an unmeasured open repair', async () => {
  const {api} = bridge([original, second, {...repair, originalPieceIds: ['P1','P2']},
    {...repair, pieceId:'P4', createdAt:when(7), originalPieceIds:['P3'], status:'open', mergedAt:null, effortMs:null}]);
  const {body} = await api.get(url).query({workflowRunId}).expect(200);
  expect(body.summary).toMatchObject({affected:2, internal:2, repairMs:300, measured:1, unlinked:0});
  expect(body.data).toHaveLength(4);
  expect(body.data.every(x=>x.internal === 2)).toBe(true);
});
it('path matches cannot cross time or silently choose from two authors, explicit verifier evidence wins', async () => {
  note('REPAIR 1 A | src/app.js | issue\nREPAIR 1 B | src/run.js | issue\nREPAIR 1 C | src/app.js | issue\nREPAIR_ORIGIN 1 C '+crewRunId+'/P1');
  const {api} = bridge([original, {...second, paths:original.paths}, {...second, pieceId:'P7', mergedAt:when(9)},
    {...repair, originalPieceIds:[]}, {...second, pieceId:'P8', followUp:true}]);
  const {body} = await api.get(url).query({workflowRunId}).expect(200);
  expect(body.summary).toMatchObject({originals:3, affected:1, unlinked:3, verifier:3});
  const by = ref => body.data.find(r=>r.reference === ref);
  expect(by('A')).toMatchObject({match:'ambiguous', origin:null});
  expect(by('P3')).toMatchObject({match:'ambiguous', origin:null});
  expect(by('B')).toMatchObject({match:'unknown', origin:null});
  expect(by('C')).toMatchObject({match:'explicit', origin:{pieceId:'P1'}});
});
it('keeps an unknown or future explicit target unlinked even if another path matches', async () => {
  note('REPAIR 1 A | src/app.js | defect\nREPAIR_ORIGIN 1 A '+teamId+'/P1');
  const {body} = await bridge([original, {...repair, originalPieceIds:['P7']}, {...second, pieceId:'P7',mergedAt:when(5)}]).api.get(url).query({workflowRunId}).expect(200);
  expect(body.summary).toMatchObject({affected:0, unlinked:2});
});
it('includes only repairs attributable to the requested Crew when another Crew owns a matching path', async () => {
  note('REPAIR 1 AC | src/app.js | defect');
  const {api,execFile} = bridge([original]);
  execFile.mockImplementationOnce((exe,args,opt,done)=>{
    done(null, JSON.stringify({asOf:when(50),data:[original]}),'');return {stdin:{on(){},end(){}}};
  }).mockImplementation((exe,args,opt,done)=>{
    done(null, JSON.stringify({asOf:when(50),data:[original,{...original,crewRunId:teamId}]}),'');return {stdin:{on(){},end(){}}};
  });
  const {body} = await api.get(url).query({crewRunId}).expect(200);
  expect(body.summary).toMatchObject({originals:1, affected:0, verifier:0});
});
it('keeps legacy work separate and handles a missing journal without inventing a team', async () => {
  const legacy = {...original,workflowRunId:null,attempt:null,stepIndex:null,model:null,provider:null,effort:null};
  const {api} = bridge([legacy,{...legacy,pieceId:'P2',createdAt:when(3),mergedAt:when(4),source:'internal'}],null,[]);
  const {body} = await api.get(url).query({crewRunId}).expect(200);
  expect(body.data[0]).toMatchObject({match:'path',origin:{agentId:null,teamId:null,memberId:'m1'}});
});
it('attributes an individual workflow to the sole documented developer before the request, never a later retry', async () => {
  const dev = {...build,agent:{...build.agent,launchCommand:'codex',assignment:{agentRevision:1}}};
  now=2; note('Built',0);
  now=3; note('REPAIR 1 F | src/app.js | defect');
  now=4; note('Fixed',0,2);
  const {api} = bridge([],{id:workflowRunId,definition:{steps:[dev,verify]}});
  const {body} = await api.get(url).query({workflowRunId}).expect(200);
  expect(body.data[0]).toMatchObject({match:'assignment',origin:{crewRunId:null,agentId,agentRevision:1,teamId,teamRevision:2,memberId:null}});
});
it('keeps a documented individual assignment when a later attempt switches to Crew', async () => {
  now = 2;
  note('Built', 0);
  now = 3;
  note('REPAIR 1 F | src/app.js | defect');
  const later = { ...original, attempt: 2, createdAt: when(4), mergedAt: when(5) };
  const { api } = bridge([later], undefined, [{ ...assignment, provider: 'codex' }, attempts[1]]);
  const { body } = await api.get(url).query({ workflowRunId }).expect(200);
  expect(body.data[0]).toMatchObject({ match: 'assignment',
    origin: { crewRunId: null, agentId, agentRevision: 1, teamId, teamRevision: 2, agentName: null } });
  expect(body.summary.affected).toBe(0);
  const unresolved = await bridge([]).api.get(url).query({ workflowRunId }).expect(200);
  expect(unresolved.body.data[0].origin).toBeNull();
});
it('reports only the common assignment across prior attempts and never guesses a revision', async () => {
  now = 1;
  note('Built', 0);
  now = 2;
  note('Updated', 0, 2);
  now = 3;
  note('REPAIR 1 A | src/app.js | defect');
  const first = { ...assignment, provider: 'codex' };
  const next = { ...first, attempt: 2 };
  const query = journal => bridge([], undefined, journal).api.get(url).query({ workflowRunId }).expect(200);
  const { body } = await query([first, next]);
  expect(body.data[0]).toMatchObject({ match: 'assignment',
    origin: { attempt: null, stepIndex: 0, agentId, agentRevision: 1, teamId, teamRevision: 2 } });
  expect(body.summary).toMatchObject({ unlinked: 0, originals: 0, verifier: 1 });
  for (const change of [{agentRevision: 2}, {agentId: teamId}, {teamRevision: 3}, {teamId: agentId}]) {
    const result = await query([first, { ...next, ...change }]);
    expect(result.body.data[0]).toMatchObject({ match: 'ambiguous', origin: null });
  }
  expect((await query([first])).body.data[0].origin).toBeNull();
});
it('paginates stable distinct links, keeps totals global, and filters without losing other counts',async()=>{
  note('REPAIR 1 AC | src/app.js | bad');
  const {api} = bridge();
  const pages = await Promise.all([0,1,0].map(page=>api.get(url).query({workflowRunId,page,size:1,sort:'id,asc'}).expect(200)));
  expect(pages[0].body).toEqual(pages[2].body);
  expect(pages[0].body.data[0].id).not.toBe(pages[1].body.data[0].id);
  const {body} = await api.get(url).query({workflowRunId,source:'verifier',size:100}).expect(200);
  expect(body.data).toHaveLength(1);
  expect(body.summary.internal).toBe(1);
  expect((await bridge([]).api.get(url).query({workflowRunId,page:100000}).expect(200)).body.data).toEqual([]);
});
it.each([{}, {crewRunId,workflowRunId},{crewRunId:''},{workflowRunId:'bad'}, {crewRunId,size:0},{crewRunId,size:101},{crewRunId,page:-1},{crewRunId,page:100001},{crewRunId,sort:'unknown,desc'},{crewRunId,source:'<script>'},{crewRunId,extra:'1 OR 1=1'},{crewRunId,source:['internal','work']}])('rejects invalid filters with traced problems %j',async query=>{
  const {api,execFile}=bridge();
  const res=await api.get(url).query(query).expect(400);
  expect(res.body).toMatchObject({status:400,traceId:res.headers['x-trace-id'],errors:expect.any(Array)});
  expect(res.text).not.toContain('<script>');
  expect(execFile).not.toHaveBeenCalled();
});
it('handles missing routes, invalid bodies, disallowed writes and mismatched command responses',async()=>{
  const {api}=bridge([{...original,workflowRunId:teamId}]);
  expect((await api.get(url+'/missing').expect(404)).body.traceId).toBeTruthy();
  await api.post(url).expect(405);
  await api.get(url).query({workflowRunId}).send('{').expect(400);
  await api.get(url).query({workflowRunId}).expect(500);
});

it('validates every command field, filter and response field and strips unexpected private details',async()=>{
  const { validateCrewQualityPage, validateQualitySnapshot } = await import('../../shared/crew-quality.mjs');
  const {body} = await bridge().api.get(url).query({workflowRunId}).expect(200);
  const snapshot = {asOf:when(50),data:[original]};
  for(const field of Object.keys(original)) {
    expect(()=>validateQualitySnapshot({...snapshot,data:[{...original,[field]:undefined}]}),field).toThrow();
  }
  for (const [key,value] of Object.entries({status:'bad',source:'bad',paths:['../bad'],round:0,pieceId:'bad',originalPieceIds:['P0'],effortMs:-1,mergedAt:null,provider:'unknown',stepIndex:33,memberId:'m0'})) {
    expect(()=>validateQualitySnapshot({...snapshot,data:[{...original,[key]:value}]}),key).toThrow();
  }
  for (const obj of [body,body.page,body.summary,body.data[0],body.data[0].origin]) {
    for(const key of Object.keys(obj)){
      const prior=obj[key]; delete obj[key];
      expect(()=>validateCrewQualityPage(body),key).toThrow();
      obj[key]=prior;
    }
  }
  const projected = validateCrewQualityPage({...body, private:'redact',data:body.data.map(row=>({...row,private:'redact',origin:{...row.origin,private:'redact'}}))});
  expect(JSON.stringify(projected)).not.toContain('redact');
  for(const input of [{},null,{crewRunId,workflowRunId},{workflowRunId:null,crewRunId:'bad'},{crewRunId:null,workflowRunId:'bad'}]){
    await expect(bridge().service.quality(input)).rejects.toThrow();
  }
});
