// An adaptive follow-up round of three repairs for the recovery cases, run by the real crew with the
// stand-in agent in `recovery` mode. A is a product rule of the ledger, B depends on A, C is apart.
// Names are invented.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { recoveryAnswer } from '../src/recovery-answer.js';
import { recoveryPage } from '../src/recovery-page.js';
import { project } from './project.js';
import { writeFiles } from './repo.js';

export const workflowRunId = '00000000-0000-4000-8000-000000000068';
export const objectiveId = '00000000-0000-4000-8000-000000000069';
export const link = Object.freeze({ workflowRunId, stepIndex: 1, attempt: 1 });
export const RULE = 'session.fresh';
export const ALIAS = 'session.current';
export const PRIOR_APPROACH = 'Guard the empty input';
export const CASES = Object.freeze([
  { name: 'changed while awaiting read', outcome: 'fail' },
  { name: 'changed during last write wait', outcome: 'fail' },
  { name: 'unchanged session', outcome: 'pass' },
]);
const sha = value => createHash('sha256').update(value).digest('hex');
export const issues = Object.freeze({ a: sha('issue a'), b: sha('issue b'), c: sha('issue c') });
const checks = { a: 'T1', b: 'T2', c: 'T3' };
const OBLIGATIONS = '.codedeck/runs/1234abcd/obligations.json';

const piece = (key, more = {}) => ({
  key, title: `Piece ${key}`, goal: `Repair ${key}`, covers: ['B1'], paths: [`src/${key}/`], depends_on: [],
  issueIds: [issues[key]], activity: 'implementation', ...more,
});

/** The `REPAIR_RECOVERY` object of Verify: the rule that broke in A. */
export const recoveryLine = (more = {}) => ({
  version: 1, workflowRunId, objectiveId, stepIndex: 2, attempt: 1, verified: [],
  rules: [{
    key: RULE, checkIds: [checks.a], issueIds: [issues.a], risk: null, cases: CASES.map(one => ({ ...one })),
    prior: { episode: 1, used: 0, failed: [{ stage: 'repair', approach: PRIOR_APPROACH }] },
  }],
  ...more,
});

/**
 * `script` is what the stand-in does: `succeed` lists the attempts at A that build it (the others end
 * with `crew unable`), `lose` ends the first turn on A with nothing done, `split` adds a second piece
 * for A's issue in the first attempt.
 */
export function recoveryProject({ script = {}, limits = {}, reporter = 'report' } = {}) {
  const at = project({
    staffing: 'self', mode: 'recovery', reporter, plan: '## Phase 1: Old\n- [x] Done\n',
    limits: { active: 2, total: 3, turnMinutes: 5, ...limits },
  });
  delete at.env.TMUX;
  delete at.env.TMUX_PANE;
  at.env.STANDIN_FOCUSED = '1';
  const contents = JSON.stringify({
    version: 1, intent: 'deliver', progressFile: null,
    obligations: ['Repair the publish', 'Repair the notice', 'Repair the export'].map((told, index) => ({
      id: `O${index + 1}`, text: told, occurrence: 1, phase: null,
      source: { path: 'request', digest: sha(told), line: index + 1, section: null },
    })),
  });
  const scriptFile = path.join(at.folder.root, 'recovery.json');
  writeFiles(at.folder.root, { 'recovery.json': JSON.stringify({
    succeed: [], lose: false, split: false, issue: issues.a, priorApproach: PRIOR_APPROACH, ...script,
    plan: { scope: 'follow_up', reason: 'the brief asks for repairs', pieces: [piece('a'), piece('b', { depends_on: ['a'] }), piece('c')] },
  }) });
  at.env.STANDIN_RECOVERY = scriptFile;
  writeFiles(at.worktree, {
    [OBLIGATIONS]: contents,
    'normal.test.cjs': "require('node:test')('normal piece check', () => {});\n",
    'package.json': JSON.stringify({ scripts: { test: 'node --test normal.test.cjs' } }),
  });

  /** The brief of the round, with the wording Verify or the host may change between sends. */
  const brief = ({ note = 'Repair what Verify found.', line = recoveryLine() } = {}) => [
    note, `OBLIGATIONS ${OBLIGATIONS} sha256=${sha(contents)}`,
    ...Object.keys(issues).map(key => `REPAIR_ISSUE ${issues[key]} ${checks[key]}`),
    `REPAIR_RECOVERY ${JSON.stringify(line)}`, '',
  ].join('\n');

  const open = () => {
    let clock = Date.parse('2026-01-05T09:00:00.000Z');
    return at.crew({ autoChecks: true, adaptive: { intent: 'deliver' }, now: () => new Date(clock += 1000) });
  };
  const advance = async crew => {
    const result = await crew.advance(AbortSignal.timeout(60_000)).catch(error => ({ error: error.message }));
    return { ...result, output: () => [...at.printed, ...at.refusals().map(one => JSON.stringify(one))].join('\n') };
  };
  const records = kind => {
    const found = [];
    for (let afterSeq = 0, more = true; more;) {
      const page = recoveryPage(at.home, { workflowRunId, afterSeq, size: 100 });
      found.push(...page.data);
      ({ throughSeq: afterSeq, hasMore: more } = page);
    }
    return kind ? found.filter(row => row.kind === kind) : found;
  };
  const latestHold = () => records('repair_hold').at(-1);
  /** The host's answer to the latest hold, over the crew's socket. */
  const answer = (operationId, told = 'Check the session again before every write.') => {
    const hold = latestHold();
    return recoveryAnswer(at.home, {
      workflowRunId, crewRunId: hold.crewRunId, questionId: hold.body.questionId, generation: hold.body.generation, operationId, answer: told,
    });
  };
  const attemptsLog = `${at.env.STANDIN_LOG}.attempts`;
  return {
    ...at, brief, open, advance, records, latestHold, answer,
    start: async (crew, given) => {
      crew.post({ type: 'brief', brief: brief(given), link });
      return advance(crew);
    },
    /** What the stand-in saw in each of its turns on A. */
    tries: () => (existsSync(attemptsLog) ? readFileSync(attemptsLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []),
    stages: () => records('repair_attempt').map(row => row.body.stage),
    pieceBy: title => at.rows('pieces').find(one => one.title === title),
    turnCount: () => at.rows('turns').length,
    reporterTurns: () => at.rows('turns').filter(turn => turn.member_id === 'reporter').length,
    /** The id of the first event of a kind about a piece, to order what happened. */
    eventId: (kind, subject) => at.rows('events').find(event => event.kind === kind && event.subject === subject)?.id,
  };
}
