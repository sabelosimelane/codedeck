import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { checkedEstimate } from '../../shared/staffing-estimate.mjs';
import { projectReuseRecords, projectStaffingRecords, RECORD_STATES, validateRecordIdentity } from './adaptive-visibility.js';

export const BOARD_RECORD_KIND = 'board_visibility';
const ENDED = new Set(['complete', 'stopped', 'error']);

const line = value => typeof value === 'string' && value.trim() !== '' && value.length <= 1000 && !/[\x00-\x1f\x7f]/.test(value);
const integer = value => Number.isSafeInteger(value);
const count = value => integer(value) && value >= 0;
const nullable = guard => value => value === null || guard(value);
const oneOf = (...values) => value => values.includes(value);
const fields = {
  kind:oneOf('decision','hypothesis','proof'), state:line, round:value => count(value) && value > 0, subject:line,
  decisionId:line, requester:line, action:line, code:line, pieceId:nullable(line),
  memberId:nullable(line), withoutMs:nullable(count), withMs:nullable(count), gainMs:nullable(integer),
  addedAgentMs:nullable(count), estimate:nullable(value => {
    const canonical = checkedEstimate(value, (ok, field) => {
      if (!ok) throw new Error('Invalid staffing ' + field);
    });
    return isDeepStrictEqual(value, canonical);
  }), result:nullable(line), elapsedMs:nullable(count),
  symptoms:value => Array.isArray(value) && value.every(line), predictedCause:nullable(line),
  reason:nullable(line), stopLagMs:nullable(count), reused:value => typeof value === 'boolean',
  missing:value => Array.isArray(value) && value.length === 1 && Object.keys(value[0] ?? {}).length === 1
    && ['staffing','reuse'].includes(value[0].field),
};

const staffingFields = ['round','decisionId','requester','action','code','pieceId','memberId',
  'withoutMs','withMs','gainMs','addedAgentMs','estimate','result','elapsedMs'];
const reuseFields = ['round','subject'];
const identityFields = ['id','seq','createdAt','kind','state'];

function recordFields(record) {
  if (record.id.startsWith('staffing:') && record.kind === 'decision') return staffingFields;
  if (record.id.startsWith('gap:') && record.kind === 'proof' && record.state === 'blocked') return ['missing'];
  if (record.id.startsWith('reuse:')) {
    // The payload fields distinguish the three hypothesis entries: proposal, evidence and state.
    if (record.kind === 'hypothesis') return [...reuseFields,'memberId',
      ...(Object.hasOwn(record,'reason') ? ['reason'] : Object.hasOwn(record,'symptoms') ? ['symptoms','predictedCause'] : [])];
    if (record.kind === 'decision') return [...reuseFields,'memberId','reason',
      ...(record.state === 'stop_requested' ? [] : ['stopLagMs'])];
    if (record.kind === 'proof') return [...reuseFields,'reused'];
  }
  throw new Error('Board record ' + record.id + ': invalid source or kind');
}

function checked(record) {
  const identity = validateRecordIdentity(record);
  if (!identity.ok) throw new Error('Board record: invalid ' + identity.field);
  const fail = field => { throw new Error('Board record ' + record.id + ': invalid ' + field); };
  if (!Object.hasOwn(RECORD_STATES,record.kind) || !RECORD_STATES[record.kind].includes(record.state)) fail('state');
  const required = recordFields(record);
  for (const key of required) {
    if (!Object.hasOwn(record,key) || !fields[key](record[key])) fail(key);
  }
  for (const key of Object.keys(record)) {
    if (!identityFields.includes(key) && !required.includes(key)) fail(key);
  }
  return record;
}

/** The sequence is assigned at import, in the same journal as the workflow events. */
export function createBoardRecords({db,runStore,staffing,reuse,now = () => new Date().toISOString(),
  warn = message => console.warn(message),intervalMs = 10_000}) {
  const list = db.prepare('SELECT seq,body FROM quality_events WHERE run_id = ? AND kind = ? ORDER BY seq');
  const existing = db.prepare('SELECT body FROM quality_events WHERE run_id = ? AND dedupe_key = ?');
  const snapshot = db.prepare('SELECT id FROM quality_snapshots WHERE run_id = ? ORDER BY ordinal DESC LIMIT 1');
  const highest = db.prepare('SELECT COALESCE(MAX(seq),0) FROM quality_events WHERE run_id = ?').pluck();
  const insert = db.prepare(`INSERT INTO quality_events (id,run_id,snapshot_id,seq,kind,actor,dedupe_key,body,created_at)
    VALUES (?,?,?,?,?,'server',?,?,?)`);
  const objectives = runStore.quality.objectives;
  const outages = new Map();
  const cursors = new Map();
  // Ended runs that were read to the end, at the revision they were read at.
  const settled = new Map();
  let timer;
  let running;
  let stopped = false;

  function read(runId) {
    return list.all(runId,BOARD_RECORD_KIND).map(({seq,body}) => {
      const payload = JSON.parse(body);
      if (payload?.version !== 1 || Object.keys(payload).length !== 2) throw new Error('Board record: invalid version for ' + runId);
      const record = checked(payload.record);
      return {...record,seq};
    });
  }

  const save = db.transaction((runId,records) => {
    if (records.length === 0) return;
    const target = snapshot.get(runId);
    if (!target) throw new Error('Board records: missing snapshot for ' + runId);
    let seq = highest.get(runId);
    for (const record of records) {
      const body = {version:1,record:checked(record)};
      const key = 'board-visibility:' + record.id;
      const known = existing.get(runId,key);
      if (known) {
        if (!isDeepStrictEqual(JSON.parse(known.body),body)) throw new Error('Board record changed: ' + record.id);
      } else insert.run(randomUUID(),runId,target.id,++seq,BOARD_RECORD_KIND,key,JSON.stringify(body),now());
    }
  });

  async function collect(runId,feed,source,project) {
    const key = runId + ':' + feed;
    let afterSeq = cursors.get(key) ?? 0;
    const rows = [];
    try {
      let page;
      do {
        page = await source({workflowRunId:runId,afterSeq,size:100});
        if (stopped) return false;
        if (page.afterSeq !== afterSeq || page.throughSeq !== (page.data.at(-1)?.seq ?? afterSeq)
          || (page.hasMore && page.throughSeq <= afterSeq)) throw new Error('Invalid ' + feed + ' cursor');
        afterSeq = page.throughSeq;
        rows.push(...page.data);
      } while (page.hasMore);
    } catch {
      if (stopped) return false;
      warn('Board ' + feed + ' read failed for ' + runId);
      if (!outages.has(key)) {
        save(runId,[{id:'gap:'+randomUUID(),seq:1,kind:'proof',state:'blocked',createdAt:now(),missing:[{field:feed}]}]);
        outages.set(key,true);
      }
      return false;
    }
    // The adapter validates each page. Replay from zero restores the cursor without a second checkpoint.
    if (rows.length) save(runId,project(rows, feed === 'reuse' ? read(runId) : []));
    cursors.set(key,afterSeq);
    outages.delete(key);
    return true;
  }

  async function sync() {
    for (const id of objectives.runIds()) {
      if (stopped) return;
      const run = runStore.get(id);
      if (!run?.definition?.adaptive) continue;
      if (settled.has(id) && run.updatedAt === settled.get(id)) continue;
      const [staffingOk, reuseOk] = await Promise.all([
        collect(id,'staffing',staffing,projectStaffingRecords),
        collect(id,'reuse',reuse,projectReuseRecords),
      ]);
      if (stopped) return;
      const current = runStore.get(id);
      if (staffingOk && reuseOk && ENDED.has(run.status) && run.updatedAt !== undefined
        && current && ENDED.has(current.status) && current.updatedAt === run.updatedAt) {
        settled.set(id, run.updatedAt);
      } else {
        settled.delete(id);
      }
    }
  }

  function tick() {
    if (!running && !stopped) running = sync().finally(() => { running = undefined; });
    return running;
  }

  return {
    read,tick,
    start() {
      if (timer) return;
      const poll = () => tick()?.catch(error => warn('Board visibility poll failed: ' + error.message));
      timer = setInterval(poll,intervalMs);
      timer.unref?.();
      poll();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
