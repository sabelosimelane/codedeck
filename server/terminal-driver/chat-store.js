// What the owner asked a driver about its session, and what it answered. It is kept apart from the
// driver's turns: nothing here is read for a decision, and nothing here changes a driver.
import { DRIVER_CHAT_FAILURES, DRIVER_CHAT_STATUSES, integerError, textError, timestampError, uuidError } from '../../shared/terminal-driver.mjs';
import { ensureDriverSchema } from './driver-schema.js';
import { DriverRecordError } from './driver-records.js';
import { secretError } from './redaction.js';

const CHATS = 'terminal_driver_chats';
const memberError = (list, value) => (list.includes(value) ? null : 'Must be a known value');
const nullError = value => (value === null ? null : 'Must be null for this status');

function check(driverId, field, error) {
  if (error !== null) throw new DriverRecordError(CHATS, driverId, field, error);
}

export function hydrateExchange(row) {
  check(null, 'driver_id', uuidError(row?.driver_id));
  const { driver_id: driverId, seq, question, status, answer, failure, created_at: createdAt, settled_at: settledAt } = row;
  check(driverId, 'seq', integerError(seq, 1));
  check(driverId, 'question', textError('chatQuestion', question));
  check(driverId, 'status', memberError(DRIVER_CHAT_STATUSES, status));
  check(driverId, 'answer', status === 'answered' ? textError('chatAnswer', answer) : nullError(answer));
  check(driverId, 'failure', status === 'failed' ? memberError(DRIVER_CHAT_FAILURES, failure) : nullError(failure));
  check(driverId, 'created_at', timestampError(createdAt));
  check(driverId, 'settled_at', status === 'pending' ? nullError(settledAt) : timestampError(settledAt));
  check(driverId, 'settled_at', settledAt === null || settledAt >= createdAt ? null : 'Must not be before the question');
  return { driverId, seq, question, status, answer, failure, createdAt, settledAt };
}

const requireWritten = (driverId, field, name, value) => check(driverId, field, textError(name, value) ?? secretError(value));

export function createChatStore(db, { now = () => new Date().toISOString() } = {}) {
  ensureDriverSchema(db);
  const one = db.prepare(`SELECT * FROM ${CHATS} WHERE driver_id = ? AND seq = ?`);
  const latest = db.prepare(`SELECT * FROM ${CHATS} WHERE driver_id = ? ORDER BY seq DESC LIMIT ?`);
  const insert = db.prepare(`INSERT INTO ${CHATS} (driver_id, seq, question, status, created_at) VALUES (?, ?, ?, 'pending', ?)`);
  // max(): a clock set back must not put an answer before its question.
  const settle = db.prepare(`UPDATE ${CHATS} SET status = ?, answer = ?, failure = ?, settled_at = max(created_at, ?) WHERE driver_id = ? AND seq = ? AND status = 'pending'`);
  const interrupt = db.prepare(`UPDATE ${CHATS} SET status = 'failed', failure = 'interrupted', settled_at = max(created_at, ?) WHERE status = 'pending'`);

  const readPage = db.transaction((id, { page, size, direction, filters }) => {
    if (direction !== 'asc' && direction !== 'desc') throw new Error('terminal driver chat store: direction must be asc or desc');
    const where = `driver_id = @id${filters.status === undefined ? '' : ' AND status = @status'}`;
    const params = { id, ...filters };
    const { total } = db.prepare(`SELECT count(*) AS total FROM ${CHATS} WHERE ${where}`).get(params);
    const rows = db.prepare(`SELECT * FROM ${CHATS} WHERE ${where} ORDER BY seq ${direction.toUpperCase()} LIMIT @limit OFFSET @offset`).all({ ...params, limit: size, offset: page * size });
    return { total, exchanges: rows.map(hydrateExchange) };
  });

  return {
    /** The new question, waiting for its answer, or null while an earlier one still waits. */
    ask: db.transaction((id, question) => {
      requireWritten(id, 'question', 'chatQuestion', question);
      const [last] = latest.all(id, 1).map(hydrateExchange);
      if (last?.status === 'pending') return null;
      const seq = (last?.seq ?? 0) + 1;
      insert.run(id, seq, question, now());
      return hydrateExchange(one.get(id, seq));
    }).immediate,

    /** True when this settled the question; the first settlement wins. */
    answer(id, seq, answer) {
      requireWritten(id, 'answer', 'chatAnswer', answer);
      return settle.run('answered', answer, null, now(), id, seq).changes === 1;
    },
    fail(id, seq, failure) {
      check(id, 'failure', memberError(DRIVER_CHAT_FAILURES, failure));
      return settle.run('failed', null, failure, now(), id, seq).changes === 1;
    },
    /** Closes what the last process left without an answer. Nothing is asked again. */
    interruptPending: () => interrupt.run(now()).changes,

    /** The last `count` exchanges, oldest first. */
    recent: (id, count) => latest.all(id, count).map(hydrateExchange).reverse(),
    page: (id, query) => readPage(id, query),
  };
}
