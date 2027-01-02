/**
 * What the crew's terminal shows (Spec §10.3): printed lines, then `crew>` while ready or asking,
 * and always last the status line. The host reads this screen, so member text is cleaned and the
 * signal is written as one plain line.
 */

const MODES = new Set(['ready', 'working', 'asking']);
const FIGURES = ['members', 'piecesDone', 'piecesTotal', 'minutes'];
const PROMPT = 'crew>';
const ERASE_LINE = '\r\x1b[2K';
const UP = '\x1b[1A';
const ERASE_BELOW = '\x1b[J';
const CLEAR = '\x1b[2J\x1b[3J\x1b[H';

/** A name or a line from a member: no control characters, and nothing that could begin a signal. */
export function clean(text) {
  if (typeof text !== 'string') throw new TypeError('screen: the text to show must be a string');
  let result = text.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  while (result.includes('[[')) result = result.replaceAll('[[', '');
  return result;
}

function questionLines(index, text) {
  const parts = String(text).split(/\r?\n/).map(clean).filter(Boolean);
  if (parts.length === 0) return [`${index + 1}. `];
  return [`${index + 1}. ${parts[0]}`, ...parts.slice(1).map(line => `   ${line}`)];
}

function signalLines({ identifier, status, questions }) {
  const marker = name => `[[CDW:${identifier}:${name}]]`;
  if (status !== 'needs_input') return [marker(status.toUpperCase())];
  return [
    marker('QUESTIONS'),
    ...questions.flatMap((item, index) => [
      ...questionLines(index, item.question),
      ...(item.options ?? []).map((option, at) => `   ${'abcdef'[at]}) ${clean(option)}`),
      ...(item.recommended === null ? [] : [`   Recommended: ${clean(item.recommended)}`]),
    ]),
    marker('NEEDS_INPUT'),
  ];
}

export function createScreen({ write, version }) {
  if (typeof write !== 'function') throw new TypeError('screen: write must be a function');
  if (typeof version !== 'string' || !version) throw new TypeError('screen: version must be a non-empty string');
  let current = null;
  let footerRows = 0;

  const statusLine = ({ mode, members, piecesDone, piecesTotal, minutes }) =>
    `crew ${version} · ${mode} · ${members} ${members === 1 ? 'member' : 'members'} · ${piecesDone}/${piecesTotal} pieces · ${minutes}m`;

  function check(state) {
    if (!MODES.has(state?.mode)) throw new Error(`screen: unknown mode ${JSON.stringify(state?.mode)}`);
    for (const field of FIGURES) {
      if (!Number.isSafeInteger(state[field]) || state[field] < 0) throw new Error(`screen: ${field} must be a nonnegative integer`);
    }
    return state;
  }

  /** Takes the footer away, writes `lines` where it stood, and draws it again below them. */
  function redraw(lines) {
    // Erased to the end of the screen, so a shorter footer leaves no blank line below the status.
    const erase = footerRows === 0 ? '' : `\r${UP.repeat(footerRows - 1)}${ERASE_BELOW}`;
    const footer = current.mode === 'working' ? [statusLine(current)] : [PROMPT, statusLine(current)];
    footerRows = footer.length;
    write(erase + lines.map(line => `${line}\r\n`).join('') + footer.join('\r\n'));
  }

  return {
    /** Draws the state. While ready or asking a screen already in that mode is left still. */
    show(state) {
      const changed = current?.mode !== state?.mode;
      current = check(state);
      if (changed || current.mode === 'working') redraw([]);
    },
    print(lines) {
      redraw(lines.map(clean));
    },
    /** The redraw that keeps a working screen from being read as idle. */
    tick() {
      if (current?.mode === 'working') write(ERASE_LINE + statusLine(current));
    },
    signal(signal, state) {
      current = check(state);
      redraw(signalLines(signal));
    },
    clear() {
      write(CLEAR);
      footerRows = 0;
      redraw([]);
    },
  };
}
