/** What an adaptive run needs before anything is dispatched (Phase 2, T2). */
import { describe, expect, it } from 'vitest';
import { capabilityProblems } from '../pipelines/adaptive-capability.js';

const developer = { id: 'dev', launchCommand: 'launcher run' };
const verifier = { id: 'check', launchCommand: 'command claude' };
const develop = { kind: 'node', name: 'Develop', role: 'Developer', repeat: { mode: 'once' } };
const verify = { kind: 'node', name: 'Verify', role: 'Tester', repeat: { mode: 'loop_back', to: 'Develop', max: 3 } };
const valid = () => ({
  host: 'local', repositories: ['app'], nodes: [develop, verify], disabledSteps: [], developmentOptOut: false,
  developer, verifier, owns: command => command.startsWith('launcher'), intent: 'deliver', dirty: false,
});
const problems = over => capabilityProblems({ ...valid(), ...over });
const fields = over => problems(over).map(one => one.field);

describe('adaptive capability', () => {
  it('passes a local run of one repository with Develop, an independent Verify loop and a verifier', () => {
    expect(problems()).toEqual([]);
    expect(problems({ intent: 'diagnose' })).toEqual([]);
    expect(problems({ dirty: true })).toEqual([]);
  });

  it('accepts a configured remote host with the same verifier and workspace rules', () => {
    expect(problems({ host: 'ops' })).toEqual([]);
    expect(fields({ host: 'ops', verifier: developer, intent: 'diagnose', dirty: true })).toEqual(['verifier', 'workspace']);
  });

  it('refuses several repositories and names the others', () => {
    expect(problems({ repositories: ['app', 'docs', 'infra'] }))
      .toEqual([{ field: 'repositories', message: expect.stringMatching(/docs, infra/) }]);
  });

  it.each(['Develop', 'Verify', 'develop'])('refuses %s switched off', name => {
    expect(problems({ disabledSteps: [name] })).toEqual([{ field: 'disabledSteps', message: expect.stringMatching(new RegExp(name, 'i')) }]);
  });

  it('refuses a workflow without Develop', () => {
    expect(fields({ nodes: [verify] })).toEqual(['disabledSteps']);
  });

  it.each([
    ['is not a loop', { ...verify, repeat: { mode: 'once' } }],
    ['loops to another step', { ...verify, repeat: { mode: 'loop_back', to: 'Plan', max: 3 } }],
    ['is not a tester', { ...verify, role: 'Developer' }],
  ])('refuses a Verify that %s', (_title, step) => {
    expect(fields({ nodes: [develop, step] })).toEqual(['disabledSteps']);
  });

  it('refuses a missing verifier', () => {
    expect(problems({ verifier: null })).toEqual([{ field: 'verifier', message: expect.any(String) }]);
  });

  it('refuses the developer as its own verifier', () => {
    expect(problems({ verifier: { ...developer, launchCommand: 'command claude' } }))
      .toEqual([{ field: 'verifier', message: expect.stringMatching(/independent|different/) }]);
  });

  it('refuses a launcher as verifier', () => {
    expect(problems({ verifier: { id: 'other', launchCommand: 'launcher run --profile x' } }))
      .toEqual([{ field: 'verifier', message: expect.any(String) }]);
  });

  it('refuses the opt-out', () => {
    expect(fields({ developmentOptOut: true })).toEqual(['developmentOptOut']);
  });

  it('refuses diagnosis of a checkout with uncommitted changes', () => {
    expect(problems({ intent: 'diagnose', dirty: true }))
      .toEqual([{ field: 'workspace', message: expect.stringMatching(/uncommitted/) }]);
  });

  it('reports every problem at once', () => {
    expect(fields({ host: 'ops', repositories: ['a', 'b'], disabledSteps: ['Verify'], developmentOptOut: true,
      verifier: null, intent: 'diagnose', dirty: true }))
      .toEqual(['repositories', 'disabledSteps', 'verifier', 'developmentOptOut', 'workspace']);
  });

  it.each([
    ['host', ''], ['repositories', []], ['repositories', [' ']], ['nodes', null], ['nodes', [null]], ['disabledSteps', null],
    ['disabledSteps', [1]], ['developmentOptOut', undefined], ['developer', null], ['developer', { id: '', launchCommand: 'x' }],
    ['developer', { id: 'a', launchCommand: '' }], ['verifier', undefined], ['verifier', { id: 'v' }], ['owns', null],
    ['intent', 'ship'], ['dirty', undefined],
  ])('rejects the invalid input %s = %j', (name, value) => {
    expect(() => problems({ [name]: value })).toThrow(new RegExp(`adaptive capability: ${name}`));
  });
});
