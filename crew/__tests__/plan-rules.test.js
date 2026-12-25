import { describe, expect, it } from 'vitest';
import { planProblems, scopeUnits } from '../src/board/plan.js';

const piece = (ref, covers = ['T1'], dependsOn = []) => ({ ref, covers, depends_on: dependsOn });
const many = count => Array.from({ length: count }, (_, index) => piece(`p${index}`));
const problems = (pieces, { units = ['T1'], known = [], least = 1 } = {}) => planProblems({ pieces, units, known, least });

describe('plan rules', () => {
  it('accepts pieces that cover every unit, with dependencies', () => {
    expect(problems([piece('a', ['T1']), piece('b', ['T2'], ['a'])], { units: ['T1', 'T2'] })).toEqual([]);
  });

  it('rejects cycles across development and merge dependencies', () => {
    const a = { ...piece('a'), merge_after: ['b'] };
    expect(problems([a, piece('b', ['T1'], ['a'])])).toEqual([expect.stringMatching(/cycle: a → b → a/)]);
    expect(problems([a, { ...piece('b'), merge_after: ['a'] }])).toEqual([expect.stringMatching(/cycle: a → b → a/)]);
    expect(problems([{ ...a, merge_after: ['a'] }])).toEqual([expect.stringMatching(/cycle: a → a/)]);
    expect(problems([a])).toEqual([expect.stringMatching(/a depends on b/)]);
  });

  it.each([
    { depends_on: ['b', 'b'] }, { merge_after: ['b', 'b'] }, { depends_on: ['b'], merge_after: ['b'] },
  ])('rejects a repeated dependency %j', edges => {
    expect(problems([{ ...piece('a'), ...edges }, piece('b')])).toEqual([expect.stringMatching(/a.*b.*twice/)]);
  });

  it('names every unit left uncovered', () => {
    expect(problems([piece('a', ['T1'])], { units: ['T1', 'T2', 'T3'] })).toEqual([expect.stringMatching(/T2, T3/)]);
  });

  it('refuses a unit that does not exist', () => {
    expect(problems([piece('a', ['T1', 'T9'])])).toEqual([expect.stringContaining('a covers T9')]);
  });

  it('refuses a piece that covers nothing', () => {
    expect(problems([piece('a'), piece('b', [])])).toEqual([expect.stringContaining('b covers no unit')]);
  });

  it('refuses a cycle, naming it', () => {
    expect(problems([piece('a', ['T1'], ['c']), piece('b', ['T1'], ['a']), piece('c', ['T1'], ['b'])])).toEqual([expect.stringMatching(/cycle: a → c → b → a/)]);
    expect(problems([piece('a', ['T1'], ['a'])])).toEqual([expect.stringMatching(/cycle: a → a/)]);
  });

  it('refuses an unknown dependency and accepts a known piece', () => {
    expect(problems([piece('a', ['T1'], ['P7'])])).toEqual([expect.stringContaining('a depends on P7')]);
    expect(problems([piece('a', ['T1'], ['P7'])], { known: ['P7'] })).toEqual([]);
  });

  it.each([[0, 1], [1, 0], [30, 0], [31, 1]])('with %i pieces reports %i problem', (count, expected) => {
    const found = planProblems({ pieces: many(count), units: count === 0 ? [] : ['T1'], known: [], least: 1, most: 30 });
    expect(found).toEqual(Array(expected).fill(expect.stringContaining('1 to 30 pieces')));
  });

  it('refuses two pieces under one name', () => {
    expect(problems([piece('a'), piece('a')])).toEqual([expect.stringContaining('a is used twice')]);
  });
});

describe('scope', () => {
  const units = [{ id: 'T1', text: 'One', line: 3, digest: 'd' }];

  it('keeps the units for a phase', () => {
    expect(scopeUnits({ scope: 'phase', units })).toBe(units);
  });

  it('replaces them with B1 for a follow-up', () => {
    expect(scopeUnits({ scope: 'follow_up', units })).toEqual([expect.objectContaining({ id: 'B1', text: 'Everything the brief asks for', line: null })]);
  });

  it.each([undefined, 'all'])('refuses the scope %j', scope => {
    expect(() => scopeUnits({ scope, units })).toThrow('scope');
  });
});
