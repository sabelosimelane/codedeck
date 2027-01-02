/** Every field of a row is checked when it is read (Spec §7.2). A bad value names table, row and field, never itself. */
import path from 'node:path';
import { PROVIDERS } from '../adapters/index.js';
import { isStoredProjectConfig } from '../config.js';
import { demand, isObject } from '../guard.js';
import { profileProblems } from '../profiles.js';
import { COMPOSE_PROJECT } from '../services/ports.js';
import { pathProblem } from './paths.js';
import { digestOf } from './units.js';

// Reporter additions use normal work pieces. Service-created final-check repairs use kind repair.
const repairs = piece => piece.kind === 'repair' || (piece.kind === 'work' && piece.created_by === 'reporter');
export const internalRepair = piece => piece.status !== 'dropped' && repairs(piece);

/** What a turn is spent on. */
export const WORK = ['piece', 'repair', 'split', 'reporter'];
export const workOf = piece => (piece.kind === 'split' ? 'split' : repairs(piece) ? 'repair' : 'piece');

export const PIECE_KINDS = ['split', 'work', 'repair'];
export const PIECE_STATUS = ['open', 'claimed', 'merging', 'merged', 'stuck', 'dropped'];
export const NOTE_KINDS = ['fact', 'failure', 'decision', 'interface', 'owner'];
export const MEMBER_STATUS = ['preparing', 'idle', 'working', 'waiting', 'retired', 'failed'];
export const RUN_STATUS = ['preparing', 'working', 'asking', 'reporting', 'reported', 'paused', 'failed', 'finished'];
/** The longest detail of a staffing event: a decision keeps its whole estimate. */
export const STAFFING_DETAIL = 6500;
export const OWNER_QUESTION_DETAIL = 65536;
export const REUSE_KINDS = Object.freeze([
  'hypothesis', 'hypothesis_state', 'evidence', 'stop_requested', 'stop_unconfirmed', 'stop_confirmed',
  'piece_cancelled', 'assumption', 'check_run', 'check_result', 'check_use',
]);
export const RECOVERY_KINDS = Object.freeze([
  'repair_chain', 'repair_link', 'repair_example', 'repair_attempt', 'repair_diagnosis', 'repair_outcome', 'repair_uncertain',
  'repair_reconciled', 'repair_pending', 'repair_hold', 'repair_answer', 'recovery_scope',
]);
export const OWNER_QUESTION_KINDS = Object.freeze(['owner_question', 'owner_answer', 'owner_superseded']);
/** What goes on and what waits in a round that protects its owner's decisions, and what the round has used. */
export const READY_KIND = 'ready_scope';
const LONG_DETAILS = new Set(['piece_add', 'repair', 'piece_units', 'repair_rule', 'staffing_decision', 'staffing_outcome', ...REUSE_KINDS, ...RECOVERY_KINDS, ...OWNER_QUESTION_KINDS]);
const OUTCOMES = ['ok', 'failed', 'timed_out', 'stopped', 'usage_limit'];

export const PATTERNS = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  unit: /^(T[1-9]\d*|B1)$/,
  piece: /^P(0|[1-9]\d*)$/,
  note: /^N[1-9]\d*$/,
  question: /^Q[1-9]\d*$/,
  member: /^(m[1-9]\d*|reporter)$/,
  git: /^([0-9a-f]{40}|[0-9a-f]{64})$/,
  sha256: /^[0-9a-f]{64}$/,
};

const must = what => ({ what });
const rule = (what, test) => value => (test(value) ? undefined : must(what));
const matches = name => rule(`must be an id of the form ${PATTERNS[name].source}`, value => typeof value === 'string' && PATTERNS[name].test(value));
const oneOf = values => rule(`must be one of ${values.join(', ')}`, value => values.includes(value));
const whole = (least, most = Number.MAX_SAFE_INTEGER) => rule(`must be a whole number of at least ${least}${most < Number.MAX_SAFE_INTEGER ? ` and at most ${most}` : ''}`,
  value => Number.isSafeInteger(value) && value >= least && value <= most);
const string = (least, most, line = false) => rule(`must be text of ${least} to ${most} characters${line ? ' on one line' : ''}`,
  value => typeof value === 'string' && value.length >= least && value.length <= most && !value.includes('\0') && !(line && /[\n\r]/.test(value)));
const absolutePath = rule('must be an absolute path', value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0'));
const time = rule('must be an ISO-8601 time', value => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value);
const orNull = check => value => (value === null ? undefined : check(value));
const either = (...checks) => value => (checks.some(check => check(value) === undefined) ? undefined : checks[0](value));
const member = matches('member');
const actor = either(member, oneOf(['service', 'owner']));

/** A JSON column: parsed, then checked. */
const json = (what, test) => Object.assign(value => {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return must(`must be ${what}`);
  }
  return typeof value === 'string' && test(parsed) ? undefined : must(`must be ${what}`);
}, { json: true });
const listOf = (what, least, most, item) => json(what, value => Array.isArray(value) && value.length >= least && value.length <= most && value.every(item));

const pieceIds = listOf('a list of piece ids', 0, 1000, id => typeof id === 'string' && PATTERNS.piece.test(id));

const memberConfig = json('a member of a profile: name, provider, model, effort, count', value => isObject(value)
  && typeof value.name === 'string' && /^[a-z0-9-]{1,32}$/.test(value.name)
  && typeof value.provider === 'string' && value.provider !== ''
  && typeof value.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value.model)
  && (value.effort === null || (typeof value.effort === 'string' && value.effort !== ''))
  && Number.isInteger(value.count) && value.count >= 1 && value.count <= 8);

const TABLES = {
  crew_runs: {
    fields: {
      id: matches('uuid'), run_worktree: absolutePath, git_dir: absolutePath, round: whole(1), status: oneOf(RUN_STATUS),
      phase_source: orNull(rule('must be a relative path or null', value => value !== './' && pathProblem(value) === null)),
      phase_heading: orNull(string(1, 2000, true)), scope: orNull(oneOf(['phase', 'follow_up'])),
      profile: json('a profile as profiles.json holds one', value => profileProblems(value).length === 0), project_config: json('a project’s settings, every field of crew.json', isStoredProjectConfig),
      last_applied_tree: matches('git'), integration_commit: matches('git'), reopened: whole(0, 2), worked_ms: whole(0),
      created_at: time, updated_at: time,
    },
    rules: row => [(row.phase_source === null) !== (row.phase_heading === null) && ['phase_heading', 'is set exactly when phase_source is']],
  },
  units: {
    fields: { run_id: matches('uuid'), round: whole(1), id: matches('unit'), text: string(1, 2000), line: orNull(whole(1)), digest: matches('sha256'), done: oneOf([0, 1]) },
    rules: row => [digestOf(row.text) !== row.digest && ['digest', 'must be the SHA-256 of the text']],
  },
  members: {
    fields: {
      run_id: matches('uuid'), id: member, config: memberConfig, status: oneOf(MEMBER_STATUS), worktree: absolutePath,
      conversation_id: orNull(string(1, 200, true)), token_hash: matches('sha256'), recruited_by: orNull(either(member, oneOf(['service']))), recruit_reason: orNull(string(1, 500)),
      failed_turns: whole(0), created_at: time, updated_at: time,
    },
    rules: row => [(row.recruited_by === null) !== (row.recruit_reason === null) && ['recruit_reason', 'is set exactly when recruited_by is']],
  },
  pieces: {
    fields: {
      run_id: matches('uuid'), id: matches('piece'), round: whole(1), kind: oneOf(PIECE_KINDS), title: string(1, 120, true), goal: string(1, 4000),
      covers: listOf('a list of unit ids', 0, 1000, unit => typeof unit === 'string' && PATTERNS.unit.test(unit)),
      paths: listOf('a list of 1 to 40 paths', 1, 40, entry => pathProblem(entry) === null),
      depends_on: pieceIds, merge_after: pieceIds,
      status: oneOf(PIECE_STATUS), claimed_by: orNull(member), turns_used: whole(0), releases: whole(0), summary: orNull(string(1, 4000)),
      merged_commit: orNull(matches('git')), created_by: either(member, oneOf(['service'])),
    },
    rules: row => [
      row.kind === 'work' && row.covers.length === 0 && ['covers', 'must name a unit for a work piece'],
      row.depends_on.includes(row.id) && ['depends_on', 'must not name the piece itself'],
      new Set(row.depends_on).size !== row.depends_on.length && ['depends_on', 'must not repeat a dependency'],
      row.merge_after.includes(row.id) && ['merge_after', 'must not name the piece itself'],
      new Set(row.merge_after).size !== row.merge_after.length && ['merge_after', 'must not repeat a dependency'],
      row.merge_after.some(id => row.depends_on.includes(id)) && ['merge_after', 'must not repeat a development dependency'],
      ['claimed', 'merging'].includes(row.status) !== (row.claimed_by !== null) && ['claimed_by', 'is set exactly when the piece is claimed or merging'],
      row.status === 'merged' && row.summary === null && ['summary', 'is set when a piece is merged'],
      row.status === 'merged' && row.kind !== 'split' && row.merged_commit === null && ['merged_commit', 'is set when a piece is merged'],
    ],
  },
  notes: {
    fields: {
      run_id: matches('uuid'), id: matches('note'), kind: oneOf(NOTE_KINDS), body: string(1, 2000),
      paths: listOf('a list of 0 to 10 paths', 0, 10, entry => pathProblem(entry) === null), author: actor,
      possibly_outdated_by: orNull(matches('piece')), revision: whole(1), created_at: time, updated_at: time,
    },
  },
  messages: {
    fields: { id: whole(1), run_id: matches('uuid'), from_member: actor, to_member: member, body: string(1, 2000), delivered_at: orNull(time), created_at: time, wakes: oneOf([0, 1]) },
  },
  questions: {
    fields: {
      run_id: matches('uuid'), round: whole(1), id: matches('question'), asked_by: either(member, oneOf(['service'])), question: string(1, 1000),
      options: listOf('a list of 0 to 6 texts of 1 to 200 characters', 0, 6, option => typeof option === 'string' && option.length >= 1 && option.length <= 200),
      recommended: orNull(string(1, 1000)), answer: orNull(string(1, 4000)), created_at: time, answered_at: orNull(time),
    },
    rules: row => [(row.answer === null) !== (row.answered_at === null) && ['answer', 'is set exactly when answered_at is']],
  },
  turns: {
    fields: {
      run_id: matches('uuid'), round: whole(1), member_id: member, number: whole(1), started_at: time, ended_at: orNull(time),
      exit_code: orNull(whole(Number.MIN_SAFE_INTEGER)), outcome: orNull(oneOf(OUTCOMES)), input_tokens: orNull(whole(0)), output_tokens: orNull(whole(0)),
      cost_usd: orNull(rule('must be a number of at least 0 or null', value => Number.isFinite(value) && value >= 0)),
    },
    rules: row => [(row.ended_at === null) !== (row.outcome === null) && ['outcome', 'is set exactly when ended_at is']],
  },
  service_stacks: {
    fields: {
      run_id: matches('uuid'), member_id: member,
      compose_project: rule('must be a Compose project of a crew', value => typeof value === 'string' && COMPOSE_PROJECT.test(value)),
      ports: json('an object of port numbers', value => isObject(value) && Object.values(value).every(port => Number.isInteger(port) && port >= 1 && port <= 65535)),
      status: oneOf(['up', 'down', 'failed']),
    },
  },
  events: {
    fields: { id: whole(1), run_id: matches('uuid'), at: time, actor, kind: string(1, 64, true), subject: string(0, 64, true), detail: string(0, OWNER_QUESTION_DETAIL) },
    // JSON escaping can expand a 1000-character reason to six times its original length.
    rules: row => {
      const limit = ['owner_question', 'staffing_estimate', READY_KIND].includes(row.kind) ? OWNER_QUESTION_DETAIL : LONG_DETAILS.has(row.kind) ? STAFFING_DETAIL : 2000;
      return [row.detail.length > limit && ['detail', `must not exceed ${limit} characters`]];
    },
  },
  counters: { fields: { run_id: matches('uuid'), name: string(1, 32, true), next: whole(1) } },
  // Shared by all runs: what a CLI announced in the run named here.
  provider_cooldowns: { fields: { provider: oneOf(PROVIDERS), until: time, source_run_id: matches('uuid'), updated_at: time } },
};

const tableOf = table => {
  demand(Object.hasOwn(TABLES, table), 'no such table of crew.db');
  return TABLES[table];
};

function hydrate(table, { _row, ...stored }) {
  const { fields, rules = () => [] } = tableOf(table);
  const refuse = (field, what) => new Error(`crew.db: ${table} row ${_row}: ${field} ${what}`);
  const row = {};
  for (const [field, check] of Object.entries(fields)) {
    const found = check(stored[field]);
    if (found) throw refuse(field, found.what);
    row[field] = check.json ? JSON.parse(stored[field]) : stored[field];
  }
  const broken = rules(row).find(Boolean);
  if (broken) throw refuse(...broken);
  return row;
}

/** `where` holds equal-to conditions on columns the table has. */
function condition(table, where) {
  const names = Object.keys(where);
  demand(names.every(name => Object.hasOwn(tableOf(table).fields, name)), 'a condition names a column of the table');
  return { sql: names.length ? ` WHERE ${names.map(name => `${name} = ?`).join(' AND ')}` : '', values: names.map(name => where[name]) };
}

export function readRows(db, table, where = {}) {
  const { sql, values } = condition(table, where);
  return db.prepare(`SELECT rowid AS _row, * FROM ${table}${sql} ORDER BY rowid`).all(...values).map(row => hydrate(table, row));
}

// Called inside a read transaction. Hydrate only the runs on the requested page.
export function readRunPage(db, { page, size, direction, status }) {
  const where = status === null ? '' : 'WHERE status = ?';
  const params = status === null ? [] : [status];
  const total = db.prepare(`SELECT count(*) FROM crew_runs ${where}`).pluck().get(...params);
  demand(Number.isSafeInteger(total) && total >= 0, 'crew_runs: expected a non-negative count');
  const order = direction === 'asc' ? 'ASC' : 'DESC';
  const rows = db.prepare(`SELECT rowid AS _row, * FROM crew_runs ${where}
    ORDER BY created_at ${order}, id ASC LIMIT ? OFFSET ?`).all(...params, size, page * size);
  return { total, runs: rows.map(row => hydrate('crew_runs', row)) };
}

const stored = (table, field, value) => (tableOf(table).fields[field].json && typeof value !== 'string' ? JSON.stringify(value) : value);

export function insert(db, table, row) {
  const names = Object.keys(row);
  demand(names.every(name => Object.hasOwn(tableOf(table).fields, name)), 'a row has only columns of the table');
  db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
    .run(...names.map(name => stored(table, name, row[name])));
}

export function remove(db, table, where) {
  const { sql, values } = condition(table, where);
  demand(sql !== '', 'a removal names its rows');
  return db.prepare(`DELETE FROM ${table}${sql}`).run(...values).changes;
}

export function update(db, table, where, changes) {
  const { sql, values } = condition(table, where);
  const names = Object.keys(changes);
  demand(sql !== '' && names.length > 0 && names.every(name => Object.hasOwn(tableOf(table).fields, name)), 'an update names a row and columns of the table');
  db.prepare(`UPDATE ${table} SET ${names.map(name => `${name} = ?`).join(', ')}${sql}`)
    .run(...names.map(name => stored(table, name, changes[name])), ...values);
}
