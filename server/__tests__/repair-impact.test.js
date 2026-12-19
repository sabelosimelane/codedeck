import {it, expect} from 'vitest';
import {onlyMaintenance} from '../pipelines/repair-impact.js';
const note = 'REPAIR 2 A | tests | failing\nREPAIR 2 B | src | broken\nIMPACT 2 A test\n';
it('requires positive classification for every current repair',()=>{
  expect(onlyMaintenance(note+'IMPACT 2 B evidence',2)).toBe(true);
  for (const content of [note,note+'IMPACT 2 B product','no findings']) expect(onlyMaintenance(content,2)).toBe(false);
});
it.each(['IMPACT 2 A product','IMPACT 2 C test','IMPACT 2 B minor','IMPACT X B test'])('rejects %s',line=>{
  expect(()=>onlyMaintenance(note+line,2)).toThrow(/IMPACT/);
});
