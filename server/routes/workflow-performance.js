import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { componentKinds, validateComponentSnapshot } from '../../shared/component-performance.mjs';
import { performanceLevels as levels } from '../../shared/workflow-performance.mjs';
import { paginate } from './collection-query.js';

export function mountPerformance({ router, monitor, route, queryFor, fieldError, PipelineError }) {
  const path = '/api/pipelines/improvements/performance';
  const filter = (name, valid, message, parse = (value) => value) => ({
    name,
    parse(value) {
      if (!valid(value)) throw fieldError(name, message);
      return parse(value);
    },
  });
  const identity = [
    filter('workflowId', isUuid, 'Use a workflow UUID'),
    filter(
      'revision',
      (v) => typeof v === 'string' && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(+v),
      'Use a positive revision number',
      Number,
    ),
    filter('purpose', (v) => ['work', 'eval'].includes(v), 'Choose work or eval'),
  ];
  const canonicalTime = (v) =>
    typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
  const dates = ['from', 'to'].map((name) => filter(name, canonicalTime, 'Use a UTC ISO timestamp'));
  function parsed(req, spec) {
    let query;
    let errors = [];
    try {
      query = queryFor(req, { ...spec, filters: [...spec.filters, ...dates] });
    } catch (error) {
      if (!(error instanceof PipelineError) || error.status !== 400) throw error;
      errors = error.errors;
    }
    if (
      canonicalTime(req.query.from) &&
      canonicalTime(req.query.to) &&
      Date.parse(req.query.to) <= Date.parse(req.query.from)
    )
      errors = [...errors, ...fieldError('to', 'Use a time after from').errors];
    if (errors.length) throw new PipelineError('One or more fields failed validation.', 400, errors);
    return query;
  }
  function current(period) {
    const snapshot = period ? monitor.readPeriod(period) : monitor.read();
    if (!snapshot) throw new PipelineError('Workflow performance is unavailable. Retry in 10 seconds.', 503);
    return snapshot;
  }
  const periodFor = (filters) =>
    filters.from === undefined && filters.to === undefined
      ? null
      : { from: filters.from ?? null, to: filters.to ?? null };
  const matches = (card, filters) => Object.entries(filters).every(([key, value]) => card[key] === value);
  router.get(
    path,
    route((req, res) => {
      const query = parsed(req, {
        filters: [
          ...identity,
          filter('scope', (v) => ['current', 'history'].includes(v), 'Choose current or history'),
          filter('runId', isUuid, 'Use a run UUID'),
          filter('level', (v) => levels.includes(v), 'Choose action, watch, deferred, learning or stable'),
        ],
        sortFields: ['level', 'name'],
        defaultSort: 'level,asc',
      });
      const period = periodFor(query.filters);
      const { asOf, groups } = current(period);
      const { runId, scope, from, to, ...filters } = query.filters;
      const cards = groups
        .filter(
          (group) =>
            (scope === undefined ||
              (scope === 'current'
                ? group.card.currentRevision || group.card.incidents.some((i) => i.live)
                : !group.card.currentRevision)) &&
            matches(group.card, filters) &&
            (runId === undefined || group.runs.some((row) => row.id === runId)),
        )
        .map((group) => group.card);
      const rows = cards.map((card) => ({
        ...card,
        priority: levels.indexOf(card.level),
        id: [card.workflowId, card.revision, card.purpose].join('/'),
      }));
      const page = paginate(rows, { ...query, field: query.field === 'level' ? 'priority' : 'name' }, 'name');
      res.json({
        ...page,
        asOf,
        ...(period ? { period } : {}),
        data: page.data.map(({ priority, id, ...card }) => card),
      });
    }),
  );
  router.get(
    path + '/components',
    route((req, res) => {
      const supplied = { workflowId: null, revision: null, purpose: null };
      for (const [name, value] of Object.entries(req.query)) {
        // The shared handler reports field names in both the refusal and the log.
        const safe = /^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(name) ? name : 'query';
        supplied[safe] = value;
      }
      const query = queryFor(
        { query: supplied },
        {
          filters: [...identity, filter('runId', isUuid, 'Use a run UUID'), filter('kind', (v) => componentKinds.includes(v), 'Choose a component kind')],
          sortFields: ['id', 'name'],
          defaultSort: 'id,asc',
        },
      );
      const { kind, ...group } = query.filters;
      const snapshot = monitor.components(group);
      if (snapshot === null) throw new PipelineError('Workflow performance is unavailable. Retry in 10 seconds.', 503);
      const { asOf, data } = validateComponentSnapshot(snapshot);
      const rows = kind === undefined ? data : data.filter((row) => row.kind === kind);
      res.json({ ...paginate(rows, query), asOf });
    }),
  );
  router.get(
    path + '/runs',
    route((req, res) => {
      // Feed required fields through the same multi-error parser as supplied fields.
      const query = parsed(
        { query: { workflowId: null, revision: null, purpose: null, ...req.query } },
        {
          filters: identity,
          sortFields: ['updatedAt', 'id'],
          defaultSort: 'updatedAt,desc',
        },
      );
      const period = periodFor(query.filters);
      const { asOf, groups } = current(period);
      const { from, to, ...filters } = query.filters;
      const group = groups.find((g) => matches(g.card, filters));
      res.json({ ...paginate(group ? group.runs : [], query), asOf, ...(period ? { period } : {}) });
    }),
  );
}
