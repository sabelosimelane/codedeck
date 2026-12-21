import { screenLines } from './live-region.js';

export const id = 'aider';
export const skillPrefix = '/';

const BANNER = /^Aider v\d+\.\d+\.\d+\b/u;
const PYTHON = /^python(?:\d+(?:\.\d+)?)?$/iu;
const RULE = /^─{10,}$/u;
const QUESTION = /\(Y\)es\/\(N\)o(?:\/\(A\)ll)?(?:\/\(S\)kip all)?(?:\/\(D\)on't ask again)?\s*\[[^\]]+\]:$/u;
const TOKEN_TOTAL = /^Tokens: [\d.]+[kKmM]? sent, [\d.]+[kKmM]? received\./u;
const CLEARED = 'All chat history cleared.';
const REPO_MAP = /^Repo-map: /u;
const FILE_PATH = /^(?:\S*[/.]\S+|[A-Z][A-Z0-9_-]+)$/u;

function identified(text) {
  return text.some(line => BANNER.test(line) || TOKEN_TOTAL.test(line) || line === CLEARED);
}

function fileListRow(line) {
  // With pretty output, Aider prints file names in columns, with optional
  // Readonly/Editable labels. Without it the file names occupy separate rows.
  const paths = line.replace(/^(?:Readonly|Editable):\s*/u, '').replace(/ \(read only\)$/u, '');
  return paths !== '' && paths.split(/\s{2,}/u).every(path => FILE_PATH.test(path));
}

export function promptVisible(lines) {
  const text = screenLines(lines);
  const prompt = text.findLastIndex(Boolean);
  if (text[prompt] !== '>') return false;
  let divider = prompt - 1;
  while (divider >= 0 && fileListRow(text[divider])) divider--;
  // Aider redraws a divider (a blank line with pretty output disabled) and
  // an empty input after each turn. Echoed > text or ordinary quotes are not
  // the live input. Require Aider-specific evidence for the plain divider.
  const previous = text[divider] ?? '';
  return RULE.test(previous)
    || TOKEN_TOTAL.test(previous)
    || previous === CLEARED
    || (REPO_MAP.test(previous) && identified(text))
    || (previous === '' && divider >= 0 && identified(text));
}

export function matches({ foregroundCommand, lines }) {
  if (foregroundCommand === 'aider') return true;
  // The Python entry point is the foreground command on macOS. Its banner
  // scrolls out of the visible pane, so the fresh input also identifies it.
  if (!PYTHON.test(foregroundCommand)) return false;
  const text = screenLines(lines).filter(Boolean);
  return identified(text) || promptVisible(lines) || QUESTION.test(text.at(-1) ?? '');
}

export function read(lines) {
  const text = screenLines(lines).filter(Boolean);
  if (QUESTION.test(text.at(-1) ?? '')) return { turn: 'needs_input', backgroundShells: 0 };
  return { turn: promptVisible(lines) ? 'idle' : 'working', backgroundShells: 0 };
}
