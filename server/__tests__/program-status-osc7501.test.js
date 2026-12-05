import { describe, expect, it } from 'vitest';
import { createOsc7501Parser } from '../program-status/osc7501.js';

const ESC = '\x1b';
const ST = `${ESC}\\`;
const BEL = '\x07';
const b64 = text => Buffer.from(text, 'utf8').toString('base64');
const osc = (body, end = ST) => `${ESC}]7501;${body}${end}`;
const parseAll = (...chunks) => {
  const parser = createOsc7501Parser();
  return chunks.flatMap(chunk => parser.push(Buffer.from(chunk, 'latin1')));
};
const reports = events => events.filter(event => event.type === 'report').map(event => event.report);

describe('OSC 7501 program status parser', () => {
  it('reads a report terminated by ST and by BEL', () => {
    expect(reports(parseAll(osc('state=idle:app=opencode'), osc('state=working:app=codex', BEL)))).toEqual([
      { state: 'idle', id: null, kind: null, progress: null, app: 'opencode', title: null, msg: null },
      { state: 'working', id: null, kind: null, progress: null, app: 'codex', title: null, msg: null },
    ]);
  });

  it('reads a blocked report with kind, progress, title and message', () => {
    const [report] = reports(parseAll(osc(`state=blocked:kind=permission:progress=40:app=terraform:title=${b64('Plan')}:msg=${b64('Apply 3 changes?')}`)));
    expect(report).toEqual({ state: 'blocked', id: null, kind: 'permission', progress: 40, app: 'terraform', title: 'Plan', msg: 'Apply 3 changes?' });
  });

  it('finds reports between ordinary output and other escape sequences', () => {
    const stream = `hello\r\n${ESC}[31mred${ESC}[0m${ESC}]0;title${BEL}${osc('state=done:app=opencode')}tail`;
    expect(reports(parseAll(stream)).map(report => report.state)).toEqual(['done']);
  });

  it('joins a report split across chunks, including inside the introducer and the terminator', () => {
    const whole = osc('state=working:app=opencode');
    for (let cut = 1; cut < whole.length; cut += 1) {
      expect(reports(parseAll(`x${whole.slice(0, cut)}`, `${whole.slice(cut)}y`)), `cut at ${cut}`).toHaveLength(1);
    }
  });

  it('trims whitespace, lets a repeated key win last and ignores unknown keys', () => {
    const [report] = reports(parseAll(osc(' state = idle : app=a : app=opencode : future=1 ')));
    expect(report).toMatchObject({ state: 'idle', app: 'opencode' });
  });

  it('reads an id path for a child record', () => {
    expect(reports(parseAll(osc('state=working:id=build/test')))[0].id).toBe('build/test');
  });

  it('reads clear as a report that removes records', () => {
    expect(reports(parseAll(osc('state=clear')))[0]).toMatchObject({ state: 'clear', id: null });
  });

  it('reports a query from the program as a query, not a status', () => {
    expect(parseAll(osc('?'))).toEqual([{ type: 'query' }]);
  });

  it.each([
    ['no state', 'app=opencode', 'missing_state'],
    ['an unknown state', 'state=sleeping', 'unknown_state'],
    ['an invalid id', 'state=idle:id=a//b', 'invalid_id'],
    ['an id segment over 32 characters', `state=idle:id=${'a'.repeat(33)}`, 'invalid_id'],
  ])('rejects a report with %s', (_, body, reason) => {
    expect(parseAll(osc(body))).toEqual([{ type: 'rejected', reason }]);
  });

  it.each([
    ['kind on a state other than blocked', 'state=working:kind=permission', { kind: null }],
    ['an unknown kind', 'state=blocked:kind=coffee', { kind: null }],
    ['progress on an idle state', 'state=idle:progress=10', { progress: null }],
    ['progress over 100', 'state=working:progress=101', { progress: null }],
    ['progress that is not an integer', 'state=working:progress=4.5', { progress: null }],
    ['an app with invalid characters', 'state=idle:app=a/b', { app: null }],
    ['a value with characters outside the allowed set', 'state=idle:app=op%20', { app: null }],
    ['a title that is not base64', 'state=idle:title=@@', { title: null }],
    ['a message with control characters', `state=idle:msg=${b64('a\nb')}`, { msg: null }],
    ['a title over 192 bytes', `state=idle:title=${b64('t'.repeat(193))}`, { title: null }],
    ['a pair without =', 'state=idle:junk', {}],
  ])('skips %s and keeps the rest of the report', (_, body, expected) => {
    const [report] = reports(parseAll(osc(body)));
    expect(report).toMatchObject({ state: expect.any(String), ...expected });
  });

  it('rejects a sequence over 4096 bytes and keeps reading after it', () => {
    const long = osc(`state=idle:msg=${'A'.repeat(4100)}`);
    expect(parseAll(long, osc('state=working'))).toEqual([
      { type: 'rejected', reason: 'too_long' },
      expect.objectContaining({ type: 'report' }),
    ]);
  });

  it('rejects an unterminated sequence that grows past 4096 bytes without holding it', () => {
    const parser = createOsc7501Parser();
    expect(parser.push(Buffer.from(`${ESC}]7501;state=idle:msg=${'A'.repeat(5000)}`, 'latin1'))).toEqual([{ type: 'rejected', reason: 'too_long' }]);
    expect(parser.pendingBytes()).toBeLessThanOrEqual(4096);
    expect(parser.push(Buffer.from(osc('state=done'), 'latin1'))).toEqual([expect.objectContaining({ type: 'report' })]);
  });

  it('drops a sequence cut off by another escape sequence', () => {
    expect(parseAll(`${ESC}]7501;state=idle${ESC}[0m${osc('state=done')}`)).toEqual([
      { type: 'rejected', reason: 'interrupted' },
      expect.objectContaining({ type: 'report', report: expect.objectContaining({ state: 'done' }) }),
    ]);
  });

  it('holds at most the introducer prefix of plain output', () => {
    const parser = createOsc7501Parser();
    parser.push(Buffer.from(`${'x'.repeat(10000)}${ESC}]75`, 'latin1'));
    expect(parser.pendingBytes()).toBe(4);
  });

  it('refuses input that is not a Buffer', () => {
    expect(() => createOsc7501Parser().push('text')).toThrow(/Buffer/);
  });
});
