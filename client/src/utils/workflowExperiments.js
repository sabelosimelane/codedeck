import { validateCase, validateExperiment, validatePlan } from '../../../shared/workflow-experiments.mjs';
import { validateProposal } from '../../../shared/workflow-improvements.mjs';
import { isUuid } from '../../../shared/pipeline-definitions.mjs';
import { parseAgent } from './pipelineRecords';
import { improvementDashboard, listAgents } from './pipelinesApi';

async function request(path, { signal, method = 'GET', body } = {}) {
  const response = await fetch('/api/pipelines/improvements/experiments' + path, {
    signal,
    method,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) {
    for (const message of [result?.detail, result?.message]) {
      if (typeof message === 'string' && message.trim()) throw new Error(message);
    }
    throw new Error('Experiment request failed (' + response.status + ')');
  }
  return result;
}

async function list(path, validate, signal) {
  const results = [];
  for (let n = 0; ; n++) {
    const { data, page } = await request(path + '&size=100&page=' + n, { signal });
    if (
      !Array.isArray(data) ||
      page?.currentPage !== n ||
      page.size !== 100 ||
      !Number.isSafeInteger(page.totalElements) ||
      page.totalElements < 0 ||
      page.totalPages !== Math.ceil(page.totalElements / 100) ||
      page.hasNextPage !== n + 1 < page.totalPages ||
      data.length !== Math.min(100, Math.max(0, page.totalElements - n * 100))
    ) {
      throw new Error('Invalid experiment page ' + n);
    }
    results.push(...data.map(validate));
    if (!page.hasNextPage) return results;
  }
}

function readPlan(value, workflowId) {
  const plan = validatePlan(value);
  if (plan.workflowId !== workflowId || !plan.version) throw new Error('Invalid saved workflow plan');
  return plan;
}

export async function loadExperiments(workflowId, signal) {
  if (!isUuid(workflowId)) throw new Error('Invalid experiment workflow ID');
  const [agents, cases, { plan, issue }, history, [, proposals]] = await Promise.all([
    listAgents({ signal }),
    list('/cases?sort=name,asc', validateCase, signal),
    request('/plan/' + workflowId, { signal }),
    list('?workflowId=' + workflowId + '&sort=at,desc', validateExperiment, signal),
    improvementDashboard({ workflowId }, signal),
  ]);
  if (issue !== null && (typeof issue !== 'string' || !issue.trim())) throw new Error('Invalid plan issue');
  if (history.some((row) => row.workflowId !== workflowId)) throw new Error('Unexpected experiment workflow');
  return {
    agents: agents.map(parseAgent),
    cases,
    history,
    issue,
    plan: plan === null ? null : readPlan(plan, workflowId),
    proposals: proposals
      .map(validateProposal)
      .filter((p) => p.workflowId === workflowId && p.draft.kind === 'workflow'),
  };
}

export async function savePlan(input) {
  const body = validatePlan(input);
  const result = await request('/plan/' + body.workflowId, { method: 'PUT', body });
  return readPlan(result.plan, body.workflowId);
}

export async function decideExperiment(row, action) {
  const { id, proposalId } = validateExperiment(row);
  if (!['approve', 'retry'].includes(action)) throw new Error('Invalid experiment action');
  const result = await request('/' + id + '/' + action, { method: 'POST', body: { proposalId } });
  const key = action === 'approve' ? 'approved' : 'queued';
  if (result?.[key] !== true) throw new Error('Expected experiment confirmation · ' + key);
}
