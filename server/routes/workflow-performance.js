import { isUuid } from '../../shared/pipeline-definitions.mjs';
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
  function current() {
    const snapshot = monitor.read();
    if (!snapshot) throw new PipelineError('Workflow performance is unavailable. Retry in 10 seconds.', 503);
    return snapshot;
  }
  const matches = (card, filters) => Object.entries(filters).every(([key, value]) => card[key] === value);
  router.get(
    path,
    route((req, res) => {
      const query = queryFor(req, {
        filters: [
          ...identity,
          filter('scope', (v) => ['current', 'history'].includes(v), 'Choose current or history'),
          filter('runId', isUuid, 'Use a run UUID'),
          filter('level', (v) => levels.includes(v), 'Choose action, watch, deferred, learning or stable'),
        ],
        sortFields: ['level', 'name'],
        defaultSort: 'level,asc',
      });
      const { asOf, groups } = current();
      const { runId, scope, ...filters } = query.filters;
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
      res.json({ ...page, asOf, data: page.data.map(({ priority, id, ...card }) => card) });
    }),
  );
  router.get(
    path + '/runs',
    route((req, res) => {
      // Feed required fields through the same multi-error parser as supplied fields.
      const query = queryFor(
        { query: { workflowId: null, revision: null, purpose: null, ...req.query } },
        {
          filters: identity,
          sortFields: ['updatedAt', 'id'],
          defaultSort: 'updatedAt,desc',
        },
      );
      const { asOf, groups } = current();
      const group = groups.find((g) => matches(g.card, query.filters));
      res.json({ ...paginate(group ? group.runs : [], query), asOf });
    }),
  );
}
