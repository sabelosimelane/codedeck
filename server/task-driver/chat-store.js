// What the owner asked a task driver about its run, and what it answered. Kept apart from the turns.
import { DRIVER_CHAT_FAILURES, DRIVER_CHAT_STATUSES, integerError, textError, timestampError, uuidError } from '../../shared/terminal-driver.mjs';
import { secretError } from '../terminal-driver/redaction.js';
import { ensureTaskDriverSchema } from './schema.js';
import { TaskDriverRecordError } from './store.js';

const CHATS = 'task_driver_chats';
const memberError = (list, value) => (list.includes(value) ? null : 'Must be a known value');
const nullError = value => (value === null ? null : 'Must be null for this status');

function check(driverId, field, error) {
  if (error !== null) throw new TaskDriverRecordError(CHATS, driverId, field, error);
}

function hydrateExchange(row) {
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

export function createTaskDriverChatStore(db, { now = () => new Date().toISOString() } = {}) {
  ensureTaskDriverSchema(db);
  const one = db.prepare(`SELECT * FROM ${CHATS} WHERE driver_id = ? AND seq = ?`);
  const latest = db.prepare(`SELECT * FROM ${CHATS} WHERE driver_id = ? ORDER BY seq DESC LIMIT ?`);
  const all = db.prepare(`SELECT * FROM ${CHATS} WHERE driver_id = ? ORDER BY seq`);
  const insert = db.prepare(`INSERT INTO ${CHATS} (driver_id, seq, question, status, created_at) VALUES (?, ?, ?, 'pending', ?)`);
  const settle = db.prepare(`UPDATE ${CHATS} SET status = ?, answer = ?, failure = ?, settled_at = max(created_at, ?) WHERE driver_id = ? AND seq = ? AND status = 'pending'`);
  const interrupt = db.prepare(`UPDATE ${CHATS} SET status = 'failed', failure = 'interrupted', settled_at = max(created_at, ?) WHERE status = 'pending'`);

  return {
    ask: db.transaction((id, question) => {
      requireWritten(id, 'question', 'chatQuestion', question);
      const [last] = latest.all(id, 1).map(hydrateExchange);
      if (last?.status === 'pending') return null;
      const seq = (last?.seq ?? 0) + 1;
      insert.run(id, seq, question, now());
      return hydrateExchange(one.get(id, seq));
    }).immediate,
    answer(id, seq, answer) {
      requireWritten(id, 'answer', 'chatAnswer', answer);
      return settle.run('answered', answer, null, now(), id, seq).changes === 1;
    },
    fail(id, seq, failure) {
      check(id, 'failure', memberError(DRIVER_CHAT_FAILURES, failure));
      return settle.run('failed', null, failure, now(), id, seq).changes === 1;
    },
    interruptPending: () => interrupt.run(now()).changes,
    recent: (id, count) => latest.all(id, count).map(hydrateExchange).reverse(),
    list: id => all.all(id).map(hydrateExchange),
  };
}
