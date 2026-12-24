import { describe, expect, it } from 'vitest';
import { createInputReader } from '../src/terminal/input-reader.js';

const START = '\x1b[200~';
const END = '\x1b[201~';
const submit = text => ({ type: 'submit', text });
const interrupt = { type: 'interrupt' };

function read(...chunks) {
  const reader = createInputReader();
  return chunks.flatMap(chunk => reader.push(Buffer.from(chunk)));
}

describe('the input reader', () => {
  it('submits a paste on the Enter that follows it', () => {
    const reader = createInputReader();
    expect(reader.push(Buffer.from(`${START}build the thing${END}`))).toEqual([]);
    expect(reader.push(Buffer.from('\r'))).toEqual([submit('build the thing')]);
  });

  it('reads a paste cut into chunks at every byte, markers and multi-byte characters included', () => {
    const bytes = Buffer.from(`${START}tick ✓ and — done${END}\r`);
    const reader = createInputReader();
    const events = [...bytes].flatMap(byte => reader.push(Buffer.from([byte])));
    expect(events).toEqual([submit('tick ✓ and — done')]);
  });

  it('reads 20,000 characters arriving in several chunks', () => {
    const text = 'x'.repeat(20_000);
    const all = `${START}${text}${END}\r`;
    const chunks = Array.from({ length: Math.ceil(all.length / 1024) }, (_, i) => all.slice(i * 1024, (i + 1) * 1024));
    expect(chunks.length).toBeGreaterThan(19);
    expect(read(...chunks)).toEqual([submit(text)]);
  });

  it('keeps the lines of a multi-line text, however the terminal sends the breaks', () => {
    expect(read(`${START}one\rtwo\r\nthree\nfour${END}`, '\r')).toEqual([submit('one\ntwo\nthree\nfour')]);
  });

  it('submits nothing while a paste has no end, Enter included', () => {
    const reader = createInputReader();
    expect(reader.push(Buffer.from(`${START}half a prompt\r\rstill going\r`))).toEqual([]);
    expect(reader.push(Buffer.from(`${END}\r`))).toEqual([submit('half a prompt\n\nstill going\n')]);
  });

  it('interrupts on Ctrl-C during a paste and drops what was pasted', () => {
    const reader = createInputReader();
    expect(reader.push(Buffer.from(`${START}half a prompt\x03`))).toEqual([interrupt]);
    expect(reader.push(Buffer.from('next\r'))).toEqual([submit('next')]);
  });

  it('interrupts on Ctrl-C outside a paste and drops what was typed', () => {
    expect(read('typed', '\x03', 'again\r')).toEqual([interrupt, submit('again')]);
  });

  it('reads typed text with backspace, leaving out other keys', () => {
    expect(read('yess\x7f\x1b[A\x1b[1;5C\x1bOB\t\r')).toEqual([submit('yes\t')]);
  });

  it('ignores Enter on nothing', () => {
    expect(read('\r\r', `${START}${END}\r`)).toEqual([]);
  });

  it('refuses a chunk that is not a Buffer', () => {
    expect(() => createInputReader().push('text')).toThrow(/Buffer/);
  });
});
