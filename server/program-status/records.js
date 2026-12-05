/**
 * The status each tmux pane's program last reported over OSC 7501, keyed by tmux pane id (`%12`).
 *
 * Keyed by pane, not by CodeDeck session id: a session id is reused for a new terminal, a pane id
 * is not, so a report can never outlive the pane that sent it into another terminal.
 *
 * Only the root record is kept (a report without `id`): child records name parts of a program's
 * work, and nothing in CodeDeck reads them.
 */

const PANE_ID = /^%\d+$/;
const STATES = new Set(['idle', 'working', 'done', 'blocked', 'error', 'clear']);
const KINDS = new Set(['permission', 'question', 'auth']);
const LIVE = new Set(['working', 'blocked']);

function assertPaneId(paneId) {
  if (typeof paneId !== 'string' || !PANE_ID.test(paneId)) throw new Error(`Program status pane id must be a tmux pane id like %12, got ${JSON.stringify(paneId)}`);
}

const textOrNull = (value, field) => {
  if (value !== null && typeof value !== 'string') throw new Error(`Program status report ${field} must be text or null`);
};

function assertReport(report) {
  if (!report || typeof report !== 'object') throw new Error('Program status report must be an object');
  if (!STATES.has(report.state)) throw new Error(`Program status report state must be one of ${[...STATES].join(', ')}, got ${JSON.stringify(report.state)}`);
  textOrNull(report.id, 'id');
  if (report.kind !== null && !KINDS.has(report.kind)) throw new Error(`Program status report kind must be permission, question, auth or null, got ${JSON.stringify(report.kind)}`);
  if (report.progress !== null && !(Number.isInteger(report.progress) && report.progress >= 0 && report.progress <= 100)) throw new Error('Program status report progress must be an integer from 0 to 100 or null');
  textOrNull(report.app, 'app');
  textOrNull(report.title, 'title');
  textOrNull(report.msg, 'msg');
}

export function createProgramStatusRecords() {
  const roots = new Map();

  return {
    /** Applies one parsed report; says what it did: `set`, `cleared` or `ignored_child`. */
    apply(paneId, report, at) {
      assertPaneId(paneId);
      assertReport(report);
      if (!Number.isSafeInteger(at) || at < 0) throw new Error('Program status report time must be a nonnegative integer of milliseconds');
      if (report.id !== null) return 'ignored_child';
      if (report.state === 'clear') {
        roots.delete(paneId);
        return 'cleared';
      }
      const { state, kind, progress, app, title, msg } = report;
      roots.set(paneId, { state, kind, progress, app, title, msg, at });
      return 'set';
    },

    root(paneId) {
      assertPaneId(paneId);
      return roots.get(paneId) ?? null;
    },

    /** The program that reported is gone: per the spec working and blocked end with it, done and error stay. */
    endLive(paneId) {
      assertPaneId(paneId);
      if (LIVE.has(roots.get(paneId)?.state)) roots.delete(paneId);
    },

    forget(paneId) {
      assertPaneId(paneId);
      roots.delete(paneId);
    },
  };
}
