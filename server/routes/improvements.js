import { mountExperiments } from './workflow-experiments.js';
import { mountPerformance } from './workflow-performance.js';
import { escapeMetrics } from '../pipelines/escape-metrics.js';
import { linkErrors } from '../../shared/quality-links.mjs';
import { scoreTeam } from '../../shared/scoring/team.mjs';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { classifications } from '../../shared/workflow-improvements.mjs';
import { paginate } from './collection-query.js';

export function mountImprovements({
  router,
  service,
  teamScoring,
  links,
  route,
  parseCollectionQuery,
  queryFor,
  fieldError,
  PipelineError,
}) {
  if (service.performanceMonitor) {
    mountPerformance({ router, monitor: service.performanceMonitor, route, queryFor, fieldError, PipelineError });
  }
  const base = '/api/pipelines/improvements';
  const requireId = (value) => {
    if (!isUuid(value)) throw fieldError('id', 'Use a UUID');
    return value;
  };
  function date(value, field) {
    if (
      typeof value !== 'string' ||
      !/^\d{4}-\d\d-\d\d$/.test(value) ||
      !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0, 10) !== value
    )
      throw fieldError(field, 'Use a calendar date YYYY-MM-DD');
    return value;
  }
  const filters = [
    {
      name: 'workflowId',
      parse: (v) => {
        if (!isUuid(v)) throw fieldError('workflowId', 'Use a workflow UUID');
        return v;
      },
    },
    {
      name: 'revision',
      parse: (v) => {
        if (typeof v !== 'string' || !/^\d+$/.test(v) || !Number.isSafeInteger(+v) || +v < 1)
          throw fieldError('revision', 'Use a positive revision number');
        return +v;
      },
    },
    ...['from', 'to'].map((name) => ({ name, parse: (v) => date(v, name) })),
  ];
  const qualityPath = base + '/quality';
  const linkPath = qualityPath + '/links';
  const ownerBrowser = (req) => Boolean(req.get('Origin')) && req.get('Sec-Fetch-Site') === 'same-origin';
  const runFilter = (name) => ({
    name,
    parse(value) {
      if (!isUuid(value)) throw fieldError(name, 'Use a run UUID');
      return value;
    },
  });
  router.get(
    qualityPath + '/benchmarks',
    route((req, res) => {
      const query = queryFor(req, {
        sortFields: ['id'],
        defaultSort: 'id,asc',
        filters: [
          {
            name: 'evaluation',
            parse(value) {
              if (!isUuid(value)) throw fieldError('evaluation', 'Use an evaluation UUID');
              return value;
            },
          },
          {
            name: 'class',
            parse(value) {
              if (!['A04', 'A05', 'A06', 'A07', 'unknown', 'control'].includes(value))
                throw fieldError('class', 'Choose a benchmark class');
              return value;
            },
          },
        ],
      });
      const { evaluation, class: group } = query.filters;
      if (!evaluation) throw fieldError('evaluation', 'Choose an evaluation');
      let rows;
      try {
        rows = service.benchmarkRows(evaluation);
      } catch (error) {
        if (error.status === 404) throw new PipelineError('Evaluation not found.', 404);
        if (error.status === 503) throw new PipelineError('Evaluation history unavailable.', 503);
        throw new PipelineError('Could not read evaluation results.', 500);
      }
      res.json(paginate(group ? rows.filter((row) => row.class === group) : rows, query));
    }),
  );
  function linkOperation(fn) {
    if (!links) throw new PipelineError('Finding history unavailable.', 503);
    try {
      return fn();
    } catch (error) {
      const messages = {
        400: 'Invalid finding.',
        404: 'Finding run not found.',
        409: 'Finding or original evidence changed. Refresh before deciding.',
        503: 'Finding history unavailable.',
      };
      const status = Object.hasOwn(messages, error.status) ? error.status : 500;
      throw new PipelineError(messages[status] ?? 'Finding operation failed.', status, error.errors);
    }
  }
  router.post(
    linkPath,
    route((req, res) => {
      // The private instance middleware authenticates the owner and checks allowed origins.
      // Refuse terminal/API submissions without browser provenance, even on loopback.
      if (!ownerBrowser(req))
        throw new PipelineError('Use the owner browser to decide a finding.', 403);
      const errors = linkErrors(req.body);
      if (Object.hasOwn(req.body ?? {}, 'actor'))
        errors.push({ field: 'actor', message: 'Owner identity is assigned by the server.' });
      if (Object.keys(req.query).length)
        errors.push({ field: 'query', message: 'No query parameters expected' });
      if (errors.length) throw new PipelineError('Invalid finding link.', 400, errors);
      const { record, replay } = linkOperation(() => links.write(req.body));
      res.status(replay ? 200 : 201).json(record);
    }),
  );
  router.get(
    linkPath,
    route((req, res) => {
      const query = queryFor(req, {
        sortFields: ['createdAt'],
        defaultSort: 'createdAt,desc',
        filters: [
          runFilter('sourceRun'),
          runFilter('originRun'),
          {
            name: 'status',
            parse(value) {
              if (!['proposed', 'confirmed', 'rejected', 'retracted'].includes(value))
                throw fieldError('status', 'Choose a link status');
              return value;
            },
          },
        ],
      });
      const page = paginate(
        linkOperation(() => links.history()).filter((r) =>
          Object.entries(query.filters).every(([k, v]) => r[k] === v),
        ),
        query,
      );
      const gaps = page.data.filter((r) => !links.applicable(r)).map((r) => r.id);
      res.json({ ...page, gaps });
    }),
  );
  const qualityQuery = {
    sortFields: ['completedAt'],
    defaultSort: 'completedAt,desc',
    filters: [
      ...filters.slice(0, 2),
      runFilter('sourceRun'),
      {
        name: 'windowDays',
        parse(value) {
          if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 365)
            throw fieldError('windowDays', 'Use 1–365 days');
          return Number(value);
        },
      },
      {
        name: 'taskId',
        parse(value) {
          if (!isUuid(value)) throw fieldError('taskId', 'Use a task UUID');
          return value;
        },
      },
      {
        name: 'verdict',
        parse(value) {
          if (!['met', 'missed', 'unverified'].includes(value))
            throw fieldError('verdict', 'Choose met, missed or unverified');
          return value;
        },
      },
    ],
  };
  router.get(
    qualityPath,
    route((req, res) => {
      const query = queryFor(req, qualityQuery);
      const { sourceRun, windowDays, ...matchFilters } = query.filters;
      const matches = sourceRun
        ? new Map(linkOperation(() => links.candidates(sourceRun)).map((m) => [m.originRun, m]))
        : null;
      if (typeof teamScoring?.observations !== 'function')
        throw new PipelineError('Team scoring unavailable.', 503, undefined, { instance: qualityPath });
      const observations = new Map(teamScoring.observations().map((row) => [row.id, row]));
      const outcomes = service.outcomes();
      const rows = outcomes.map((outcome) => {
        const { id, workflowId, revision, status, at, assessment, learning } = outcome;
        const team = observations.get(id);
        // A stopped predecessor can inform workflow review without becoming a delivery.
        const scored =
          status === 'complete' && team?.status === status && team.at === at && !team.mixed
            ? scoreTeam([team])
            : null;
        return {
          id,
          workflowId,
          revision,
          status,
          completedAt: at,
          taskId: learning ? learning.taskId : null,
          assessment,
          verdict: scored ? (scored.met ? 'met' : scored.missed ? 'missed' : 'unverified') : null,
          scores: scored ? scored.requirements : null,
          coverageComplete: scored ? scored.requirements.completeDeliveries === 1 : null,
          confirmedLinkCount: links ? links.active(id).length : null,
          ...(matches ? { match: matches.get(id) } : {}),
        };
      });
      const selected = rows.filter(
        (row) =>
          (!matches || matches.has(row.id)) &&
          Object.entries(matchFilters).every(([key, value]) => row[key] === value),
      );
      const result = paginate(selected, query);
      if (windowDays) {
        const coverage = new Map(selected.map((r) => [r.id, r.coverageComplete === true]));
        const { workflowId, revision } = matchFilters;
        const history = linkOperation(() => links.history()).filter((r) => links.applicable(r));
        result.metrics = escapeMetrics({
          history,
          windowDays,
          asOf: new Date().toISOString(),
          outcomes: outcomes
            .filter((r) => coverage.has(r.id) && service.isDelivery(r.id))
            .map((r) => ({ ...r, coverageComplete: coverage.get(r.id) })),
          calls: service
            .calls({ excludeBenchmarks: true })
            .filter(
              (r) => (!workflowId || r.workflowId === workflowId) && (!revision || r.revision === revision),
            ),
        });
      }
      res.json(result);
    }),
  );
  for (const resource of ['outcomes', 'proposals', 'calls']) {
    router.get(
      base + '/' + resource,
      route((req, res) => {
        const query = parseCollectionQuery(req.query, {
          filters,
          sortFields: ['at'],
          defaultSort: 'at,desc',
        });
        const { workflowId, revision, from, to } = query.filters;
        if (from && to && from > to) throw fieldError('from', 'Start date must precede end date');
        const rows = service[resource]().filter(
          (r) =>
            (!workflowId || r.workflowId === workflowId) &&
            (!revision || r.revision === revision) &&
            (!from || r.at.slice(0, 10) >= from) &&
            (!to || r.at.slice(0, 10) <= to),
        );
        res.json(paginate(rows, query));
      }),
    );
  }
  const endpoint = (fn) =>
    route(async (req, res) => {
      try {
        if (Object.keys(req.query).length) throw fieldError('query', 'No query parameters expected');
        if (req.params.id) requireId(req.params.id);
        res.json(await fn(req));
      } catch (err) {
        if (err instanceof PipelineError) throw err;
        if (err.status === 400 && Array.isArray(err.errors))
          throw new PipelineError(err.message, 400, err.errors);
        if (err.status === 403) throw new PipelineError('Use the owner browser for this decision.', 403);
        if ([404, 409, 503].includes(err.status)) throw new PipelineError(err.message, err.status);
        throw err;
      }
    });
  if (service.trustedAgents) {
    const trusted = base + '/trusted-agents';
    const proposal = base + '/proposals/:id';
    const requireOwner = req => {
      if (!ownerBrowser(req)) throw new PipelineError('Use the owner browser for this decision.', 403);
    };
    router.get(trusted, endpoint(() => service.trustedAgents()));
    router.put(trusted, endpoint(req => {
      requireOwner(req);
      return service.saveTrustedAgents(req.body);
    }));
    router.get(proposal + '/corroboration', endpoint(req => service.corroboration(req.params.id)));
    router.post(proposal + '/rollback', endpoint(req => {
      requireOwner(req);
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body))
        throw fieldError('body', 'Send a workflow revision and operation UUID');
      const errors = [];
      if (!Number.isSafeInteger(body.revision) || body.revision < 1)
        errors.push({ field: 'revision', message: 'Use a positive revision number' });
      if (!isUuid(body.operationId))
        errors.push({ field: 'operationId', message: 'Use an operation UUID' });
      for (const field of Object.keys(body)) {
        if (!['revision', 'operationId'].includes(field))
          errors.push({ field, message: 'Unexpected field' });
      }
      if (errors.length) throw new PipelineError('One or more fields failed validation.', 400, errors);
      return service.rollback(req.params.id, body, true);
    }));
  }
  if (service.experiments) {
    mountExperiments({ router, service, route, endpoint, ownerBrowser, fieldError, queryFor, PipelineError });
  }
  router.put(
    base + '/model',
    endpoint((req) => {
      if (
        !req.body ||
        Object.keys(req.body).some((k) => !['provider', 'model', 'effort', 'revision'].includes(k))
      )
        throw fieldError('body', 'Send a model profile and revision');
      if (!Number.isSafeInteger(req.body.revision) || req.body.revision < 0)
        throw fieldError('revision', 'Use a nonnegative model revision');
      if (!['codex', 'claude'].includes(req.body.provider))
        throw fieldError('provider', 'Choose codex or claude');
      return service.configure(req.body);
    }),
  );
  router.get(
    base + '/status',
    endpoint(() => service.status()),
  );
  router.get(
    base + '/outcomes/:id',
    endpoint((req) => service.packet(req.params.id)),
  );
  router.post(
    base + '/outcomes/:id/label',
    endpoint((req) => {
      if (!req.body || Object.keys(req.body).length !== 1 || !classifications.includes(req.body.label))
        throw fieldError('label', 'Choose one benchmark classification');
      service.label(req.params.id, req.body.label);
      return { label: req.body.label };
    }),
  );
  router.post(
    base + '/proposals/:id/evaluation',
    endpoint((req) => {
      if (!req.body || Array.isArray(req.body) || Object.keys(req.body).length)
        throw fieldError('body', 'Send an empty object');
      if (!ownerBrowser(req)) throw new PipelineError('Use the owner browser to evaluate a reviewer.', 403);
      return service.evaluate(req.params.id);
    }),
  );
  router.post(
    base + '/proposals/:id/decision',
    endpoint((req) => {
      const body = req.body;
      if (
        !body ||
        Object.keys(body).some((k) => !['action', 'reason'].includes(k)) ||
        !['approve', 'dismiss', 'activate'].includes(body.action)
      )
        throw fieldError('action', 'Choose approve, dismiss or activate');
      if (
        body.action === 'dismiss'
          ? typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 1500
          : body.reason !== undefined
      )
        throw fieldError('reason', 'A dismissal requires a reason of 1 to 1500 characters');
      return service.decide(req.params.id, body, ownerBrowser(req));
    }),
  );
}
