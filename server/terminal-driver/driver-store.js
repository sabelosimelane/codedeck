// The drivers and their turns in SQLite. Every read is guarded and every change is one short
// transaction that re-reads what it wrote: a change that would not read back is rolled back.
import { randomUUID } from 'node:crypto';
import { readDriverQuestion } from '../../shared/driver-attention.mjs';
import { DRIVER_LIMITS, integerError, requireValid, textError, uuidError } from '../../shared/terminal-driver.mjs';
import { ensureDriverSchema, requireDatabase } from './driver-schema.js';
import { DriverRecordError, hydrateDriver, hydrateTurn, orderedTurns, withTurns } from './driver-records.js';
import { secretError } from './redaction.js';

export { ensureDriverSchema, DriverRecordError, hydrateDriver, hydrateTurn };

/** Another Start for this terminal committed first. */
export class DriverAlreadyActiveError extends Error {
  constructor() {
    super('This terminal is already driven');
    this.name = 'DriverAlreadyActiveError';
  }
}

const TURN_ROWS = `SELECT t.*, q.message, q.answered_at
  FROM terminal_driver_turns t LEFT JOIN terminal_driver_questions q ON q.driver_id = t.driver_id AND q.seq = t.seq`;

// One statement for a whole page: what the turns of each driver add up to, and which one is last.
// A turn is open while it is unsettled: a pending prompt, one in doubt that the owner was not asked
// about, a question without an answer, and a closing turn. Only the last one may be.
const TOTALS = `
  WITH read AS (
    ${TURN_ROWS} WHERE t.driver_id IN (SELECT value FROM json_each(?))
  ), marked AS (
    SELECT *, CASE
      WHEN message IS NOT NULL THEN answered_at IS NULL
      WHEN status IN ('unconfirmed', 'not_accepted') THEN lead(message) OVER (PARTITION BY driver_id ORDER BY seq) IS NULL
      ELSE status <> 'sent' END AS open
    FROM read
  )
  SELECT t.*, last.action AS last_action, last.status AS last_status, last.open AS last_open,
    last.created_at AS last_created_at, last.message AS last_message, last.answered_at AS last_answered_at
  FROM (
    SELECT driver_id, count(*) AS turns, min(seq) AS first_seq, max(seq) AS last_seq,
      min(created_at) AS first_at, max(max(created_at, coalesce(answered_at, ''))) AS last_at,
      count(*) FILTER (WHERE action = 'prompt') AS prompts, sum(open) AS open_turns,
      count(*) FILTER (WHERE message IS NOT NULL AND action <> 'ask_owner') AS stray_questions
    FROM marked GROUP BY driver_id
  ) t JOIN marked last ON last.driver_id = t.driver_id AND last.seq = t.last_seq`;

const SNAPSHOT_COLUMNS = {
  sessionId: 'session_id', incarnationId: 'incarnation_id', paneId: 'pane_id', agentCli: 'agent_cli', objective: 'objective',
  agentId: 'agent_id', agentName: 'agent_name', agentRevision: 'agent_revision', effort: 'effort', promptCap: 'prompt_cap',
};
const COLUMNS = [
  'id', ...Object.values(SNAPSHOT_COLUMNS), 'discard_count', 'state', 'stop_reason', 'message', 'created_at', 'stopped_at',
];
const SORT_COLUMNS = { createdAt: 'created_at', sessionId: 'session_id' };
// What becomes of a prompt nobody saw taken up.
const IN_DOUBT = ['unconfirmed', 'not_accepted'];
const CLOSING_ACTION = { needs_owner: 'ask_owner', end_state_reached: 'done' };

// Rows of [session ID, incarnation] that are live now.
const IS_CURRENT = "(session_id, incarnation_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(@live))";
const IS_COVERED = 'session_id IN (SELECT value FROM json_each(@covered))';

function driverWhere({ sessionId, state }) {
  const where = ['1 = 1'];
  if (sessionId !== undefined) where.push('session_id = @sessionId');
  if (state !== undefined) where.push('state = @state');
  return where.join(' AND ');
}

const direction = value => {
  if (value !== 'asc' && value !== 'desc') throw new Error('terminal driver store: direction must be asc or desc');
  return value.toUpperCase();
};

function requireSafeText(entity, driverId, column, field, value) {
  const error = textError(field, value) ?? secretError(value);
  if (error !== null) throw new DriverRecordError(entity, driverId, column, error);
}

export function createDriverStore(db, { now = () => new Date().toISOString() } = {}) {
  requireDatabase(db);
  ensureDriverSchema(db);

  const byId = db.prepare('SELECT * FROM terminal_drivers WHERE id = ?');
  const totalsFor = db.prepare(TOTALS);
  const activeFor = db.prepare("SELECT 1 FROM terminal_drivers WHERE session_id = ? AND state = 'driving'");
  const insertDriver = db.prepare(`INSERT INTO terminal_drivers (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(name => `@${name}`).join(', ')})`);
  const insertTurn = db.prepare('INSERT INTO terminal_driver_turns (driver_id, seq, action, prompt, reason, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const settleTurn = db.prepare("UPDATE terminal_driver_turns SET status = ? WHERE driver_id = ? AND seq = ? AND status = 'pending'");
  const insertQuestion = db.prepare('INSERT INTO terminal_driver_questions (driver_id, seq, message, answered_at) VALUES (?, ?, ?, NULL)');
  const answerQuestion = db.prepare('UPDATE terminal_driver_questions SET answered_at = ? WHERE driver_id = ? AND seq = ? AND answered_at IS NULL');
  const insertReply = db.prepare('INSERT INTO terminal_driver_replies (driver_id, seq, answer) VALUES (?, ?, ?)');
  const readReply = db.prepare(`SELECT r.*, t.action, t.prompt, t.reason, t.status, t.created_at, q.message, q.answered_at
    FROM terminal_driver_replies r
    LEFT JOIN terminal_driver_questions q USING (driver_id, seq)
    LEFT JOIN terminal_driver_turns t USING (driver_id, seq)
    WHERE r.driver_id = ? AND r.seq = ?`);
  const setDiscards = db.prepare('UPDATE terminal_drivers SET discard_count = ? WHERE id = ?');
  const setStopped = db.prepare("UPDATE terminal_drivers SET state = 'stopped', stop_reason = ?, message = ?, discard_count = ?, stopped_at = ? WHERE id = ? AND state = 'driving'");
  const allActive = db.prepare("SELECT * FROM terminal_drivers WHERE state = 'driving' ORDER BY created_at, id");
  const allTurns = db.prepare(`${TURN_ROWS} WHERE t.driver_id = ? ORDER BY t.seq`);

  const readTotals = ids => new Map(totalsFor.all(JSON.stringify(ids)).map(totals => [totals.driver_id, totals]));

  /** The driver and the time of its newest row, or null. */
  function read(id) {
    requireValid('terminal driver', 'id', uuidError(id));
    const row = byId.get(id);
    if (row === undefined) return null;
    const totals = readTotals([id]).get(id);
    const driver = withTurns(hydrateDriver(row), totals);
    return { driver, latestAt: totals?.last_at ?? driver.createdAt };
  }
  const get = id => read(id)?.driver ?? null;

  function requireReplyTarget(id, seq) {
    requireValid('terminal driver', 'id', uuidError(id));
    requireValid('terminal driver', 'seq', integerError(seq, 1));
  }

  /** Only direct replies have words on record. Validate the associated question on every read. */
  function replyFor(id, seq) {
    requireReplyTarget(id, seq);
    const row = readReply.get(id, seq);
    if (row === undefined) return null;
    const turn = hydrateTurn(row);
    if (row.answered_at === null || !readDriverQuestion(turn.message)) {
      throw new DriverRecordError('terminal_driver_replies', id, 'seq', 'Must belong to an answered decision');
    }
    requireSafeText('terminal_driver_replies', id, 'answer', 'reason', row.answer);
    return row.answer;
  }

  /** Runs `change` on a driver that is still driving. `applied` says whether it took effect; the driver is what is stored now. */
  const update = db.transaction((id, change) => {
    const current = read(id);
    if (current === null) return { applied: false, driver: null };
    if (current.driver.state !== 'driving') return { applied: false, driver: current.driver };
    // A clock set back must not put a row before the one it follows.
    const stamp = [now(), current.latestAt].sort().at(-1);
    const applied = change(current.driver, stamp);
    return { applied, driver: get(id) };
  }).immediate;

  const requireSeq = value => requireValid('terminal driver', 'lastSeq', integerError(value, 0));
  const isNext = (driver, lastSeq) => driver.lastSeq === lastSeq && !driver.pending && driver.question === null;

  const insertStarted = db.transaction(prepare => {
    const snapshot = prepare({ isDriven: sessionId => activeFor.get(sessionId) !== undefined });
    const fields = Object.keys(SNAPSHOT_COLUMNS);
    if (Object.keys(snapshot).length !== fields.length || !fields.every(field => Object.hasOwn(snapshot, field))) {
      throw new Error(`terminal driver snapshot: must have exactly the fields ${fields.join(', ')}`);
    }
    const row = {
      id: randomUUID(),
      ...Object.fromEntries(fields.map(field => [SNAPSHOT_COLUMNS[field], snapshot[field]])),
      discard_count: 0, state: 'driving', stop_reason: null, message: null, created_at: now(), stopped_at: null,
    };
    hydrateDriver(row);
    requireSafeText('terminal_drivers', row.id, 'objective', 'objective', row.objective);
    requireSafeText('terminal_drivers', row.id, 'agent_name', 'agentName', row.agent_name);
    try {
      insertDriver.run(row);
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') throw new DriverAlreadyActiveError();
      throw error;
    }
    return get(row.id);
  }).immediate;

  const readPage = db.transaction((query, live) => {
    const { currentTerminal } = query.filters;
    const where = driverWhere(query.filters);
    const params = {
      ...query.filters,
      live: JSON.stringify([...live].filter(([, identity]) => identity !== null).map(([sessionId, identity]) => [sessionId, identity.incarnationId])),
      covered: JSON.stringify([...live.keys()]),
    };
    const matches = currentTerminal === undefined ? '1 = 1' : currentTerminal ? IS_CURRENT : `NOT ${IS_CURRENT}`;
    const { total, uncovered } = db.prepare(`SELECT count(*) FILTER (WHERE ${matches}) AS total, count(*) FILTER (WHERE NOT ${IS_COVERED}) AS uncovered FROM terminal_drivers WHERE ${where}`).get(params);
    // Without every identity the filter would count a live terminal as a replaced one.
    if (currentTerminal !== undefined && uncovered > 0) return { missing: sessions(query).filter(sessionId => !live.has(sessionId)) };
    const rows = db.prepare(`SELECT * FROM terminal_drivers WHERE ${where} AND ${matches} ${pageClause(query)}`).all(pageParams(query, params));
    const missing = [...new Set(rows.map(row => row.session_id))].filter(sessionId => !live.has(sessionId));
    if (missing.length > 0) return { missing };
    const totals = readTotals(rows.map(row => row.id));
    return { missing: [], total, drivers: rows.map(row => withTurns(hydrateDriver(row), totals.get(row.id))) };
  });

  const pageClause = query => {
    const column = SORT_COLUMNS[query.field];
    if (column === undefined) throw new Error('terminal driver store: unknown sort field');
    return `ORDER BY ${column} ${direction(query.direction)}, id ASC LIMIT @limit OFFSET @offset`;
  };
  const pageParams = (query, params) => ({ ...params, limit: query.size, offset: query.page * query.size });

  /** The terminals whose identity a page of this query depends on. */
  function sessions(query) {
    const where = driverWhere(query.filters);
    const rows = query.filters.currentTerminal === undefined
      ? db.prepare(`SELECT DISTINCT session_id FROM (SELECT session_id FROM terminal_drivers WHERE ${where} ${pageClause(query)})`).all(pageParams(query, query.filters))
      : db.prepare(`SELECT DISTINCT session_id FROM terminal_drivers WHERE ${where}`).all(query.filters);
    return rows.map(row => {
      const error = textError('sessionId', row.session_id);
      if (error !== null) throw new DriverRecordError('terminal_drivers', null, 'session_id', error);
      return row.session_id;
    });
  }

  const readHistory = db.transaction(id => {
    const driver = get(id);
    return driver === null ? null : { driver, turns: orderedTurns(driver, allTurns.all(id)) };
  });

  const readActive = db.transaction(() => {
    const rows = allActive.all();
    const totals = readTotals(rows.map(row => row.id));
    return rows.map(row => withTurns(hydrateDriver(row), totals.get(row.id)));
  });

  /**
   * The driver cannot go on without its owner. It stays on, and nothing else is recorded for it
   * before `resume` or `reply`. A prompt still pending is settled in the same commit, as `input` says.
   */
  function ask(id, { lastSeq, message, reason, input = null }) {
    requireSeq(lastSeq);
    if (input !== null && !IN_DOUBT.includes(input)) throw new Error(`terminal driver store: input must be null, ${IN_DOUBT.join(' or ')}`);
    requireSafeText('terminal_driver_questions', id, 'message', 'message', message);
    requireSafeText('terminal_driver_turns', id, 'reason', 'reason', reason);
    return update(id, (driver, stamp) => {
      if (driver.lastSeq !== lastSeq || driver.question !== null || driver.pending !== (input !== null)) return false;
      if (input !== null) settleTurn.run(input, id, lastSeq);
      insertTurn.run(id, lastSeq + 1, 'ask_owner', null, reason, 'applied', stamp);
      insertQuestion.run(id, lastSeq + 1, message);
      setDiscards.run(0, id);
      return true;
    });
  }

  // The caller may log and watch recovered drivers only after the whole batch commits.
  const recoverPending = db.transaction(({ message, reason, input }) => {
    requireSafeText('terminal_driver_questions', null, 'message', 'message', message);
    requireSafeText('terminal_driver_turns', null, 'reason', 'reason', reason);
    if (input !== 'unconfirmed') throw new Error('terminal driver store: recovery input must be unconfirmed');
    return readActive().map(driver => {
      if (!driver.pending) return { driver, interrupted: false };
      const asked = ask(driver.id, { lastSeq: driver.lastSeq, message, reason, input });
      if (!asked.applied) throw new Error(`terminal driver store: failed to recover driver ${driver.id}`);
      return { driver: asked.driver, interrupted: true };
    });
  }).immediate;

  const readTurns = db.transaction((id, query) => {
    if (get(id) === null) return null;
    const where = ['t.driver_id = @id', ...['action', 'status'].filter(name => query.filters[name] !== undefined).map(name => `t.${name} = @${name}`)].join(' AND ');
    const params = { id, ...query.filters };
    const { total } = db.prepare(`SELECT count(*) AS total FROM terminal_driver_turns t WHERE ${where}`).get(params);
    const rows = db.prepare(`${TURN_ROWS} WHERE ${where} ORDER BY t.seq ${direction(query.direction)} LIMIT @limit OFFSET @offset`).all(pageParams(query, params));
    return { total, turns: rows.map(hydrateTurn) };
  });

  return {
    get,
    replyFor,
    /** `{ driver, turns }` with the whole history checked in order, or null. */
    history: id => readHistory(id),
    /** Every driver that is still driving, oldest first. One bad row fails them all. */
    active: () => readActive(),
    recoverPending,
    sessions,
    /**
     * One page from one snapshot: `{ total, drivers, missing: [] }`. `live` maps a session ID to its
     * identity now, or null. When it lacks a terminal the page needs, only `missing` is returned.
     */
    page: (query, live) => readPage(query, live),
    /** One page of a driver's turns, `{ total, turns }`, or null for an unknown driver. */
    turns: (id, query) => readTurns(id, query),

    /** `prepare({ isDriven })` runs inside the transaction: it re-checks what it must and returns the snapshot, or throws. */
    start: prepare => insertStarted(prepare),

    /** Counts a decision that came too late. The last one of the limit is not counted but asked about. */
    discard(id, { lastSeq }) {
      requireSeq(lastSeq);
      return update(id, driver => {
        if (!isNext(driver, lastSeq) || driver.discardCount + 1 >= DRIVER_LIMITS.discards) return false;
        setDiscards.run(driver.discardCount + 1, id);
        return true;
      });
    },

    ask,

    /** The terminal went on from the question with this number: the driver may, too. */
    resume(id, seq) {
      requireValid('terminal driver', 'seq', integerError(seq, 1));
      return update(id, (_driver, stamp) => answerQuestion.run(stamp, id, seq).changes === 1);
    },

    /** Answer this exact open decision once, without spending a driver prompt. */
    reply(id, seq, answer) {
      requireReplyTarget(id, seq);
      requireSafeText('terminal_driver_replies', id, 'answer', 'reason', answer);
      return update(id, (driver, stamp) => {
        if (driver.question?.seq !== seq || !readDriverQuestion(driver.question.message)) return false;
        if (answerQuestion.run(stamp, id, seq).changes !== 1) return false;
        insertReply.run(id, seq, answer);
        if (replyFor(id, seq) !== answer) {
          throw new DriverRecordError('terminal_driver_replies', id, 'answer', 'Must match the submitted reply');
        }
        return true;
      });
    },

    /** Records a prompt before any of it is typed. */
    reserve(id, { lastSeq, prompt, reason }) {
      requireSeq(lastSeq);
      requireSafeText('terminal_driver_turns', id, 'prompt', 'prompt', prompt);
      requireSafeText('terminal_driver_turns', id, 'reason', 'reason', reason);
      return update(id, (driver, stamp) => {
        if (!isNext(driver, lastSeq) || driver.promptsSent >= driver.promptCap) return false;
        insertTurn.run(id, lastSeq + 1, 'prompt', prompt, reason, 'pending', stamp);
        setDiscards.run(0, id);
        return true;
      });
    },

    /** The agent started on the pending prompt. */
    accept(id, seq) {
      requireValid('terminal driver', 'seq', integerError(seq, 1));
      return update(id, () => settleTurn.run('sent', id, seq).changes === 1);
    },

    /**
     * Closes a driver; the first stop wins. `closing` is the final turn, `{ lastSeq, reason }`, of an
     * answer that hands back or reports the end. A prompt still pending is left unconfirmed, or not
     * accepted when that is the reason to stop.
     */
    stop(id, { reason, message, closing = null }) {
      const action = CLOSING_ACTION[reason] ?? null;
      if ((action === null) !== (closing === null)) throw new Error('terminal driver store: closing belongs to needs_owner and end_state_reached only');
      if (message !== null) requireSafeText('terminal_drivers', id, 'message', 'message', message);
      if (closing !== null) {
        requireSeq(closing.lastSeq);
        requireSafeText('terminal_driver_turns', id, 'reason', 'reason', closing.reason);
      }
      return update(id, (driver, stamp) => {
        if (closing !== null) {
          if (!isNext(driver, closing.lastSeq)) return false;
          insertTurn.run(id, closing.lastSeq + 1, action, null, closing.reason, 'applied', stamp);
        } else if (driver.pending) {
          settleTurn.run(reason === 'prompt_not_accepted' ? 'not_accepted' : 'unconfirmed', id, driver.lastSeq);
        }
        setStopped.run(reason, message, closing === null ? driver.discardCount : 0, stamp, id);
        return true;
      });
    },
  };
}
