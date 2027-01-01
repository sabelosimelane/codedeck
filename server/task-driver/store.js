// SQLite record of task-scoped drivers, their workers and their turns.
import { randomUUID } from 'node:crypto';
import { TASK_DRIVER_WORKER_ROLES } from '../../shared/driver-workflows.mjs';
import { ensureTaskDriverSchema, requireDatabase } from './schema.js';

export class TaskDriverRecordError extends Error {
  constructor(table, id, field, message) {
    super(`task driver ${table} ${id ?? ''} field ${field}: ${message}`);
    this.name = 'TaskDriverRecordError';
  }
}

export class TaskDriverAlreadyActiveError extends Error {
  constructor() {
    super('This task already has a driver');
    this.name = 'TaskDriverAlreadyActiveError';
  }
}

const hydrateDriver = row => ({
  id: row.id,
  taskId: row.task_id,
  project: row.project,
  worktreePath: row.worktree_path,
  workflowId: row.workflow_id,
  objective: row.objective,
  outline: row.outline,
  driverAgentId: row.driver_agent_id,
  driverAgentName: row.driver_agent_name,
  driverAgentRevision: row.driver_agent_revision,
  driverEffort: row.driver_effort,
  promptCap: row.prompt_cap,
  promptsSent: row.prompts_sent,
  reviewAccepted: row.review_accepted === 1,
  state: row.state,
  activity: row.activity,
  stopReason: row.stop_reason,
  message: row.message,
  createdAt: row.created_at,
  stoppedAt: row.stopped_at,
});

const hydrateWorker = row => ({
  driverId: row.driver_id,
  role: row.role,
  agentId: row.agent_id,
  agentName: row.agent_name,
  agentRevision: row.agent_revision,
  effort: row.effort,
  launchCommand: row.launch_command,
  sessionId: row.session_id,
  incarnationId: row.incarnation_id,
  paneId: row.pane_id,
  agentCli: row.agent_cli,
  status: row.status,
  promptsSent: row.prompts_sent,
});

const hydrateTurn = row => ({
  seq: row.seq,
  action: row.action,
  role: row.role,
  prompt: row.prompt,
  message: row.message,
  reason: row.reason,
  status: row.status,
  createdAt: row.created_at,
});

export function createTaskDriverStore(db, { now = () => new Date().toISOString(), newId = randomUUID } = {}) {
  requireDatabase(db);
  ensureTaskDriverSchema(db);

  const read = db.prepare('SELECT * FROM task_drivers WHERE id = ?');
  const readWorkers = db.prepare('SELECT * FROM task_driver_workers WHERE driver_id = ? ORDER BY role');
  const readTurns = db.prepare('SELECT * FROM task_driver_turns WHERE driver_id = ? ORDER BY seq');
  const readDriving = db.prepare("SELECT * FROM task_drivers WHERE state = 'driving' ORDER BY created_at, id");
  const readByTask = db.prepare('SELECT * FROM task_drivers WHERE task_id = ? ORDER BY created_at DESC, id DESC');
  const readSession = db.prepare("SELECT driver_id FROM task_driver_workers WHERE session_id = ? AND status NOT IN ('idle','closed')");
  const insertDriver = db.prepare(`INSERT INTO task_drivers (
    id, task_id, project, worktree_path, workflow_id, objective, outline,
    driver_agent_id, driver_agent_name, driver_agent_revision, driver_effort,
    prompt_cap, prompts_sent, review_accepted, state, activity, stop_reason, message, created_at, stopped_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'driving', 'waiting_for_agent', NULL, NULL, ?, NULL)`);
  const insertWorker = db.prepare(`INSERT INTO task_driver_workers (
    driver_id, role, agent_id, agent_name, agent_revision, effort, launch_command,
    session_id, incarnation_id, pane_id, agent_cli, status, prompts_sent
  ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 'idle', 0)`);
  const insertTurn = db.prepare(`INSERT INTO task_driver_turns (driver_id, seq, action, role, prompt, message, reason, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  const withWorkers = driver => ({ ...driver, workers: readWorkers.all(driver.id).map(hydrateWorker) });

  function get(id) {
    const row = read.get(id);
    return row ? withWorkers(hydrateDriver(row)) : null;
  }

  return {
    get,
    listDriving: () => readDriving.all().map(row => withWorkers(hydrateDriver(row))),
    listByTask: taskId => readByTask.all(taskId).map(row => withWorkers(hydrateDriver(row))),
    latestForTask(taskId) {
      const row = readByTask.get(taskId);
      return row ? withWorkers(hydrateDriver(row)) : null;
    },
    turns: id => readTurns.all(id).map(hydrateTurn),
    ownsSession(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false;
      const row = readSession.get(sessionId);
      if (!row) return false;
      const driver = read.get(row.driver_id);
      return driver?.state === 'driving';
    },
    start(input) {
      const id = newId();
      const stamp = now();
      try {
        db.transaction(() => {
          insertDriver.run(
            id, input.taskId, input.project, input.worktreePath, input.workflowId, input.objective, input.outline,
            input.driver.agentId, input.driver.agentName, input.driver.agentRevision, input.driver.effort,
            input.promptCap, stamp,
          );
          for (const role of TASK_DRIVER_WORKER_ROLES) {
            const worker = input[role];
            insertWorker.run(id, role, worker.agentId, worker.agentName, worker.agentRevision, worker.effort, worker.launchCommand);
          }
        }).immediate();
      } catch (error) {
        if (String(error.message).includes('UNIQUE constraint failed')) throw new TaskDriverAlreadyActiveError();
        throw error;
      }
      return get(id);
    },
    setActivity(id, activity) {
      db.prepare("UPDATE task_drivers SET activity = ? WHERE id = ? AND state = 'driving'").run(activity, id);
      return get(id);
    },
    markWorker(id, role, patch) {
      const current = readWorkers.all(id).find(row => row.role === role);
      if (!current) throw new TaskDriverRecordError('task_driver_workers', id, 'role', 'missing');
      db.prepare(`UPDATE task_driver_workers SET session_id = ?, incarnation_id = ?, pane_id = ?, agent_cli = ?, status = ?, prompts_sent = ?
        WHERE driver_id = ? AND role = ?`).run(
        patch.sessionId === undefined ? current.session_id : patch.sessionId,
        patch.incarnationId === undefined ? current.incarnation_id : patch.incarnationId,
        patch.paneId === undefined ? current.pane_id : patch.paneId,
        patch.agentCli === undefined ? current.agent_cli : patch.agentCli,
        patch.status ?? current.status,
        patch.promptsSent ?? current.prompts_sent,
        id, role,
      );
      return get(id);
    },
    addTurn(id, turn) {
      const seq = (readTurns.all(id).at(-1)?.seq ?? 0) + 1;
      insertTurn.run(id, seq, turn.action, turn.role ?? null, turn.prompt ?? null, turn.message ?? null, turn.reason, turn.status, now());
      if (turn.action === 'prompt') {
        db.prepare('UPDATE task_drivers SET prompts_sent = prompts_sent + 1 WHERE id = ?').run(id);
      }
      return { seq, ...turn, createdAt: now() };
    },
    acceptPrompt(id, worker, { prompt, reason }) {
      db.transaction(() => {
        const { role } = worker;
        this.markWorker(id, role, { status: 'working', promptsSent: worker.promptsSent + 1 });
        this.addTurn(id, { action: 'prompt', role, prompt, reason, status: 'sent' });
        this.setActivity(id, 'waiting_for_agent');
      }).immediate();
    },
    acceptReview(id) {
      db.prepare("UPDATE task_drivers SET review_accepted = 1 WHERE id = ? AND state = 'driving'").run(id);
      return get(id);
    },
    ask(id, { message, reason }) {
      const driver = get(id);
      if (driver === null || driver.state !== 'driving') return null;
      const turn = this.addTurn(id, { action: 'ask_owner', message, reason, status: 'applied' });
      db.prepare('INSERT INTO task_driver_questions (driver_id, seq, message, answered_at) VALUES (?, ?, ?, NULL)').run(id, turn.seq, message);
      db.prepare("UPDATE task_drivers SET activity = 'blocked', message = ? WHERE id = ?").run(message, id);
      return get(id);
    },
    reply(id, answer) {
      const open = db.prepare('SELECT seq FROM task_driver_questions WHERE driver_id = ? AND answered_at IS NULL').get(id);
      if (!open) return null;
      db.prepare('UPDATE task_driver_questions SET answered_at = ? WHERE driver_id = ? AND seq = ?').run(now(), id, open.seq);
      db.prepare("UPDATE task_drivers SET activity = 'waiting_for_agent', message = NULL WHERE id = ? AND state = 'driving'").run(id);
      this.addTurn(id, { action: 'ask_owner', message: answer, reason: 'Owner reply', status: 'applied' });
      return get(id);
    },
    openQuestion(id) {
      return db.prepare('SELECT seq, message FROM task_driver_questions WHERE driver_id = ? AND answered_at IS NULL').get(id) ?? null;
    },
    stop(id, { reason, message = null }) {
      db.prepare(`UPDATE task_drivers SET state = 'stopped', activity = NULL, stop_reason = ?, message = ?, stopped_at = ?
        WHERE id = ? AND state = 'driving'`).run(reason, message, now(), id);
      return get(id);
    },
  };
}
