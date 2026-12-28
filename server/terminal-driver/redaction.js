// Masks secrets in everything the driver sends to a provider, types, stores or shows.
// `redactReviewText` covers bearer tokens, labeled values and complete key blocks. A terminal
// capture also has quoted labels and key blocks cut off at its edges, which are handled here.
import { formatDriverQuestion, readDriverQuestion } from '../../shared/driver-attention.mjs';
import { redactReviewText } from '../cli-naming-client.js';

const KEY_LABEL = String.raw`(?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?`;
const COMPLETE_KEY = new RegExp(`-----BEGIN ${KEY_LABEL}-----[\\s\\S]*?-----END ${KEY_LABEL}-----`, 'g');
const THROUGH_LAST_CLOSING = new RegExp(`^[\\s\\S]*-----END ${KEY_LABEL}-----`);
const FROM_FIRST_OPENING = new RegExp(`-----BEGIN ${KEY_LABEL}-----[\\s\\S]*$`);
const MASKED_KEY = '[redacted key]';

// A marker that is still there after masking was wrapped or malformed; whitespace is removed first.
const LEFTOVER_MARKER = /-(?:BEGIN|END)[A-Z0-9]*PRIVATEKEY|PRIVATEKEY(?:BLOCK)?-/;
const KEY_BODY_LINE = /^(?:[A-Za-z0-9+/=]{16,}|(?:Proc-Type|DEK-Info): .*)$/;
const KEY_NAMES = ['', 'RSA ', 'EC ', 'DSA ', 'OPENSSH ', 'ENCRYPTED '].map(name => `${name}PRIVATE KEY`).concat('PGP PRIVATE KEY BLOCK');
const OPENING_MARKERS = KEY_NAMES.map(name => `-----BEGIN ${name}-----`);
const CLOSING_MARKERS = KEY_NAMES.map(name => `-----END ${name}-----`);
// Two rounds settle ordinary text; labels run together without spaces take a few more.
const MASK_ROUNDS = 20;
const OPENING_START = '-----BEGIN ';

const BEARER = /(Bearer\s+)[\w.=+/-]+/gi;
// "password": "…", 'api_key': '…', \"secret\":\"…\" and the unquoted forms, spaces in the quotes included.
const LABELED_VALUE = /((?:password|api[_-]?key|access[_-]?token|secret)(?:\\?["'])?\s*[:=]\s*)(?:\[redacted\](?!\w)|\\"[^\n]*?(?:\\"|(?=\n|$))|\\'[^\n]*?(?:\\'|(?=\n|$))|"(?:[^"\\\n]|\\.)*(?:"|\\?(?=\n|$))|'(?:[^'\\\n]|\\.)*(?:'|\\?(?=\n|$))|[^\s,;]+)/gi;

export class DriverRedactionError extends Error {
  constructor() {
    super('The text holds a secret that cannot be masked safely');
    this.name = 'DriverRedactionError';
    this.code = 'withheld';
  }
}

// Dashes alone are common dividers. With no marker letters, look for a full
// base64 line or PEM metadata before withholding the capture.
const besideKey = (edge, body, adjacent) => KEY_BODY_LINE.test(body)
  && (/[A-Z]/.test(edge) || body.length >= 48 || body.includes(':') || body.endsWith('=') || (adjacent && KEY_BODY_LINE.test(adjacent)));

/** True when the first or last line is a piece of a key marker, so where the key starts or ends is unknown. */
function hasCutMarker(text) {
  const lines = text.split('\n').map(line => line.trim()).filter(line => line !== '');
  if (lines.length < 1) return false;
  const first = lines[0];
  const last = lines.at(-1);
  if (lines.length > 1) {
    if (besideKey(first, lines[1], lines[2]) && OPENING_MARKERS.some(marker => marker.endsWith(first))) return true;
    if (besideKey(last, lines.at(-2), lines.at(-3)) && CLOSING_MARKERS.some(marker => marker.startsWith(last))) return true;
  }
  return last.length > OPENING_START.length && OPENING_MARKERS.some(marker => marker.startsWith(last));
}

/** Masks until nothing changes, so text that was masked once and stored is never altered again. */
function maskValues(text) {
  let current = text;
  for (let round = 0; round < MASK_ROUNDS; round += 1) {
    // Bearer first: as an unquoted labeled value it would be masked alone and leave its token behind.
    const next = redactReviewText(current.replace(BEARER, '$1[redacted]').replace(LABELED_VALUE, '$1[redacted]'));
    if (next === current) return next;
    current = next;
  }
  throw new DriverRedactionError();
}

/** The text with secrets masked. Throws `withheld` when a private key in it cannot be bounded. */
export function redactDriverText(text) {
  if (typeof text !== 'string') throw new TypeError('terminal driver redaction: text must be a string');
  const masked = text
    .replace(COMPLETE_KEY, MASKED_KEY)
    .replace(THROUGH_LAST_CLOSING, MASKED_KEY)
    .replace(FROM_FIRST_OPENING, MASKED_KEY);
  if (LEFTOVER_MARKER.test(masked.replace(/\s+/g, '')) || hasCutMarker(masked)) throw new DriverRedactionError();
  // Section headings are structural. Keep label matching across ordinary
  // terminal line breaks, but never consume a heading as a field value.
  const question = readDriverQuestion(masked);
  if (question) return formatDriverQuestion({
    message: maskValues(question.message),
    reason: maskValues(question.reason),
    recommendation: maskValues(question.recommendation),
  });
  return maskValues(masked);
}

/** For text a person wrote: a secret in it is refused, because masking it could change what they meant. */
export function secretError(text) {
  try {
    return redactDriverText(text) === text ? null : 'Remove the secret from this text';
  } catch (error) {
    if (error instanceof DriverRedactionError) return 'Remove the secret from this text';
    throw error;
  }
}
