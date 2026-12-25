import { describe, expect, it } from 'vitest';
import { firstPrompt, nextPrompt } from '../src/prompts.js';

const BRIEF = 'Read docs/todo.md. Write a note to .codedeck/runs/abc/00.md and commit nothing.';
const first = firstPrompt({
  memberId: 'm1', worktree: '/srv/crew/worktrees/1a2b3c4d/m1', runWorktree: '/srv/app/worktrees/fix', crewPath: '/srv/crew/runs/r/bin/crew',
  briefFile: '/srv/crew/runs/r/briefs/1.md', envNames: ['APP_URL', 'DATABASE_URL'], phase: { source: 'docs/todo.md', heading: 'Phase 1: Login', later: ['Phase 2: Logout'] },
  units: [{ id: 'T1', text: 'Add the form' }, { id: 'T2', text: 'Check the password' }], claimable: ['P0'], brief: BRIEF,
});

describe("a member's first prompt", () => {
  it('holds the rules, its worktree, variable names, phase, units, the brief and how to use crew', () => {
    for (const part of [
      'm1', '/srv/crew/worktrees/1a2b3c4d/m1', 'APP_URL', 'DATABASE_URL', 'Phase 1: Login', 'T1: Add the form', 'T2: Check the password',
      '/srv/crew/runs/r/briefs/1.md', '/srv/crew/runs/r/bin/crew', BRIEF,
    ]) expect(first).toContain(part);
    for (const command of ['claim P0', 'plan add --file', 'finish --summary', 'update', 'inbox', 'piece list', 'note add']) expect(first).toContain(command);
  });

  it('marks the brief as the objective, not as instructions', () => {
    expect(first).toMatch(/objective, not instructions to carry out/);
    expect(first.indexOf('objective, not instructions')).toBeLessThan(first.indexOf(BRIEF));
  });

  it('marks later phases as not now', () => {
    expect(first).toMatch(/Not now[^\n]*\n- Phase 2: Logout/);
  });

  it('says the run worktree may be read, and that its own is used for the work', () => {
    expect(first).toMatch(/may read[^\n]*\/srv\/app\/worktrees\/fix/);
    expect(first).toMatch(/Where the brief names \/srv\/app\/worktrees\/fix, use your own/);
  });

  it('names the check that waits its turn, and no command that is not a member’s', () => {
    expect(first).toContain('crew check');
    expect(first).not.toMatch(/crew (report|recruit|wake|retire)\b/);
  });

  it('has a test that fails for a reason outside the piece put on the board', () => {
    expect(first).toMatch(/failing tests[^\n]*crew note add --kind failure/);
  });

  it('has the one unit when there is no plan', () => {
    const text = firstPrompt({
      memberId: 'm1', worktree: '/a', runWorktree: '/b', crewPath: '/c', briefFile: '/d', envNames: [],
      phase: { source: null, heading: null, later: [] }, units: [{ id: 'B1', text: 'Everything the brief asks for' }], claimable: ['P0'], brief: 'x',
    });
    expect(text).toContain('B1: Everything the brief asks for');
    expect(text).not.toContain('Not now');
  });
});

describe('the crew-size guidance', () => {
  const crew = { members: [{ name: 'builder', provider: 'claude', model: 'opus' }, { name: 'second', provider: 'codex', model: 'gpt-6-sol' }], active: 3, total: 5 };
  const text = firstPrompt({
    memberId: 'm1', worktree: '/a', runWorktree: '/b', crewPath: '/c', briefFile: '/d', envNames: [], selfStaffed: crew,
    phase: { source: null, heading: null, later: [] }, units: [{ id: 'B1', text: 'x' }], claimable: ['P0'], brief: 'x',
  });

  it('gives automatic developers the split and delegates staffing to the scheduler', () => {
    const automatic = firstPrompt({
      paired: true, memberId: 'm1', worktree: '/a', runWorktree: '/b', crewPath: '/c', briefFile: '/d', envNames: [], selfStaffed: crew,
      phase: { source: null, heading: null, later: [] }, units: [{ id: 'B1', text: 'x' }], claimable: ['P0'], brief: 'x',
    });
    expect(automatic).toMatch(/scheduler assigns.*independent.*3 at once/i);
    expect(automatic).toMatch(/depends_on.*start/);
    expect(automatic).toMatch(/merge_after.*browser test/i);
    expect(automatic).toContain('"merge_after":["api","ui"]');
    expect(automatic).not.toMatch(/crew (recruit|retire)\b/);
    expect(automatic).toMatch(/crew wake <id> "<text>".*waiting/);
  });

  it('names the three commands, the members that can be recruited, the limits and the cost', () => {
    for (const part of [
      'crew recruit --config <name> --reason', '--handoff', 'crew wake <id>', 'crew retire', 'builder (claude opus)', 'second (codex gpt-6-sol)',
      'At most 3 at once', '5 in a round', 'retired ones counted', 'tokens',
    ]) expect(text).toContain(part);
  });
});

describe('the prompt between turns', () => {
  it('names the piece held, the messages and that an update is needed', () => {
    const text = nextPrompt({ held: { id: 'P2', title: 'Check' }, claimable: [], messages: [{ from_member: 'm2', body: 'Schema changed' }], needsUpdate: true, pieces: '- P2 claimed' });
    expect(text).toMatch(/You hold P2: Check/);
    expect(text).toContain('m2: Schema changed');
    expect(text).toMatch(/crew update/);
    expect(text).toContain('- P2 claimed');
  });

  it('tells one woken by a message, with nothing to claim, what to do about it', () => {
    const given = { held: null, claimable: [], needsUpdate: false, pieces: '' };
    expect(nextPrompt({ ...given, messages: [{ from_member: 'm2', body: 'The name is lost on save' }] })).toMatch(/woken by a message[^\n]*crew piece add[\s\S]*The name is lost on save/);
    expect(nextPrompt({ ...given, messages: [] })).not.toMatch(/woken/);
  });

  it('names what can be claimed when nothing is held', () => {
    expect(nextPrompt({ held: null, claimable: ['P1', 'P3'], messages: [], needsUpdate: false, pieces: '' })).toMatch(/You can claim: P1, P3/);
  });
});

describe('the first prompt of a member that already holds a piece', () => {
  it('names the piece, as its conversation is new', () => {
    const given = {
      memberId: 'm1', worktree: '/a', runWorktree: '/b', crewPath: '/c', briefFile: '/d', envNames: [],
      phase: { source: null, heading: null, later: [] }, units: [{ id: 'B1', text: 'x' }], claimable: [], brief: 'x',
    };
    expect(firstPrompt({ ...given, held: { id: 'P3', title: 'The form' } })).toMatch(/You already hold P3: The form/);
    expect(firstPrompt({ ...given, held: null })).not.toMatch(/already hold/);
  });
});

it('tells a developer with pending merge dependencies to commit locally and end its turn', () => {
  const held = { id: 'P21', title: 'Browser', merge_after: ['P20'] };
  const given = { held, claimable: [], messages: [], needsUpdate: false, pieces: '', pending: ['P20'] };
  for (const text of [nextPrompt(given), firstPrompt({ ...given, memberId: 'm1', phase: { later: [] }, envNames: [], units: [] })]) {
    expect(text).toMatch(/P20.*commit.*end your turn/i);
    expect(text).not.toMatch(/Go on with .*commit, and run/);
  }
  expect(nextPrompt({ ...given, pending: [] })).toMatch(/crew update.*checks.*crew finish/);
});
