import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import express from 'express';
import { createBoardRecords } from '../pipelines/board-records.js';
import { createObjectiveProjection } from '../pipelines/objective-projection.js';
import { createObjectivesRouter } from '../routes/objectives.js';
import { createRunStore } from '../pipelines/run-store.js';

const date = '2026-12-27T19:00:00.000Z';
const boardId = randomUUID();
const runId = randomUUID();
const objectiveId = runId;
const resources = [];
afterEach(async () => {
  for (const {server,db} of resources.splice(0)) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
});
const staffingRow = seq => ({
  boardId, workflowRunId:runId, stepIndex:0, attempt:1,
  seq, at:date, round:1, phase:'decided', decisionId:'D1', requester:'m1',
  action:'recruit', code:'gain', config:'focused', pieceId:'P80', memberId:'m2',
  withoutMs:100, withMs:70, gainMs:30, addedAgentMs:20, result:null, elapsedMs:null,
  estimate:{basis:{kind:'judgement',evidence:'Independent paths'},work:[{piece:'P80',ms:100}],
    startupMs:2,briefingMs:3,integrationMs:4,verificationMs:5,exclusive:[],output:'Pass the test',stop:'At a conflict'},
});
const reuseRow = (seq,kind,subject,body,actor = 'm1') => ({
  boardId, workflowRunId:runId, stepIndex:0, attempt:1, seq, at:date, round:1, kind, subject, body, actor,
});
const page = (afterSeq, data = [], hasMore = false) => ({
  afterSeq, data, hasMore, throughSeq:data.at(-1)?.seq ?? afterSeq, asOf:date,
});
async function stage(sources, adaptive = true, runFields = {}) {
  const db = new Database(':memory:');
  const runs = createRunStore(db,{interruptOnStart:false,now:()=>date});
  const run = {id:runId, definition:adaptive ? {adaptive:{intent:'deliver'}} : {}, purpose:'work', ...runFields};
  const baseline = {id:randomUUID(),seq:1,kind:'objective',createdAt:date,body:{objectiveId,relation:'scope'}};
  const snapshotId = randomUUID();
  // A snapshot and its immutable journal entries share a sequence with projected board rows.
  db.pragma('foreign_keys = OFF');
  db.prepare('INSERT INTO quality_snapshots (id,run_id,ordinal,digest,body,created_at) VALUES (?,?,?,?,?,?)')
    .run(snapshotId,runId,1,'a'.repeat(64),'{}',date);
  db.prepare('INSERT INTO quality_events (id,run_id,snapshot_id,seq,kind,actor,dedupe_key,body,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(baseline.id,runId,snapshotId,baseline.seq,baseline.kind,'server','fixture','{}',date);
  const runStore = {
    ...runs,get:id => id === runId ? run : null,
    quality:{...runs.quality,listEvents:()=>[],objectives:{appendAcceptance:()=>{},runIds:()=>[runId],read:()=>({objectiveId,records:[baseline]})}},
  };
  const boardRecords = createBoardRecords({db,runStore,...sources,now:()=>date, warn:()=>{}});
  const projection = createObjectiveProjection({runStore,boardRecords,requestStore:{listObjectiveIntake:()=>[]},links:{active:()=>[]},readRunClock:()=>{}});
  const app = express();
  app.use(createObjectivesRouter({runStore,projection}));
  const server = await new Promise(resolve => {
    const http = app.listen(0,'127.0.0.1',() => resolve(http));
  });
  resources.push({server,db});
  const records = async (query = '') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pipelines/runs/${runId}/adaptive/records${query}`);
    expect(response.status).toBe(200);
    return response.json();
  };
  return {boardRecords,records,runStore,db,run};
}

describe('adaptive board records over HTTP', () => {
  it('uses the board reader lifecycle and projection in the application entry point', () => {
    const entry = readFileSync(new URL('../index.js',import.meta.url),'utf8');
    expect(entry).toMatch(/const boardRecords = createBoardRecords\(/);
    const reads = entry.match(/staffing: query => (\w+)\.staffing\(query\),\s*reuse: query => (\w+)\.reuse\(query\)/);
    expect(reads?.[1]).toBeTruthy();
    expect(reads?.[2]).toBe(reads[1]);
    expect(entry).toContain('boardRecords.start()');
    expect(entry).toContain('boardRecords.stop()');
    expect(entry).toMatch(/createObjectiveProjection\(\{[^}]*boardRecords/);
  });

  it('publishes paged staffing, a hypothesis and stop records without changing a pinned page', async () => {
    const probe = {file:'test.js',name:'wait for the first save'};
    const staffing = vi.fn(async query => {
      const {afterSeq} = query;
      return page(afterSeq,afterSeq ? [] : [staffingRow(1)],!afterSeq);
    });
    const reuse = async query => page(query.afterSeq,query.afterSeq ? [] : [
      reuseRow(1,'hypothesis','H1',{pieceId:'P80',hypothesis:{
        symptoms:['T7'], cause:{key:'duplicate-save',claim:'A second save races the first'},
        prediction:'Two results are emitted', probe, control:{...probe,name:'Only one save'},
        falsifier:'Only one result is emitted', stop:'Both calls return', purpose:'cause',
        paths:['test.js'], separate:null,
      }}),
      reuseRow(2,'stop_requested','S1',{memberId:'m2',turn:1,pieceId:'P80',generation:1,hypothesisId:'H1',by:'H2'}),
      reuseRow(3,'stop_confirmed','S1',{via:'turn_ended',elapsedMs:25,tailTokens:null},'service'),
      reuseRow(4,'check_use','C1',{how:'attached',changed:[],comparison:null}),
      reuseRow(5,'evidence','E1',{evidence:{
        hypothesis:'H1',relation:'contradicts',explains:['T7'],paths:['test.js'],
        basis:{kind:'contrast',failing:'C1',control:'C2'},observation:'Only one result was emitted',
      },digest:'b'.repeat(64),ok:true,reason:'contrast'}),
    ]);
    const {records,boardRecords,runStore,db} = await stage({staffing,reuse});
    const before = await records('?size=1');
    expect(before.page.totalElements).toBe(1);
    await boardRecords.tick();
    expect(staffing.mock.calls.map(([query])=>query.afterSeq)).toEqual([0,1]);
    const after = await records();
    expect(after.data.map(({seq})=>seq)).toEqual([1,2,3,4,5,6,7]);
    expect(after.data).toEqual(expect.arrayContaining([
      expect.objectContaining({kind:'decision',state:'recruit',gainMs:30,estimate:staffingRow(1).estimate}),
      expect.objectContaining({kind:'hypothesis',predictedCause:'A second save races the first'}),
      expect.objectContaining({state:'stop_confirmed',memberId:'m2',stopLagMs:25}),
      expect.objectContaining({subject:'C1',kind:'proof',state:'blocked',reused:false}),
      expect.objectContaining({subject:'E1',kind:'hypothesis',state:'open',reason:'contrast'}),
    ]));
    expect(await records(`?size=1&throughSeq=${before.throughSeq}`)).toEqual(before);
    const restarted = createBoardRecords({db,runStore,staffing,reuse,now:()=>date,warn:()=>{}});
    await restarted.tick();
    expect(await records()).toEqual(after);
  });

  it('serves journal rows while a read waits, then exposes only a sanitized gap when it fails', async () => {
    const pending = Promise.withResolvers();
    const {records,boardRecords} = await stage({staffing:()=>pending.promise,reuse:async ({afterSeq})=>page(afterSeq)});
    const tick = boardRecords.tick();
    expect((await records()).data).toHaveLength(1);
    pending.reject(new Error('private adapter detail'));
    await tick;
    const body = await records();
    expect(body.data).toEqual(expect.arrayContaining([expect.objectContaining({kind:'proof',state:'blocked',missing:[{field:'staffing'}]})]));
    expect(JSON.stringify(body)).not.toContain('private adapter detail');
  });

  it('leaves a saved ordinary objective alone', async () => {
    const staffing = vi.fn();
    const {records,boardRecords} = await stage({staffing,reuse:vi.fn()},false);
    await boardRecords.tick();
    expect(staffing).not.toHaveBeenCalled();
    expect((await records()).data).toHaveLength(1);
  });

  it('skips ended runs after a clean read and resumes polling if the run updates', async () => {
    let failOnce = true;
    const staffing = vi.fn(async ({afterSeq}) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('temporary outage');
      }
      return page(afterSeq);
    });
    const reuse = vi.fn(async ({afterSeq}) => page(afterSeq));
    const {boardRecords,run} = await stage({staffing,reuse}, true, {status:'stopped', updatedAt:date});

    // First tick fails on staffing — run must NOT settle yet.
    await boardRecords.tick();
    expect(staffing).toHaveBeenCalledTimes(1);
    expect(reuse).toHaveBeenCalledTimes(1);

    // Second tick succeeds cleanly — run is now settled.
    await boardRecords.tick();
    expect(staffing).toHaveBeenCalledTimes(2);
    expect(reuse).toHaveBeenCalledTimes(2);

    // Third tick skips the settled ended run completely.
    await boardRecords.tick();
    expect(staffing).toHaveBeenCalledTimes(2);
    expect(reuse).toHaveBeenCalledTimes(2);

    // Resuming the run changes status and updatedAt — polling resumes.
    run.status = 'running';
    run.updatedAt = '2026-12-27T19:05:00.000Z';
    await boardRecords.tick();
    expect(staffing).toHaveBeenCalledTimes(3);
    expect(reuse).toHaveBeenCalledTimes(3);
  });
});
