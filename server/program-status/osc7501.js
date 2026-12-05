/**
 * Reads the Program Status Protocol (OSC 7501, revision 0.4) out of a terminal's raw output.
 *
 * A program reports its own state with `ESC ] 7501 ; key=value:key=value ST`, where ST is
 * `ESC \` or BEL. The spec tells a terminal to skip a malformed pair and keep the rest of the
 * report, and to drop a report with no or an unknown `state`, or one over 4096 bytes; this parser
 * does that, and returns every dropped report as a `rejected` event with its reason so the caller
 * can say so instead of losing it silently.
 *
 * Pure: it holds only the unfinished tail of the stream between chunks.
 */

const INTRODUCER = '\x1b]7501;';
const MAX_SEQUENCE_BYTES = 4096;
const STATES = new Set(['idle', 'working', 'done', 'blocked', 'error', 'clear']);
const KINDS = new Set(['permission', 'question', 'auth']);
const VALUE = /^[A-Za-z0-9_.,+/=-]*$/;
const KEY = /^[a-z]+$/;
const ID_SEGMENT = /^[A-Za-z0-9_.+-]{1,32}$/;
const APP = /^[A-Za-z0-9_.+-]{1,32}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const TEXT_LIMITS = { title: 192, msg: 2048 };

function decodeText(value, key) {
  if (!value || !BASE64.test(value)) return null;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > TEXT_LIMITS[key]) return null;
  const text = bytes.toString('utf8');
  if (text.includes('�') || CONTROL.test(text)) return null;
  return text;
}

function parsePairs(body) {
  const pairs = new Map();
  for (const part of body.split(':')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const key = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (!KEY.test(key) || !VALUE.test(value)) continue;
    pairs.set(key, value);
  }
  return pairs;
}

export function parseReportBody(body) {
  if (typeof body !== 'string') throw new Error('OSC 7501 body must be text');
  if (body.trim().startsWith('?')) return { type: 'query' };
  const pairs = parsePairs(body);
  const state = pairs.get('state');
  if (state === undefined) return { type: 'rejected', reason: 'missing_state' };
  if (!STATES.has(state)) return { type: 'rejected', reason: 'unknown_state' };

  let id = null;
  if (pairs.has('id')) {
    const segments = pairs.get('id').split('/');
    if (!segments.every(segment => ID_SEGMENT.test(segment))) return { type: 'rejected', reason: 'invalid_id' };
    id = segments.join('/');
  }

  const kindValue = pairs.get('kind');
  const kind = state === 'blocked' && KINDS.has(kindValue) ? kindValue : null;

  const progressValue = pairs.get('progress');
  const progress = (state === 'working' || state === 'blocked') && /^(?:\d|[1-9]\d|100)$/.test(progressValue ?? '')
    ? Number(progressValue)
    : null;

  const appValue = pairs.get('app');
  const app = appValue !== undefined && APP.test(appValue) ? appValue : null;

  return {
    type: 'report',
    report: {
      state, id, kind, progress, app,
      title: decodeText(pairs.get('title'), 'title'),
      msg: decodeText(pairs.get('msg'), 'msg'),
    },
  };
}

/** How much of the end of `text` could be the start of the introducer. */
function introducerPrefixLength(text) {
  for (let length = Math.min(INTRODUCER.length - 1, text.length); length > 0; length -= 1) {
    if (INTRODUCER.startsWith(text.slice(text.length - length))) return length;
  }
  return 0;
}

export function createOsc7501Parser() {
  let pending = '';
  // After an unterminated sequence grew too long: the bytes up to its terminator are its body.
  let skipping = false;

  function skipRestOfLongSequence(text) {
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] === '\x07') { skipping = false; return text.slice(index + 1); }
      if (text[index] === '\x1b') {
        if (index + 1 >= text.length) return text.slice(index);
        skipping = false;
        return text[index + 1] === '\\' ? text.slice(index + 2) : text.slice(index);
      }
    }
    return '';
  }

  return {
    /** Bytes held back for a sequence that has not ended yet. */
    pendingBytes() {
      return pending.length;
    },

    /** Reads one chunk of raw terminal output and returns the events it completed, in order. */
    push(chunk) {
      if (!Buffer.isBuffer(chunk)) throw new Error('OSC 7501 parser input must be a Buffer');
      // latin1 maps each byte to one character, so offsets are byte offsets and nothing is lost.
      let text = pending + chunk.toString('latin1');
      pending = '';
      if (skipping) {
        text = skipRestOfLongSequence(text);
        if (skipping) { pending = text; return []; }
      }
      const events = [];
      let from = 0;
      while (from < text.length) {
        const start = text.indexOf(INTRODUCER, from);
        if (start < 0) {
          pending = text.slice(text.length - introducerPrefixLength(text.slice(from)));
          break;
        }
        const bodyStart = start + INTRODUCER.length;
        const escape = text.indexOf('\x1b', bodyStart);
        const bell = text.indexOf('\x07', bodyStart);
        let end = -1;
        let terminatorLength = 0;
        if (bell >= 0 && (escape < 0 || bell < escape)) {
          end = bell; terminatorLength = 1;
        } else if (escape >= 0) {
          if (escape + 1 >= text.length) {
            end = -1; // `ESC` is the last byte: wait for what follows it.
          } else if (text[escape + 1] === '\\') {
            end = escape; terminatorLength = 2;
          } else {
            events.push({ type: 'rejected', reason: 'interrupted' });
            from = escape;
            continue;
          }
        }
        if (end < 0) {
          if (text.length - start > MAX_SEQUENCE_BYTES) {
            events.push({ type: 'rejected', reason: 'too_long' });
            // No terminator in this chunk; a trailing ESC may begin one in the next.
            skipping = true;
            pending = text.endsWith('\x1b') ? '\x1b' : '';
          } else {
            pending = text.slice(start);
          }
          break;
        }
        const sequenceLength = end + terminatorLength - start;
        events.push(sequenceLength > MAX_SEQUENCE_BYTES
          ? { type: 'rejected', reason: 'too_long' }
          : parseReportBody(text.slice(bodyStart, end)));
        from = end + terminatorLength;
      }
      return events;
    },
  };
}
