import { describe, expect, it } from 'vitest';
import { isPassiveTerminalReport, preservesSuggestion } from '../../shared/suggestion-protocol.mjs';

const hover = '\x1b[<35;55;8M';
const leftPress = '\x1b[<0;55;8M';
const leftRelease = '\x1b[<0;55;8m';
const wheelUp = '\x1b[<64;55;8M';
const wheelDown = '\x1b[<65;55;8M';
const rightPress = '\x1b[<2;55;8M';
const middlePress = '\x1b[<1;55;8M';
const colour = '\x1b]11;rgb:ffff/eeee/aaaa\x1b\\';
const focusIn = '\x1b[I';
const focusOut = '\x1b[O';
const cursor = '\x1b[12;34R';
const attributes = '\x1b[?64;1;2c';

describe('terminal protocol reports', () => {
  it.each([
    hover, leftPress, leftRelease, wheelUp, wheelDown, rightPress, middlePress,
    colour, focusIn, focusOut, cursor, attributes, hover + wheelDown, leftPress + leftRelease,
  ])('preserves a suggestion for complete report %j', data => {
    expect(preservesSuggestion(data)).toBe(true);
  });

  it.each([
    hover, wheelUp, wheelDown, rightPress, middlePress, colour, focusIn, focusOut, cursor, attributes,
    hover + wheelDown,
  ])('treats %j as a passive report that must not claim control', data => {
    expect(isPassiveTerminalReport(data)).toBe(true);
  });

  it.each([leftPress, leftRelease])('lets left click %j claim control without counting as typing', data => {
    expect(isPassiveTerminalReport(data)).toBe(false);
    expect(preservesSuggestion(data)).toBe(true);
  });

  it.each([
    'x', '\r', '\x1b[A', '\x1b[B', '\x1b[3~', '\x1b[200~pasted text\x1b[201~',
    hover + 'x', leftPress + 'x', wheelUp + 'x', '\x1b[<64;55;8', '\x1b[<64;55M',
  ])('treats %j as user input rather than a report', data => {
    expect(preservesSuggestion(data)).toBe(false);
    expect(isPassiveTerminalReport(data)).toBe(false);
  });
});
