// Tables of the task-scoped driver. Separate from the one-terminal driver.
const DEFINITIONS = [
  ['task_drivers', `CREATE TABLE task_drivers (
    id TEXT NOT NULL PRIMARY KEY,
    task_id TEXT NOT NULL,
    project TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    objective TEXT NOT NULL,
    outline TEXT NOT NULL,
    driver_agent_id TEXT NOT NULL,
    driver_agent_name TEXT NOT NULL,
    driver_agent_revision INTEGER NOT NULL CHECK (driver_agent_revision >= 1),
    driver_effort TEXT,
    prompt_cap INTEGER NOT NULL CHECK (prompt_cap BETWEEN 1 AND 50),
    prompts_sent INTEGER NOT NULL CHECK (prompts_sent >= 0),
    review_accepted INTEGER NOT NULL CHECK (review_accepted IN (0, 1)),
    state TEXT NOT NULL CHECK (state IN ('driving','stopped')),
    activity TEXT CHECK (activity IN ('waiting_for_agent','deciding','sending','launching','blocked')),
    stop_reason TEXT CHECK (stop_reason IN ('owner','end_state_reached','session_ended','driver_failed','task_ended')),
    message TEXT,
    created_at TEXT NOT NULL,
    stopped_at TEXT,
    CHECK ((state = 'stopped') = (stop_reason IS NOT NULL)),
    CHECK ((state = 'stopped') = (stopped_at IS NOT NULL)),
    CHECK ((state = 'driving') = (activity IS NOT NULL)),
    CHECK (prompts_sent <= prompt_cap)
  )`],
  ['task_driver_workers', `CREATE TABLE task_driver_workers (
    driver_id TEXT NOT NULL REFERENCES task_drivers(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('investigator','fixer','reviewer')),
    agent_id TEXT NOT NULL,
    agent_name TEXT NOT NULL,
    agent_revision INTEGER NOT NULL CHECK (agent_revision >= 1),
    effort TEXT,
    launch_command TEXT NOT NULL,
    session_id TEXT,
    incarnation_id TEXT,
    pane_id TEXT,
    agent_cli TEXT,
    status TEXT NOT NULL CHECK (status IN ('idle','launching','working','settled','closed')),
    prompts_sent INTEGER NOT NULL CHECK (prompts_sent >= 0),
    PRIMARY KEY (driver_id, role)
  )`],
  ['task_driver_turns', `CREATE TABLE task_driver_turns (
    driver_id TEXT NOT NULL REFERENCES task_drivers(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    action TEXT NOT NULL CHECK (action IN ('open_worker','prompt','close_worker','accept_review','ask_owner','done')),
    role TEXT CHECK (role IN ('investigator','fixer','reviewer')),
    prompt TEXT,
    message TEXT,
    reason TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','sent','applied')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (driver_id, seq)
  )`],
  ['task_driver_questions', `CREATE TABLE task_driver_questions (
    driver_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    message TEXT NOT NULL,
    answered_at TEXT,
    PRIMARY KEY (driver_id, seq),
    FOREIGN KEY (driver_id, seq) REFERENCES task_driver_turns(driver_id, seq) ON DELETE CASCADE
  )`],
  ['task_driver_chats', `CREATE TABLE task_driver_chats (
    driver_id TEXT NOT NULL REFERENCES task_drivers(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    question TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','answered','failed')),
    answer TEXT,
    failure TEXT CHECK (failure IN ('no_answer','terminal_unreadable','terminal_gone','interrupted')),
    created_at TEXT NOT NULL,
    settled_at TEXT,
    PRIMARY KEY (driver_id, seq)
  )`],
  ['task_driver_chats_pending', "CREATE UNIQUE INDEX task_driver_chats_pending ON task_driver_chats (driver_id) WHERE status = 'pending'"],
  ['task_drivers_task', 'CREATE INDEX task_drivers_task ON task_drivers (task_id, created_at DESC)'],
  ['task_drivers_driving', "CREATE UNIQUE INDEX task_drivers_driving ON task_drivers (task_id) WHERE state = 'driving'"],
  ['task_driver_workers_session', 'CREATE INDEX task_driver_workers_session ON task_driver_workers (session_id)'],
];

const collapse = sql => sql.replace(/\s+/g, ' ').trim();

export function requireDatabase(db) {
  if (typeof db?.prepare !== 'function' || typeof db?.transaction !== 'function' || typeof db?.pragma !== 'function') {
    throw new Error('task driver schema: a database handle is required');
  }
}

export function ensureTaskDriverSchema(db) {
  requireDatabase(db);
  if (db.pragma('foreign_keys', { simple: true }) !== 1) throw new Error('task driver schema: foreign keys must be enforced on this connection');
  db.transaction(() => {
    const read = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?');
    for (const [name, sql] of DEFINITIONS) {
      const found = read.get(name)?.sql ?? null;
      if (found === null) db.exec(sql);
      else if (collapse(found) !== collapse(sql)) throw new Error(`task driver schema: ${name} does not match this version of CodeDeck`);
    }
  }).immediate();
}
