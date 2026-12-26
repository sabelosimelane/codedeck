import { recurringPremises } from '../pipelines/repair-premises.js';
import { describe, expect, it } from 'vitest';
import { regressionInstructions, validateRegression } from '../pipelines/premise-regression.js';

const family = { task:'3.2', location:'src/item.js', key:'3.2@src/item.js', attempts:[1,3], checkIds:['read', 'publish'] };
const other = { ...family, task:'state', location:'src/@lib/store.js', key:'state@src/@lib/store.js' };
const lines = [
  'DESIGN 4 3.2@src/item.js | update raced with the read | compare versions before publish',
  'REGRESSION 4 3.2@src/item.js | 1 | rejects obsolete reads | passed',
  'REGRESSION 4 3.2@src/item.js | 3 | rejects obsolete publishes | passed',
  'REGRESSION 4 3.2@src/item.js | control | publishes fresh items | passed',
];
const note = lines.join('\n');
const check = value => validateRegression(value, [family], 4);

describe('design and regression evidence for a recurring premise', () => {
  it('leaves a regular repair unchanged', () => {
    expect(regressionInstructions([], 1)).toBe('');
    expect(validateRegression('ordinary work', [], 1)).toBeNull();
  });

  it('requests review before changes and targeted tests across failed rounds with a valid control', () => {
    const text = regressionInstructions([family,other], 4);
    expect(text).toMatch(/design review.*before/i);
    expect(text).toMatch(/targeted tests.*workflow verifier/i);
    expect(text).toContain('read, publish');
    for (const {key} of [family,other]) {
      expect(text).toContain('DESIGN 4 ' + key + ' |');
      for (const scope of [1,3,'control']) expect(text).toContain('REGRESSION 4 ' + key + ' | ' + scope + ' |');
      expect(text).not.toContain('REGRESSION 4 ' + key + ' | 2 |');
    }
    expect(check(text)).toMatch(/DESIGN/);
  });

  it('requires independent evidence for every recurrent family', () => {
    expect(validateRegression(note, [family,other], 4)).toContain(other.key);
    expect(validateRegression(note + '\n' + note.replaceAll(family.key,other.key), [family,other], 4)).toBeNull();
    expect(check('## Notes\r\n  ' + lines.join('\r\n  '))).toBeNull();
  });

  it.each([0,1,2,3])('rejects missing or duplicate evidence at position %d', index => {
    for (const variant of [lines.filter((_, i) => i !== index), [...lines, lines[index]]]) {
      const error = check(variant.join('\n'));
      expect(error).toContain(family.key);
      expect(error).toContain(index ? 'REGRESSION' : 'DESIGN');
    }
  });

  it.each([
    ['stale', note.replaceAll(' 4 ', ' 3 ')], ['future', note.replaceAll(' 4 ', ' 5 ')],
    ['wrong premise', note.replaceAll(family.key,other.key)], ['unexpected scope', note + '\n' + lines[2].replace('| 3 |','| 2 |')],
    ['wrong order', note.replace('DESIGN 4','DESIGN x')], ['malformed', note + '\nREGRESSION'],
    ['missing cause', note.replace('update raced with the read', '')], ['missing change', note.replace('compare versions before publish', ' ')],
    ['missing test', note.replace('rejects obsolete reads', '')], ['placeholder test', note.replace('rejects obsolete reads', '<test>')],
    ['failed test', note.replace('passed', 'failed')], ['summary', note.replace('rejects obsolete reads', 'passed')],
    ['control repeats a failed variant', note.replace('publishes fresh items','rejects obsolete reads')],
    ['control characters', note.replace('fresh','\tfresh')], ['extra field', note.replace('fresh','fresh | extra')],
    ['fenced', '```text\n' + note + '\n```'], ['fenced with tilde', '~~~\n' + note + '\n~~~'],
    ['quoted', '> ' + lines.join('\n> ')],
  ])('rejects %s', (_, value) => {
    expect(check(value)).toMatch(/DESIGN|REGRESSION/);
  });

  it.each([
    ['families', null], ['families', [null]], ['key', [family, family]], ['key', [{...family, key:null}]],
    ['task', [{...family,task:'bad\ntask'}]], ['task', [{...family,task:null}]],
    ['location', [{...family,location:'../bad'}]], ['location', [{...family,location:null}]],
    ['attempts', [{...family,attempts:null}]], ['attempts', [{...family,attempts:[1]}]],
    ['attempts', [{...family,attempts:[1,1]}]], ['attempts', [{...family,attempts:[2,1]}]],
    ['attempts', [{...family,attempts:[0,2]}]], ['attempts', [{...family,attempts:[1,2.5]}]],
    ['checkIds', [{...family,checkIds:null}]], ['checkIds', [{...family,checkIds:[]}]],
    ['checkIds', [{...family,checkIds:['same','same']}]], ['checkIds', [{...family,checkIds:['bad\ncheck']}]],
  ])('rejects invalid %s before dispatch and validation', (field, families) => {
    for (const call of [() => regressionInstructions(families, 4), () => validateRegression(note, families, 4)]) {
      expect(call).toThrow(field);
    }
  });

  it('checks the developer attempt and the note at entry', () => {
    expect(() => validateRegression(null, [family], 4)).toThrow('content');
    for (const attempt of [0,null,2.5,'1']) {
      expect(() => validateRegression(note, [family], attempt)).toThrow('attempt');
      expect(() => regressionInstructions([family], attempt)).toThrow('attempt');
    }
  });
});

it('requires evidence for every recorded variant including passing cases across earlier rounds', () => {
  const families = recurringPremises([1,3].map(attempt => ({attempt, content:[
    'REPAIR '+attempt+' check | src/item.js | Task 3.2, stale read',
    'CASES '+attempt+' check | use current state | stale '+attempt+'=fail; unchanged '+attempt+'=pass',
    'REPAIR '+attempt+' alias | src/item.js | Task 3.2, stale read',
    'REPAIR_ALIAS '+attempt+' alias check',
    'CASES '+attempt+' alias | use current state | none: same rule as check',
  ].join('\n')})));
  const prompt = regressionInstructions(families,4);
  expect(prompt).toContain('unchanged 1');
  expect(prompt).toContain('stale 3');
  expect(validateRegression(note, families,4)).toContain('1.2');
  const more = [1,3].map(n => 'REGRESSION 4 3.2@src/item.js | '+n+'.2 | unchanged '+n+' | passed');
  expect(validateRegression([note,...more].join('\n'),families,4)).toBeNull();
});

it.each([null, [], [null,[]], [['ok'],[undefined]], [['ok'],['']], [['ok'],['case\nheader']], [['ok'],['a','a']]].map(variants=>({variants})))
  ('checks the variant list and names at every round %j', ({variants:value}) => {
    expect(() => regressionInstructions([{...family,variants:value}],4)).toThrow(/variants/);
  });

it('allows reusing a passing test only when the same named case recurs across rounds', () => {
  const repeated = note.replace('rejects obsolete publishes','rejects obsolete reads');
  const matching = {...family,variants:[['stale read'],['stale read']]};
  const different = {...family,variants:[['stale read'],['stale publish']]};
  expect(validateRegression(repeated,[matching],4)).toBeNull();
  expect(validateRegression(repeated,[different],4)).toContain('distinct');
  expect(validateRegression(repeated.replace('publishes fresh items','rejects obsolete reads'),[matching],4)).toContain('distinct');
});
