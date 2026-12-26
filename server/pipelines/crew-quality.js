import { validateCrewQualityPage } from '../../shared/crew-quality.mjs';
import { isDevelopmentStep } from '../../shared/pipeline-definitions.mjs';
import { isCrewLaunch } from '../crew-settings.js';
import { verifierRepairs } from './verifier-repairs.js';

const key = row => row.crewRunId + '/' + row.pieceId;
const unknown = { match: 'unknown', origins: [] };
const ambiguous = { match: 'ambiguous', origins: [] };

// Always look up the step's observed revision. A team or agent can change between
// the original submission, the verifier request and the eventual repair.
function observedAttempt(row, history) {
  return history?.attempts.find(a => a.stepIndex === row.stepIndex && a.attempt === row.attempt);
}

export function pinnedAssignment(row, history, run) {
  const recorded = observedAttempt(row, history);
  if (!recorded) return {agentId:null, agentRevision:null, agentName:null, teamId:null, teamRevision:null, teamName:null};
  const { agentId, agentRevision, teamId, teamRevision } = recorded;
  const agent = run?.definition.steps[row.stepIndex]?.agent;
  const agentName = agent?.id === agentId && agent.assignment?.agentRevision === agentRevision ? agent.name : null;
  const teamName = teamId !== null && history.teamId === teamId && history.teamRevision === teamRevision ? history.teamName : null;
  return { agentId, agentRevision, agentName, teamId, teamRevision, teamName };
}

function developmentNotes(run, stepIndex, notes) {
  const written = [];
  for (let offset = 0; ; offset += 100) {
    const page = notes.list(run.id, { stepIndex, offset, limit: 100, direction: 'asc' });
    for (const { status, createdAt, attempt } of page) {
      if (status === 'written') written.push({ createdAt, attempt });
    }
    if (page.length < 100) return written;
  }
}

function individualOrigin(context, notes, request) {
  const { run, history, development } = context;
  const stepIndex = run.definition.steps[request.stepIndex].repeat?.toStepIndex;
  const step = run.definition.steps[stepIndex];
  if (!step || !isDevelopmentStep(step)) return unknown;
  if (!development.has(stepIndex)) development.set(stepIndex, developmentNotes(run, stepIndex, notes));
  const attempts = new Set(development.get(stepIndex)
    .filter(item => Date.parse(item.createdAt) < Date.parse(request.createdAt))
    .map(item => item.attempt));
  if (!attempts.size) return unknown;

  // Retain only what every eligible handoff proves. Several attempts can
  // establish a single assignment without identifying the responsible pass.
  let common;
  for (const attempt of attempts) {
    const row = { stepIndex, attempt };
    const recorded = observedAttempt(row, history);
    if (!recorded) return unknown;
    const sameRevision = recorded.agentId === step.agent.id && recorded.agentRevision === step.agent.assignment?.agentRevision;
    if (!recorded.provider && (!sameRevision || isCrewLaunch(step.agent.launchCommand))) return unknown;
    if (common && ['agentId', 'agentRevision', 'teamId', 'teamRevision'].some(k => common[k] !== recorded[k])) {
      return ambiguous;
    }
    common = pinnedAssignment(row, history, run);
  }
  const origin = {
    ...common, workflowRunId: run.id, stepIndex, attempt: attempts.size === 1 ? [...attempts][0] : null,
    crewRunId: null, round: null, memberId: null, provider: null, model: null, effort: null, pieceId: null,
  };
  return { match: 'assignment', origins: [origin] };
}

// Resolve in time order. Only earlier merged originals are eligible. Repeated
// repairs of a repair inherit its roots, even if a different member fixed it.
function lineage(pieces, requests) {
  const byId = new Map(pieces.map(p => [key(p),p]));
  const resolved = new Map();
  const originals = pieces.filter(p => p.source === 'work' && !p.followUp && p.status === 'merged');
  function resolve(request) {
    const { createdAt, links, paths } = request;
    if (createdAt === null) return unknown;
    const before = p => p?.status === 'merged' && p.workflowRunId === request.workflowRunId
      && (p.workflowRunId !== null || p.crewRunId === request.crewRunId)
      && Date.parse(p.mergedAt) < Date.parse(createdAt);
    if (links.length) {
      const roots = new Map();
      for (const link of links) {
        const p = byId.get(link);
        if (!before(p)) return unknown;
        const prior = p.source === 'internal' ? resolved.get(link) : null;
        if (prior && !prior.origins.length) return prior;
        if (!prior && (p.source !== 'work' || p.followUp)) return unknown;
        for (const origin of prior ? prior.origins : [p]) roots.set(key(origin),origin);
      }
      return { match:'explicit', origins:[...roots.values()] };
    }
    const files = new Set(paths.filter(file => !file.endsWith('/')));
    const found = originals.filter(p => before(p) && p.paths.some(file => files.has(file)));
    if (found.length === 1) return { match:'path', origins:found };
    return found.length ? ambiguous : unknown;
  }
  requests.sort((a,b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
  for (const request of requests) resolved.set(request.id,resolve(request));
  return { originals, resolved };
}

// A board can be reused. For a board drill-down, compare against all the
// workflow's boards before filtering to avoid a false unique path match.
export async function qualityPage(query, service, store, notes) {
  const {crewRunId,workflowRunId,page,size,direction,source} = query;
  const scope = {crewRunId,workflowRunId};
  const snapshot = await service.quality(scope);
  const workflows = new Set(workflowRunId ? [workflowRunId] : snapshot.data.map(p=>p.workflowRunId).filter(Boolean));
  const pieces = crewRunId ? snapshot.data.filter(p=>p.workflowRunId === null) : [...snapshot.data];
  const contexts = new Map();
  const requests = [];
  for (const id of workflows) {
    if (crewRunId) pieces.push(...(await service.quality({workflowRunId:id,crewRunId:null})).data);
    const run = store.get(id);
    const history = store.participation(id);
    contexts.set(id, { run, history, development: new Map() });
    if (!run) continue;
    for (const finding of verifierRepairs(run,notes)) {
      const {stepIndex,attempt,findingId,createdAt,path,originals} = finding;
      if (Date.parse(createdAt) > Date.parse(snapshot.asOf)) continue;
      requests.push({id:[id,stepIndex,attempt,findingId].join(':'), reference:findingId, source:'verifier',
        workflowRunId:id, stepIndex, attempt, createdAt, paths:path ? [path] : [], links:originals ?? [], effortMs:null});
    }
  }
  for (const p of pieces) {
    if (p.source !== 'internal') continue;
    requests.push({...p,id:key(p),reference:p.pieceId,links:p.originalPieceIds.map(id=>p.crewRunId+'/'+id)});
  }
  const {originals,resolved} = lineage(pieces,requests);
  const inScope = p => !crewRunId || crewRunId === p.crewRunId;
  const counts = new Map();
  const rows = [];
  const work = originals.filter(inScope);
  const summary = {originals:work.length,affected:0,internal:0,verifier:0,unlinked:0,repairMs:0,measured:0};
  for (const request of requests) {
    let result = resolved.get(request.id);
    if (!crewRunId && request.source === 'verifier' && result === unknown && !request.links.length
        && !pieces.some(p => p.createdAt === null || Date.parse(p.createdAt) <= Date.parse(request.createdAt))) {
      result = individualOrigin(contexts.get(workflowRunId), notes, request);
    }
    const targets = result.origins.filter(inScope);
    if (crewRunId && (request.source === 'internal' ? !inScope(request) : !targets.length)) continue;
    summary[request.source]++;
    if (!targets.length) summary.unlinked++;
    if (request.effortMs !== null) {
      summary.measured++;
      summary.repairMs += request.effortMs;
    }
    for (const origin of targets) {
      const id = origin.crewRunId ? key(origin) : [origin.workflowRunId,origin.stepIndex,origin.attempt].join(':');
      if (!counts.has(id)) {
        counts.set(id,{internal:0,verifier:0});
        if (origin.crewRunId) summary.affected++;
      }
      counts.get(id)[request.source]++;
      rows.push({request,origin,match:result.match,id});
    }
    if (!targets.length) rows.push({request,origin:null,match:result.origins.length ? 'unknown' : result.match,id:'-'});
  }
  const selected = source === 'work'
    ? work.map(p=>({origin:p,request:{...p,id:key(p),reference:p.pieceId},match:'original',id:key(p)}))
    : rows.filter(r=>!source || r.request.source === source);
  const links = selected.map(({request,origin,match,id}) => {
    const context = origin && contexts.get(origin.workflowRunId);
    const {source, reference, stepIndex, attempt, effortMs} = request;
    return { id:[source,request.id,id].join(':'), source, reference, stepIndex, attempt, effortMs, match,
      origin: origin?.crewRunId ? { ...origin, ...pinnedAssignment(origin, context?.history, context?.run) } : origin,
      internal:counts.get(id)?.internal ?? 0, verifier:counts.get(id)?.verifier ?? 0 };
  });
  const sign = direction === 'asc' ? 1 : -1;
  links.sort((a,b)=>sign*(a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const totalPages = Math.ceil(links.length/size);
  return validateCrewQualityPage({...scope,summary,asOf:snapshot.asOf,data:links.slice(page*size,(page+1)*size),
    page:{currentPage:page,size,totalElements:links.length,totalPages,hasNextPage:page+1<totalPages}});
}
