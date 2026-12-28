// The terminal driver's tables and indexes, in creation order.
const DEFINITIONS = [
  ['terminal_drivers', `CREATE TABLE terminal_drivers (
    id TEXT NOT NULL PRIMARY KEY,
    session_id TEXT NOT NULL,
    incarnation_id TEXT NOT NULL,
    pane_id TEXT NOT NULL,
    agent_cli TEXT NOT NULL,
    objective TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    agent_name TEXT NOT NULL,
    agent_revision INTEGER NOT NULL CHECK (agent_revision >= 1),
    effort TEXT,
    prompt_cap INTEGER NOT NULL CHECK (prompt_cap BETWEEN 1 AND 50),
    discard_count INTEGER NOT NULL CHECK (discard_count BETWEEN 0 AND 3),
    state TEXT NOT NULL CHECK (state IN ('driving','stopped')),
    stop_reason TEXT CHECK (stop_reason IN ('owner','needs_owner','end_state_reached','prompt_cap','no_progress','prompt_not_accepted','terminal_changing','session_ended','driver_failed')),
    message TEXT,
    created_at TEXT NOT NULL,
    stopped_at TEXT,
    CHECK ((state = 'stopped') = (stop_reason IS NOT NULL)),
    CHECK ((state = 'stopped') = (stopped_at IS NOT NULL)),
    CHECK ((message IS NULL) = (stop_reason IS NULL OR stop_reason = 'owner')),
    CHECK ((discard_count = 3) = (stop_reason IS 'terminal_changing'))
  )`],
  ['terminal_driver_turns', `CREATE TABLE terminal_driver_turns (
    driver_id TEXT NOT NULL REFERENCES terminal_drivers(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    action TEXT NOT NULL CHECK (action IN ('prompt','ask_owner','done')),
    prompt TEXT,
    reason TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','sent','unconfirmed','not_accepted','applied')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (driver_id, seq),
    CHECK ((action = 'prompt') = (prompt IS NOT NULL)),
    CHECK ((action = 'prompt') = (status <> 'applied'))
  )`],
  ['terminal_driver_settings', `CREATE TABLE terminal_driver_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    value TEXT NOT NULL
  )`],
  ['terminal_driver_questions', `CREATE TABLE terminal_driver_questions (
    driver_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    message TEXT NOT NULL,
    answered_at TEXT,
    PRIMARY KEY (driver_id, seq),
    FOREIGN KEY (driver_id, seq) REFERENCES terminal_driver_turns(driver_id, seq) ON DELETE CASCADE
  )`],
  ['terminal_driver_replies', `CREATE TABLE terminal_driver_replies (
    driver_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    answer TEXT NOT NULL,
    PRIMARY KEY (driver_id, seq),
    FOREIGN KEY (driver_id, seq) REFERENCES terminal_driver_questions(driver_id, seq) ON DELETE CASCADE
  )`],
  ['terminal_drivers_session', 'CREATE INDEX terminal_drivers_session ON terminal_drivers (session_id)'],
  ['terminal_drivers_driving', "CREATE UNIQUE INDEX terminal_drivers_driving ON terminal_drivers (session_id) WHERE state = 'driving'"],
  ['terminal_drivers_created', 'CREATE INDEX terminal_drivers_created ON terminal_drivers (created_at DESC, id ASC)'],
];

const collapse = sql => sql.replace(/\s+/g, ' ').trim();

export function requireDatabase(db) {
  if (typeof db?.prepare !== 'function' || typeof db?.transaction !== 'function' || typeof db?.pragma !== 'function') {
    throw new Error('terminal driver schema: a database handle is required');
  }
}

/** Creates the schema in a database that has none of it, or adds what came later. Any other partial or different one is refused, never repaired. */
export function ensureDriverSchema(db) {
  requireDatabase(db);
  if (db.pragma('foreign_keys', { simple: true }) !== 1) throw new Error('terminal driver schema: foreign keys must be enforced on this connection');
  db.transaction(() => {
    const read = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?');
    const found = DEFINITIONS.map(([name]) => read.get(name)?.sql ?? null);
    if (found.every(sql => sql === null)) {
      for (const [, sql] of DEFINITIONS) db.exec(sql);
      return;
    }
    // Older databases lack replies, or both questions and replies. Replies without questions are invalid.
    const needsReplies = found[DEFINITIONS.findIndex(([name]) => name === 'terminal_driver_replies')] === null;
    DEFINITIONS.forEach(([name, sql], index) => {
      if (needsReplies && found[index] === null && (name === 'terminal_driver_questions' || name === 'terminal_driver_replies')) {
        db.exec(sql);
        return;
      }
      if (found[index] === null || collapse(found[index]) !== collapse(sql)) {
        throw new Error(`terminal driver schema: ${name} does not match this version of CodeDeck`);
      }
    });
  }).immediate();
}
