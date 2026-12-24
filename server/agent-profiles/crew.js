/**
 * The screen of a crew (`crew/`), a Node program that CodeDeck drives as one agent. Its last line
 * is always a status line naming its state, and `crew>` stands above it only while it takes input.
 */
import { screenLines } from './live-region.js';

export const id = 'crew';
export const skillPrefix = '/';

const STATUS = /^crew \d+\.\d+\.\d+ · (ready|asking|working) · \d+ members? · \d+\/\d+ pieces · \d+m$/u;

function bottom(lines) {
  const text = screenLines(lines).filter(Boolean);
  return { state: STATUS.exec(text.at(-1) ?? '')?.[1] ?? null, above: text.at(-2) };
}

export function matches({ foregroundCommand, lines }) {
  return foregroundCommand === 'node' && bottom(lines).state !== null;
}

export function promptVisible(lines) {
  const { state, above } = bottom(lines);
  return state !== null && above === 'crew>';
}

export function read(lines) {
  return { turn: bottom(lines).state === 'working' ? 'working' : 'idle', backgroundShells: 0 };
}
