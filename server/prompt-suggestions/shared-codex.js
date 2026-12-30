// Codex 0.180's shared app-server owns the rollouts. Each terminal still owns its
// own rendering log. Never select a thread by the working directory or recency alone.
import path from 'node:path';
import Database from 'better-sqlite3';
import { UUID } from '../agent-history/index.js';
import { completedCodexReply } from '../agent-history/codex.js';

const WINDOW_MS = 1000;
const REPLY_WINDOW = 96;
const MAX_BYTES = 1024 * 1024;
// Codex appends this two-part footer only on screen. Wrapped lines align
// under the recap text. Neither the recap nor the next step proves a reply.
const RECAP = /(?:^|\n\n)  ↳ Recap: \S[^\n]*(?:\n {11}(?!Next:)\S[^\n]*)*\n {11}Next: \S[^\n]*(?:\n {11}(?!Next:)\S[^\n]*)*$/;

export function isCodexLog(home, file) {
  const name = path.basename(file);
  return path.dirname(file) === path.join(home, '.codex/log/tui')
    && UUID.test(name.slice(0, 36)) && /^\.\d+\.log$/.test(name.slice(36));
}

const NOTHING = Object.freeze({ text: '', reply: null });

/** Codex writes some scalars as Rust `\u{...}` escapes, which JSON.parse rejects. */
function parseDelta(payload) {
  try {
    const chunk = JSON.parse(payload);
    return typeof chunk === 'string' ? chunk : null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (typeof payload !== 'string') return null;
  const rewritten = payload.replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (match, hex) => {
    const code = Number.parseInt(hex, 16);
    if (!Number.isInteger(code) || code > 0x10FFFF) return match;
    return JSON.stringify(String.fromCodePoint(code)).slice(1, -1);
  });
  if (rewritten === payload) return null;
  try {
    const chunk = JSON.parse(rewritten);
    // #region agent log
    fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'post-fix',hypothesisId:'H7',location:'shared-codex.js:parseDelta',message:'recovered rust unicode delta',data:{recovered:typeof chunk==='string'},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
    // #endregion
    return typeof chunk === 'string' ? chunk : null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

/** The lines at the end of one rendering log, and whether they are the `whole` log. A cut reading begins after an ended stream. */
function readLog(fs, file) {
  if (!fs.existsSync(file) || fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) return null;
  const fd = fs.openSync(file, 'r');
  let tail;
  let whole = true;
  try {
    const { size } = fs.fstatSync(fd);
    const bytes = Buffer.alloc(Math.min(size, MAX_BYTES));
    if (fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length) !== bytes.length) return null;
    tail = bytes.toString('utf8');
    if (size > MAX_BYTES) {
      const start = tail.indexOf(' DEBUG ConsolidateAgentMessage:');
      if (start < 0) return null;
      tail = tail.slice(tail.indexOf('\n', start) + 1);
      whole = false;
    }
  } finally { fs.closeSync(fd); }
  return tail.endsWith('\n') ? { lines: tail.split('\n'), whole } : null;
}

/** Follows the streams in `lines` on from `start`: the text of the open one, the last complete reply and how many ended. */
function follow(lines, start) {
  let { text, reply } = start;
  // Carry ended streams from the earlier log so a rotated idle file is not mistaken for a first reply.
  let ended = start.ended ?? 0;
  for (const line of lines) {
    const record = /^(\S+) (TRACE push_delta|DEBUG ConsolidateAgentMessage): (.*)$/.exec(line);
    if (!record) continue;
    const at = Date.parse(record[1]);
    if (!Number.isFinite(at)) return null;
    if (record[2] === 'TRACE push_delta') {
      const chunk = parseDelta(record[3]);
      if (chunk === null) return null;
      reply = null;
      text += chunk;
    } else {
      reply = text.trim() ? { text, at } : null;
      text = '';
      ended += 1;
    }
  }
  return { text, reply, ended };
}

// Only the last complete stream matters. A partial write or a new delta invalidates it.
// Codex starts the next numbered log when one is full, also in the middle of a stream. Where this
// log alone cannot say how its first stream began, the terminal's log before it has to.
function renderedState(fs, file) {
  const log = readLog(fs, file);
  if (!log) return { status: 'unreadable' };
  const alone = follow(log.lines, NOTHING);
  if (!alone) return { status: 'unreadable' };
  const number = Number(/\.(\d+)\.log$/.exec(file)[1]);
  // A second ended stream, or a reading that began after one, began in this log.
  if (!log.whole || alone.ended > 1 || number <= 1) {
    const state = replyState(alone);
    // #region agent log
    fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'post-fix',hypothesisId:'H1',location:'shared-codex.js:renderedState',message:'rendered state from this log alone',data:{number,whole:log.whole,aloneEnded:alone.ended,hasAloneReply:Boolean(alone.reply),status:state.status},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
    // #endregion
    return state;
  }
  const earlier = readLog(fs, file.replace(/\.\d+\.log$/, `.${number - 1}.log`));
  if (!earlier) return { status: 'unreadable' };
  const start = follow(earlier.lines, NOTHING);
  // That log must settle its own last streams in the same way: a third log is never read.
  if (!start || (earlier.whole && number > 2 && start.ended < 2)) return { status: 'unreadable' };
  const followed = follow(log.lines, start);
  const state = followed ? replyState(followed) : { status: 'unreadable' };
  // #region agent log
  fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'post-fix',hypothesisId:'H1',location:'shared-codex.js:renderedState',message:'rendered state across rotation',data:{number,aloneEnded:alone.ended,hasAloneReply:Boolean(alone.reply),startEnded:start.ended,hasStartReply:Boolean(start.reply),followedEnded:followed?.ended??null,hasFollowedReply:Boolean(followed?.reply),status:state.status},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
  // #endregion
  return state;
}

/** A rendering that has never ended a stream is still waiting for the first answer. */
function replyState(followed) {
  if (followed.reply) return { status: 'ready', reply: followed.reply };
  return followed.ended === 0 ? { status: 'pending' } : { status: 'unreadable' };
}

function renderedReply(fs, file) {
  const rendered = renderedState(fs, file);
  return rendered.status === 'ready' ? rendered.reply : null;
}

function displayed(screen, text) {
  const prompts = [...screen.matchAll(/^›/gm)];
  if (!prompts.length) return false;
  // Ignore terminal wrapping and the hidden destinations of Markdown links.
  const plain = value => value.replace(/[^\p{L}\p{N}]/gu, '');
  const visible = text.replace(/^ {0,3}(?:```|~~~)[^\n]*$/gm, '');
  const suffix = plain(visible.replace(/\]\([^\n)]*\)/g, ']')).slice(-REPLY_WINDOW);
  // Remove only complete, recognizable Codex status blocks at the prompt.
  // Other trailing output must still prevent a match with a stale answer.
  let before = screen.slice(0, prompts.at(-1).index).trimEnd().replace(/\n─+$/, '').trimEnd()
    .replace(/(?:\n+• Model changed to [\w.-]+ (?:minimal|low|medium|high|xhigh) for this session only)+$/, '').trimEnd()
    .replace(/\n +Worked for (?:\d+[hms] ){1,3}• \d{2}:\d{2}$/, '').trimEnd()
    .replace(/\n +└ Tip: [^\n]+$/, '').trimEnd()
    .replace(/\n\n• Hook failed\n  └ hook exited with code [1-9]\d*$/, '').trimEnd()
    .replace(RECAP, '');
  // Unknown Codex status lines sit between the answer and the prompt. Drop a
  // trailing bullet, command header or tip that is not the reply itself; leave
  // prose so a later different answer still fails the match.
  const shortLine = visible.replaceAll('`', '').trim();
  while (before) {
    const lines = before.split('\n');
    const last = lines.at(-1);
    const trimmed = last.trim();
    if (trimmed === '' || /^─+$/.test(trimmed)) {
      before = lines.slice(0, -1).join('\n').trimEnd();
      continue;
    }
    // Known notices keep their exact endings. Extra text on those lines is a
    // different screen, not chrome. Other trailing bullets and command headers
    // may be new status, including a background terminal block.
    if (/^• (?:Model changed to |Hook failed)/.test(trimmed) || /^└ hook exited/.test(trimmed)) break;
    if (!/^[•└▸] /.test(trimmed)) break;
    if (suffix.length < 12 && trimmed.replace(/^[•▸] +/, '') === shortLine) break;
    if (suffix.length >= 12 && plain(trimmed).length >= 12 && suffix.endsWith(plain(trimmed).slice(-Math.min(plain(trimmed).length, suffix.length)))) break;
    before = lines.slice(0, -1).join('\n').trimEnd();
  }
  if (suffix.length >= 12) {
    // Codex pins the request above a scrolled answer. Never count that request as
    // part of the reply. For a clipped block require all visible text and at least
    // half the normal comparison window. The full log and rollout must still agree.
    const request = prompts.at(-2);
    const body = plain(request ? before.slice(request.index).replace(/^›[^\n]*/, '') : before);
    if (body.length < suffix.length) {
      return request !== undefined && suffix.length === REPLY_WINDOW
        && body.length >= REPLY_WINDOW / 2 && suffix.endsWith(body);
    }
    return body.endsWith(suffix);
  }
  // For short answers compare the whole rendered line, including punctuation.
  const line = before.trimEnd().split('\n').at(-1).trim().replace(/^• +/, '');
  return suffix.length > 0 && line === visible.replaceAll('`', '').trim();
}

function indexedThread(fs, home, cwd, reply) {
  const file = path.join(home, '.codex/state_5.sqlite');
  if (!fs.existsSync(file) || fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) return null;
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 100 });
  try {
    const { at } = reply;
    // Exclude chats created after this rendering before counting candidates.
    // Keep malformed creation times in the result so the guard can report them.
    const rows = db.prepare(`SELECT id, created_at_ms AS createdAt, updated_at_ms AS updatedAt
      FROM threads WHERE archived = 0 AND source IN ('cli','vscode') AND cwd = ? AND updated_at_ms >= ?
      AND (created_at_ms <= ? OR typeof(created_at_ms) <> 'integer' OR created_at_ms > updated_at_ms)
      LIMIT 3`).all(cwd, at - WINDOW_MS, at);
    // Two terminals can finish in the same second. Require complete evidence for both
    // and exactly one text match. A third candidate exceeds the bounded comparison.
    if (rows.length > 2) return null;
    let match = null;
    for (const { id, createdAt, updatedAt } of rows) {
      if (typeof id !== 'string' || !UUID.test(id)) return null;
      if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) throw new Error(`${file}: invalid updated_at_ms`);
      if (!Number.isSafeInteger(createdAt) || createdAt < 0 || createdAt > updatedAt) throw new Error(`${file}: invalid created_at_ms`);
      const answer = completedCodexReply({ fs, home, conversationId: id, cwd, at, windowMs: WINDOW_MS });
      // Applying settings moves updated_at_ms without rendering a new answer.
      // The final answer itself must still have been recorded at render time.
      if (updatedAt > at + WINDOW_MS
        && (answer?.settingsAt == null || Math.abs(answer.settingsAt - updatedAt) > WINDOW_MS)) continue;
      if (!answer) return null;
      if (answer.text !== reply.text) continue;
      if (match) return null;
      match = { conversationId: id, turnId: answer.turnId };
    }
    return match;
  } finally { db.close(); }
}

/** The terminal rendered no reply after the one that was asked about: there is no turn to tie to a conversation. */
export const UNCHANGED = Object.freeze({ unchanged: true });

/**
 * `{ conversationId, origin, confirm }`, `UNCHANGED` or null. `asked` holds, per rendering log, the
 * last reply whose turn was confirmed for a request. While that is still the last reply the log
 * holds, whatever stands between it and the prompt is not an answer: a command of the owner such
 * as `/compact` or `/subagents`, or its output.
 */
export function sharedCodex({ fs, home, cwd, screen, file, asked }) {
  if (typeof screen !== 'string') return null;
  const rendered = renderedState(fs, file);
  // A readable log with no finished reply is a session that has not answered yet.
  if (rendered.status === 'pending') {
    // #region agent log
    fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'post-fix',hypothesisId:'H4',location:'shared-codex.js:sharedCodex',message:'shared codex pending',data:{fileNumber:Number(/\.(\d+)\.log$/.exec(file)?.[1]??0)},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
    // #endregion
    return { pending: true };
  }
  const reply = rendered.status === 'ready' ? rendered.reply : null;
  if (!reply) {
    // #region agent log
    fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'post-fix',hypothesisId:'H4',location:'shared-codex.js:sharedCodex',message:'shared codex unbound',data:{fileNumber:Number(/\.(\d+)\.log$/.exec(file)?.[1]??0),rendered:rendered.status},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
    // #endregion
    return null;
  }
  const before = asked?.get(file);
  const askedMatch = before?.at === reply.at && before.text === reply.text;
  const unproven = askedMatch ? UNCHANGED : null;
  const onScreen = displayed(screen, reply.text);
  const match = onScreen ? indexedThread(fs, home, cwd, reply) : null;
  // #region agent log
  fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'post-fix',hypothesisId:'H6',location:'shared-codex.js:sharedCodex',message:'shared codex reply proof',data:{askedPresent:before!==undefined,askedMatch,onScreen,indexed:Boolean(match),promptCount:(screen.match(/^›/gm)||[]).length,result:!onScreen||!match?(unproven?'unchanged':'unbound'):'bound'},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
  // #endregion
  if (!onScreen) return unproven;
  if (!match) return unproven;
  const { conversationId, turnId } = match;
  return {
    conversationId, origin: 'start',
    confirm(candidate) {
      const latest = renderedReply(fs, file);
      if (latest?.at !== reply.at || latest.text !== reply.text
        || candidate.identity.turnId !== turnId || candidate.packet.latestReply !== reply.text) return false;
      const current = indexedThread(fs, home, cwd, reply);
      if (current?.conversationId !== conversationId || current.turnId !== turnId) return false;
      asked?.set(file, { at: reply.at, text: reply.text });
      return true;
    },
  };
}
