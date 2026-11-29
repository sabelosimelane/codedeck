import { describe, expect, it } from 'vitest';
import { buildAssistantBrief } from '../assistant/brief.js';

describe('assistant brief', () => {
  it('tells the assistant to end a reply with its questions in the list the chat turns into answer cards', () => {
    const brief = buildAssistantBrief('# Situation\n- all clear', { fullPermissions: false });
    expect(brief).toContain('[[QUESTIONS]]');
    expect(brief).toContain('[[/QUESTIONS]]');
    expect(brief).toMatch(/Recommended: \(a\)/);
    expect(brief.trimEnd().endsWith('- all clear')).toBe(true);
  });
  it('names the tools for finding workflows and teams and for acting on runs', () => {
    const brief = buildAssistantBrief('# Situation', { fullPermissions: false });
    for (const tool of ['list_teams', 'list_workflows', 'propose_stop_run', 'propose_answer_run', 'propose_resume_run']) expect(brief).toContain(tool);
  });
  it('tells the assistant to propose straight away what the owner asks for, instead of handing the command back', () => {
    for (const fullPermissions of [false, true]) {
      const brief = buildAssistantBrief('# Situation', { fullPermissions });
      expect(brief).toMatch(/owner asks you to do something a proposal does.*propose it straight away.*never ask whether they will run it themselves/);
      expect(brief).toMatch(/push.*propose_push_main/);
    }
  });
  it('in ask-first mode gives the owner the exact command only for what no proposal can do', () => {
    expect(buildAssistantBrief('# Situation', { fullPermissions: false })).toMatch(/When a proposal is refused, read the reason.*When no proposal can do what is needed.*exact command/);
  });
  it('with full permissions does itself what no proposal covers, unless it is a git commit, merge or push', () => {
    const brief = buildAssistantBrief('# Situation', { fullPermissions: true });
    expect(brief).toMatch(/When no proposal can do what is needed, do it yourself.*git commit, merge or push/);
    expect(brief).not.toMatch(/When no proposal can do what is needed.*tell the owner the exact command/);
  });
  it('tells the assistant to commit blocking changes in Main through propose_commit_main, in both modes', () => {
    for (const fullPermissions of [false, true]) {
      expect(buildAssistantBrief('# Situation', { fullPermissions })).toMatch(/Uncommitted changes in Main block a new task.*propose_commit_main/);
    }
  });
  it('in ask-first mode forbids changing Git and editing files unasked', () => {
    const brief = buildAssistantBrief('# Situation', { fullPermissions: false });
    expect(brief).toContain('never run Git commands that change anything');
    expect(brief).not.toContain('full permissions');
  });
  it('with full permissions lets the agent run commands and edit files, but keeps landing actions on proposals', () => {
    const brief = buildAssistantBrief('# Situation', { fullPermissions: true });
    expect(brief).toContain('You run with full permissions');
    expect(brief).not.toContain('never run Git commands that change anything');
    for (const word of ['propose_commit', 'propose_push_main', 'propose_merge', 'propose_pull_request', 'propose_close']) expect(brief).toContain(word);
    expect(brief).toMatch(/never run git commit, merge or push yourself/);
  });
  it.each([undefined, {}, { fullPermissions: 'yes' }])('refuses options without a boolean fullPermissions: %j', options => {
    expect(() => buildAssistantBrief('# Situation', options)).toThrow('fullPermissions');
  });
  it('refuses an empty situation', () => {
    expect(() => buildAssistantBrief('  ', { fullPermissions: false })).toThrow('brief: situationMarkdown must be non-empty text');
  });
});
