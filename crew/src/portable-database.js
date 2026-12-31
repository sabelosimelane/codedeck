// Node's built-in SQLite avoids shipping a native binary for the CodeDeck machine to a different OS.
// Only the synchronous calls used by the Crew board and the read-only journal are supported.
import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';

function sql(text) {
  if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw TypeError('Expected non-empty SQL');
  return text;
}

export default class Database {
  #db;
  constructor(file, options = {}) {
    if (typeof file !== 'string' || !file.trim() || file.includes('\0')) throw TypeError('Invalid database file');
    if (!options || Object.getPrototypeOf(options) !== Object.prototype) throw TypeError('Invalid database options');
    for (const [name, value] of Object.entries(options)) {
      if (!['readonly', 'fileMustExist'].includes(name) || typeof value !== 'boolean') throw TypeError('Invalid database option ' + name);
    }
    if ((options.readonly || options.fileMustExist) && !statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw Error('Database file must exist');
    }
    this.#db = new DatabaseSync(file, { readOnly: options.readonly === true });
    this.#db.exec('PRAGMA busy_timeout=5000');
  }
  close() { if (this.#db.isOpen) this.#db.close(); }
  exec(text) { this.#db.exec(sql(text)); return this; }
  pragma(text) { return this.prepare('PRAGMA ' + sql(text)).all(); }
  prepare(text) {
    const query = this.#db.prepare(sql(text));
    let scalar = false;
    const row = item => item === undefined ? undefined : scalar ? Object.values(item)[0] : { ...item };
    return {
      pluck(value = true) {
        if (typeof value !== 'boolean') throw TypeError('pluck requires a boolean');
        scalar = value;
        return this;
      },
      get: (...args) => row(query.get(...args)),
      all: (...args) => query.all(...args).map(row),
      run: (...args) => query.run(...args),
    };
  }
  transaction(work) {
    if (typeof work !== 'function') throw TypeError('transaction requires a function');
    const db = this.#db;
    const wrap = begin => function (...args) {
      const nested = db.isTransaction;
      db.exec(nested ? 'SAVEPOINT crew_nested' : begin);
      try {
        const result = work.apply(this, args);
        if (typeof result?.then === 'function') throw TypeError('transaction must be synchronous');
        db.exec(nested ? 'RELEASE crew_nested' : 'COMMIT');
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec(nested ? 'ROLLBACK TO crew_nested; RELEASE crew_nested' : 'ROLLBACK');
        throw error;
      }
    };
    return Object.assign(wrap('BEGIN'), { immediate: wrap('BEGIN IMMEDIATE') });
  }
}
