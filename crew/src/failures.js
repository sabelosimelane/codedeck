/** What a failed check says about the tests that failed, from the output of the common test runners. */
import { stripVTControlCharacters } from 'node:util';
import { demand } from './guard.js';

const MOST_LINES = 40;
const MOST_LENGTH = 300;
const TAP = /^not ok \d+\b/;
// A test that is still to be written, or was left out, is reported by TAP as `not ok` and fails nothing.
const TAP_EXPECTED = /#\s*(todo|skip)\b/i;
// Vitest, Jest and the spec reporter; then Vitest, Jest, pytest and Go; then Gradle and Cargo.
const NAMED = [/^[×✕✖✗✘]\s+\S/u, /^(--- )?FAIL(ED)?(:\s|\s+)\S/, /\sFAILED$/];
const TAP_DETAIL = /^(location|error): (?!\|)/;

/** The lines that name a failing test, each once and in order; under a TAP test also where it is and its error. */
export function failingTests(output) {
  demand(typeof output === 'string', 'failingTests: output must be text');
  const found = new Set();
  let tap = false;
  for (const raw of stripVTControlCharacters(output).split(/\r?\n/)) {
    const line = raw.trim();
    if (TAP.test(line)) {
      tap = !TAP_EXPECTED.test(line);
      if (tap) found.add(line.slice(0, MOST_LENGTH));
    } else if (tap && (line === '...' || line.startsWith('stack: '))) tap = false;
    else if (tap && TAP_DETAIL.test(line)) found.add(`  ${line}`.slice(0, MOST_LENGTH));
    else if (NAMED.some(pattern => pattern.test(line))) found.add(line.slice(0, MOST_LENGTH));
  }
  const lines = [...found];
  return lines.length > MOST_LINES ? [...lines.slice(0, MOST_LINES), `and ${lines.length - MOST_LINES} more lines`] : lines;
}
