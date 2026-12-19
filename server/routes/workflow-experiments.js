import { isUuid } from '../../shared/pipeline-definitions.mjs';
import {
  validatePlan,
  planErrors,
  validateExperiment,
  validateCase,
  statuses,
} from '../../shared/workflow-experiments.mjs';
import { paginate } from './collection-query.js';

export function mountExperiments({
  router,
  service,
  route,
  endpoint,
  ownerBrowser,
  fieldError,
  queryFor,
  PipelineError,
}) {
  const base = '/api/pipelines/improvements/experiments';
  const engine = service.experiments;
  const uuid = (name, value) => {
    if (!isUuid(value)) throw fieldError(name, 'Use a UUID');
    return value;
  };
  const owner = (req) => {
    if (!ownerBrowser(req)) throw new PipelineError('Use the owner browser for experiment decisions.', 403);
  };
  router.get(
    base,
    route((req, res) => {
      const query = queryFor(req, {
        sortFields: ['at', 'status'],
        defaultSort: 'at,desc',
        filters: [
          ...['workflowId', 'proposalId'].map((name) => ({ name, parse: (value) => uuid(name, value) })),
          {
            name: 'status',
            parse(value) {
              if (!statuses.includes(value)) throw fieldError('status', 'Choose an experiment status');
              return value;
            },
          },
        ],
      });
      const rows = engine
        .list()
        .map(validateExperiment)
        .filter((row) => Object.entries(query.filters).every(([key, value]) => row[key] === value));
      res.json(paginate(rows, query));
    }),
  );
  router.get(
    base + '/cases',
    route((req, res) => {
      const query = queryFor(req, {
        sortFields: ['name', 'role', 'project'],
        defaultSort: 'name,asc',
        filters: ['role', 'project'].map((name) => ({
          name,
          parse(value) {
            if (typeof value !== 'string' || !value.trim()) throw fieldError(name, 'Use a nonempty name');
            return value;
          },
        })),
      });
      const rows = service
        .experimentCases()
        .map(validateCase)
        .filter((row) => Object.entries(query.filters).every(([key, value]) => row[key] === value));
      res.json(paginate(rows, query));
    }),
  );
  router.get(
    base + '/plan/:id',
    endpoint((req) => {
      const plan = engine.plan(req.params.id);
      return { plan: plan === null ? null : validatePlan(plan), issue: engine.planIssue(req.params.id) };
    }),
  );
  router.put(
    base + '/plan/:id',
    endpoint((req) => {
      owner(req);
      const errors = planErrors(req.body);
      if (errors.length) throw new PipelineError('One or more fields failed validation.', 400, errors);
      if (req.params.id !== req.body.workflowId) throw fieldError('workflowId', 'Plan must match workflow');
      return { plan: validatePlan(engine.configure(req.body)) };
    }),
  );
  for (const action of ['approve', 'retry']) {
    router.post(
      base + '/:id/' + action,
      endpoint((req) => {
        owner(req);
        const proposalId = uuid('proposalId', req.body?.proposalId);
        if (Object.keys(req.body).length !== 1) throw fieldError('body', 'Only proposalId is accepted');
        if (action === 'approve') {
          service.decide(proposalId, { action: 'approve' }, true, req.params.id);
          return { approved: true };
        }
        engine.retry(proposalId, req.params.id);
        return { queued: true };
      }),
    );
  }
}
