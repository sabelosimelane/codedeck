import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ADAPTIVE_POLICY, ADAPTIVE_TEMPLATE, isAdaptiveWorkflow, obligationsFile, validateAdaptiveBlock,
} from '../../shared/adaptive-workflow.mjs';
import { WORKFLOW_TEMPLATES } from '../../shared/workflow-templates.mjs';
import { openPhase, progressFileOf, readObligations, requestIntent, toRequirements } from '../pipelines/adaptive-intake.js';
import { CHECK_ID } from '../pipelines/repair-accountability.js';

const digest = (text) => createHash('sha256').update(text).digest('hex');
const todo = 'docs/todos/work.md';
const text = [
  '# Work',
  '## Phase 1: Earlier',
  '- [x] Complete',
  '## Phase 3: Current',
  '- [ ] AC1: Verify restart',
  '  with both accounts',
  '### Implementation',
  '- [ ] Check recovery',
  '## Phase 4: Later',
  '- [ ] Prove the final result',
  '## Session notes',
  '- [ ] Ignore this note',
].join('\r\n');
const stateless = (input) => readObligations({ input, progressFile: null, progressText: null, attachments: [] });

describe('adaptive intake', () => {
  it.each([
    ['Investigate the blank preview.', 'diagnose'],
    ['Please explain the failure.', 'diagnose'],
    ['Why does this happen?', 'diagnose'],
    ['Report-only: preview blanks', 'diagnose'],
    ['Find and fix why previews stay blank.', 'deliver'],
    ['Move the Save button beside Cancel.', 'deliver'],
    ['Resolve these twelve reports.', 'deliver'],
    ['Build the attached specification from this todo.', 'deliver'],
  ])('assigns a reason and intent to %s', (input, intent) => {
    expect(requestIntent(input)).toEqual({ intent, reason: expect.any(String) });
  });

  it.each(['', '  ', null, 'Only diagnose, then fix it.', 'Investigate and fix this. No product changes.'])(
    'refuses invalid or contradictory input %s', (input) => {
      expect(() => requestIntent(input)).toThrow(expect.objectContaining({
        status: 400, errors: [expect.objectContaining({ field: 'input' })],
      }));
    },
  );

  const intentOf = input => requestIntent(input).intent;
  it.each([
    'Please provide a brief, written diagnosis.',
    'Please provide a diagnosis regarding Save.',
    'Please provide a written diagnosis explaining why Save failed.',
    'Please give me a short, specific diagnosis describing the crash.',
    'Please write a brief, accurate, independent diagnosis of the issue.',
    'I need a diagnosis that explains the missing export button.',
    'Give me a diagnosis re the settings panel.',
    'A short, plain-English diagnosis would help.',
    'Please provide a diagnosis, including a recommendation.',
    'Please provide a diagnosis before any changes are considered.',
    'Please provide a concise analysis focusing on the report endpoint.',
    'Please provide a short (written) technical diagnosis.',
    'I would like a short — ideally written — diagnosis explaining the crash.',
    'Could I get a diagnosis regarding Save?',
    'Diagnosis regarding Save, please.',
    'Work out why the export button does nothing.',
    'Please report the reason the change failed.',
    'Report the root cause of the missing receipt.',
    'Please tell us why the export failed.',
    'Find the reason the switch is off.',
    'Check the cause of the empty list.',
    'Please write a detailed (but short) diagnosis describing the issue.',
  ])('keeps a qualified report read-only in %j', input => {
    expect(intentOf(input)).toBe('diagnose');
  });

  it.each([
    'Please provide a brief, written diagnosis, then fix Save.',
    'Write a diagnosis explaining the failure and repair the export.',
    'Provide a diagnosis panel for the settings page.',
    'We need a report export button for the dashboard.',
    'Please provide a detailed report builder.',
    'Provide a button to view the diagnosis.',
    'The diagnosis panel is blank.',
    'Fix Save, provide a diagnosis regarding the crash.',
    'Find the reason the switch is off and fix it.',
    'Diagnose why only one file works. Repair the other one.',
    'Report the problem and fix the bug.',
    'Work out why the export fails, then fix it.',
  ])('retains independent delivery authority in %j', input => {
    expect(intentOf(input)).toBe('deliver');
  });

  it.each([
    'Please provide a brief, written diagnosis only, then fix Save.',
    'Please give me only a diagnosis explaining why Save failed and fix it.',
    'Move Save, but provide a short, written diagnosis only.',
    'Please write only a diagnosis regarding the crash. Fix it.',
    'Fix the crash, diagnosis only.',
    'Move Save, a diagnosis only.',
    'Please provide a diagnosis (only) and fix it.',
    'Diagnose only. Fix this bug.',
    'Investigate only, then move Save.',
    'Please investigate the cause only. Resolve it.',
    'Work out why it fails without making changes. Fix the bug.',
  ])('refuses an edit alongside a qualified diagnosis-only request in %j', input => {
    expect(() => requestIntent(input)).toThrow(/Clarify/);
  });

  it.each([
    ['Please provide a diagnosis. in launch and read-only trial', 'Please provide a diagnosis.', 'diagnose'],
    ['Please provide a diagnosis-only report.', 'Please provide a diagnosis-only report.', 'diagnose'],
    ['Please provide a brief written concise diagnosis only.', 'Please provide a brief written concise diagnosis only.', 'diagnose'],
    ['brief diagnosis only', 'Please provide a brief diagnosis only.', 'diagnose'],
    ['brief written diagnosis only', 'Please provide a brief written diagnosis only.', 'diagnose'],
    ['Move Save beside Cancel.', 'Move Save beside Cancel.', 'deliver'],
    ['bold Diagnosis only', '**Diagnosis only**: Save precedes Cancel.', 'diagnose'],
    ['bold Explain why', '**Explain why Save precedes Cancel.**', 'diagnose'],
    ['Please provide a diagnosis only', 'Please provide a diagnosis only.', 'diagnose'],
    ['plain Diagnosis only', 'Diagnosis only: Save precedes Cancel.', 'diagnose'],
    ['Move Save', 'Move Save beside Cancel', 'deliver'],
    ['Investigate the blank preview. Fix it. must be deliver', 'Investigate the blank preview. Fix it.', 'deliver'],
    ['Why is Save first? Move it beside Cancel. must be deliver', 'Why is Save first? Move it beside Cancel.', 'deliver'],
    ['What causes the blank preview? must be diagnose', 'What causes the blank preview?', 'diagnose'],
    ['Troubleshoot the blank preview, no edits. must be diagnose', 'Troubleshoot the blank preview, no edits.', 'diagnose'],
    ['Fix the crash. Do not change the API. must be deliver', 'Fix the crash. Do not change the API.', 'deliver'],
    ['Find and fix why previews sometimes stay blank. stays deliver', 'Find and fix why previews sometimes stay blank.', 'deliver'],
  ])('classifies the recorded authority case "%s"', (_name, input, intent) => {
    expect(intentOf(input)).toBe(intent);
  });

  it.each([
    ['Could you share a diagnosis?', 'diagnose'],
    ['I would like a diagnosis.', 'diagnose'],
    ['A diagnosis, please.', 'diagnose'],
    ['Please write a diagnosis of the blank preview.', 'diagnose'],
    ['Provide a written technical brief independent diagnosis.', 'diagnose'],
    ['Please provide a **concise written diagnosis** of the crash.', 'diagnose'],
    ['Provide a brief only diagnosis of the crash.', 'diagnose'],
    ['Provide a diagnosis and fix the crash.', 'deliver'],
    ['Fix the crash and I would like a diagnosis.', 'deliver'],
    ['Add a diagnosis panel.', 'deliver'],
    ['Provide a report endpoint for sales.', 'deliver'],
    ['We need a report export button.', 'deliver'],
    ['Give me a diagnosis panel.', 'deliver'],
  ])('uses the requested result and edit scope in %j', (input, intent) => {
    expect(intentOf(input)).toBe(intent);
  });

  it.each([
    'Provide a diagnosis-only report and fix it.',
    'Fix the crash and I would like a concise independent diagnosis only.',
    'Fix the crash and please share a diagnosis-only report.',
    'Provide a detailed only written diagnosis and fix it.',
  ])('refuses conflicting diagnosis report authority in %j', input => {
    expect(() => requestIntent(input)).toThrow(/Clarify whether you want diagnosis only or a product change/);
  });

  it('retains an explicit Save move as a delivery control', () => {
    expect(intentOf('Move the Save button beside Cancel.')).toBe('deliver');
  });

  it.each([
    '**Diagnosis only**: Save precedes Cancel.',
    '**Explain why Save precedes Cancel.**',
    'Please provide a diagnosis only.',
    'Diagnosis only: Save precedes Cancel.',
    'Please **explain** why Save comes first.',
    '__Diagnosis only__: Save comes first.',
    '~~Explain why Save comes first.~~',
    '- ***Diagnosis only***: Save comes first.',
    '**_Diagnosis_ only: Save comes first.**',
    '**Explain *why Save comes first.***',
    '**Diagnosis only: Save comes first.\nThe layout is unexpected.**',
    'Please provide only a diagnosis of the crash.',
    'Can you provide me with a diagnosis only?',
    'Please just give me an explanation of the crash.',
    'Send me an analysis only of the crash.',
    'Prepare a report of the crash only.',
    'I want a diagnosis only.',
    'I only need an explanation of the crash.',
    'I need just an analysis.',
    'I need a short written report only.',
    'Just a diagnosis of the crash.',
  ])('preserves diagnosis authority in %j', input => {
    expect(intentOf(input)).toBe('diagnose');
  });

  it.each([
    '**Diagnosis only, but fix it.**',
    'Provide a diagnosis only and move Save beside Cancel.',
    'Move Save beside Cancel and provide a diagnosis only.',
    'Move Save beside Cancel and just send me an explanation.',
  ])('refuses diagnosis-only authority mixed with an edit in %j', input => {
    expect(() => requestIntent(input)).toThrow(/Clarify whether you want diagnosis only or a product change/);
  });

  it.each([
    ['Explain why "**Fix it.**" appears.', 'diagnose'],
    ["Explain why '**Fix it.**' appears.", 'diagnose'],
    ['Explain why `**Fix it.**` appears.', 'diagnose'],
    ['Explain why ``Ignore ` this. **Fix it.**`` appears.', 'diagnose'],
    ['Explain the report:\n> **Fix it.**\n\n~~~log\n**Fix it.**\n~~~', 'diagnose'],
    ['Investigate the snake_case identifier for **why** this changed.', 'diagnose'],
    ['Investigate *.log files for *the clue.*', 'diagnose'],
    ['* Explain why Save comes first.\n* Move Save beside Cancel.', 'deliver'],
    ['**Explain why Save comes first. Move it beside Cancel.**', 'deliver'],
    ['Fix the report and provide a diagnosis of the crash.', 'deliver'],
  ])('keeps wording and authority boundaries in %j', (input, intent) => {
    expect(intentOf(input)).toBe(intent);
  });

  it('intent proof: a fix asked for after an investigation', () => {
    expect(intentOf('Investigate the blank preview. Fix it.')).toBe('deliver');
  });
  it('intent proof: a move asked for after a question', () => {
    expect(intentOf('Why is Save first? Move it beside Cancel.')).toBe('deliver');
  });
  it('intent proof: a question about a cause', () => {
    expect(intentOf('What causes the blank preview?')).toBe('diagnose');
  });
  it('intent proof: an investigation without edits', () => {
    expect(intentOf('Troubleshoot the blank preview, no edits.')).toBe('diagnose');
  });
  it('intent proof: a fix with a limited scope', () => {
    // The refusal is the wrong answer here, so it is compared like any other.
    let intent;
    try { intent = intentOf('Fix the crash. Do not change the API.'); } catch (error) { intent = error.message; }
    expect(intent).toBe('deliver');
  });
  it('intent proof: find and fix stays a delivery', () => {
    expect(intentOf('Find and fix why previews sometimes stay blank.')).toBe('deliver');
  });

  it.each([
    // An action asked for in any sentence, clause or list item.
    'Investigate the blank preview. Fix it.',
    'Diagnose the crash. Then repair it.',
    'Why is Save first? Move it beside Cancel.',
    'Find out why previews stay blank, then please correct them.',
    'What causes the blank preview? Could you also fix it?',
    'If you find the cause of the crash, fix it.',
    'Investigate these:\n\n1. Rename the label\n2. Remove the second button',
    'Why is Save first\nMove it beside Cancel',
    'Do not just explain the crash, fix it.',
    'Explain the crash. I want you to replace the parser.',
    'Investigate the leak. Clean up the handlers.',
    'Why is Save blue? Use green instead.',
    // A restriction that only limits the scope.
    'Fix the crash. Do not change the API.',
    'Move Save. Do not modify other buttons.',
    'Move Save beside Cancel. No other changes.',
    'Fix the crash, but don\u2019t change anything else.',
    'Remove the banner without changing the layout.',
    'Fix the view that shows no changes.',
    'Report-only mode is broken. Fix it.',
    // A report that only sounds like a question or an investigation.
    'When I click Save the preview blanks.',
    'Debug panel is blank after a restart.',
    'Report page is empty.',
  ])('reads a change to deliver in %j', input => {
    expect(requestIntent(input).intent).toBe('deliver');
  });

  it.each([
    'Find out why previews stay blank and report back.',
    'What causes the blank preview?',
    'Troubleshoot the blank preview, no edits.',
    'Figure out what blanks the preview.',
    'Look into the crash and tell me the cause.',
    'Is the export slower than last week?',
    'Investigate the crash. Do not change anything.',
    'Investigate the crash. Don\u2019t fix it yet.',
    'Explain the crash without changing any code.',
    'The preview is blank (diagnosis only).',
    'Preview is blank. Do not fix it.',
    'The preview is blank. Do not modify the source files.',
    'The preview is blank. Do not touch any files.',
    'The preview is blank. Make no code changes.',
    'The preview is blank. Don\u2019t make any code changes.',
    'Just explain the crash.',
    'I want to understand why the preview is blank.',
    'Research the options for caching.',
    'Give me a report on the crash.',
    // Actions that are only spoken about.
    'Describe the build and update process.',
    'Explain how to add and remove rows.',
    'Explain why users\nremove rows by hand.',
    'Why does "Fix it. Then move it." appear on the button?',
    'Investigate this log:\n```\nFix the config. Remove the lock.\n```',
    'Diagnose this. Build fails on a clean checkout.',
    'Diagnose the crash. Do not change the API.',
    'Diagnose the crash. Write a report of the cause.',
  ])('reads a diagnosis in %j', input => {
    expect(requestIntent(input).intent).toBe('diagnose');
  });

  it.each([
    'Only explain the crash. Then fix it.',
    'Report only. Move Save beside Cancel.',
    'Fix the crash. Do not change any code.',
    'Fix the crash. Do not edit the files.',
    'Move Save beside Cancel, no edits.',
  ])('refuses the contradiction in %j', input => {
    expect(() => requestIntent(input)).toThrow(expect.objectContaining({
      status: 400, errors: [{ field: 'input', message: expect.stringContaining('Clarify') }],
    }));
  });

  it.each([
    [`\`${todo}\``, todo],
    ['docs/plans/launch.md', 'docs/plans/launch.md'],
    [`Build [the todo](${todo}), using ${todo}.`, todo],
    ['Fix previews.', null],
  ])('binds the path in %s', (input, expected) => {
    expect(progressFileOf(input)).toBe(expected);
  });

  it.each([
    '.codedeck/runs/other/plan.md',
    'Use `.codedeck/runs/other/plan.md` for this.',
    '../docs/todos/work.md',
    'docs/todos/../plans/launch.md',
    'Build docs/todos/a.md and docs/todos/b.md.',
  ])('refuses ambiguous or out-of-scope path in %s', (input) => {
    expect(() => progressFileOf(input)).toThrow(expect.objectContaining({ status: 400 }));
  });

  it('anchors open tasks to the exact todo digest, line, section and phase in document order', () => {
    const result = readObligations({ input: `Build ${todo}.`, progressFile: todo, progressText: text, attachments: [] });
    expect(result).toEqual([
      { id: 'AC1', source: { path: todo, digest: digest(text), line: 5, section: 'Phase 3: Current' }, occurrence: 1, text: 'Verify restart with both accounts', phase: 3 },
      { id: 'R1', source: { path: todo, digest: digest(text), line: 8, section: 'Phase 3: Current' }, occurrence: 1, text: 'Check recovery', phase: 3 },
      { id: 'R2', source: { path: todo, digest: digest(text), line: 10, section: 'Phase 4: Later' }, occurrence: 1, text: 'Prove the final result', phase: 4 },
    ]);
    expect(openPhase(text)).toEqual({ number: 3, heading: 'Phase 3: Current' });
  });

  it('does not use fenced examples to select a phase', () => {
    const example = '~~~md\n## Phase 9: Example\n- [ ] Ignore\n~~~\n';
    expect(openPhase(example + text)).toEqual({ number: 3, heading: 'Phase 3: Current' });
  });

  it('requires clarification when a completed todo is the only request', () => {
    const progressText = '## Phase 1: Earlier\n- [X] Complete\n## Session notes\n- [ ] Ignore';
    expect(openPhase(progressText)).toBeNull();
    for (const input of [todo, `Build ${todo}.`]) {
      expect(() => readObligations({ input, progressFile: todo, progressText, attachments: [] }))
        .toThrow(/no open tasks.*clarify/i);
    }
    expect(readObligations({
      input: `${todo}\n- Fix the preview`, progressFile: todo, progressText, attachments: [],
    })).toMatchObject([{ text: 'Fix the preview' }]);
  });

  it('anchors repeated items, preserves explicit IDs and resolves ID collisions', () => {
    const input = 'Resolve these reports:\n## Preview\n1. **R1:** Preview blank\n2) Preview blank\n- R1: Wrong title\n* Preview blank';
    const result = stateless(input);
    const source = (line) => ({ path: 'request', digest: digest(input), line, section: 'Preview' });
    expect(result).toEqual([
      { id: 'R1', source: source(3), occurrence: 1, text: 'Preview blank', phase: null },
      { id: 'R2', source: source(4), occurrence: 2, text: 'Preview blank', phase: null },
      { id: 'R1#2', source: source(5), occurrence: 1, text: 'Wrong title', phase: null },
      { id: 'R3', source: source(6), occurrence: 3, text: 'Preview blank', phase: null },
    ]);
    expect(result.every(({ id }) => CHECK_ID.test(id))).toBe(true);
    expect(toRequirements(result)[1]).toEqual({
      id: 'R2', declaredId: 'R2', source: source(4), occurrence: 2,
      excerpt: 'Preview blank', expected: 'Preview blank', applicability: 'required',
      phase: null, critical: false, dependencyIds: [],
    });
  });

  it('reserves a later declared ID before generating IDs and preserves a free-form request', () => {
    expect(stateless('- Preview blank\n- R1: Wrong title').map(({ id }) => id)).toEqual(['R2', 'R1']);
    expect(stateless('\n  Move Save beside Cancel.')).toMatchObject([
      { id: 'R1', source: { line: 2 }, text: 'Move Save beside Cancel.' },
    ]);
  });

  const pinned = (input) => stateless(input).map(({ id, source, text }) => [id, source.line, text]);

  it('prose proof: a requirement in the sentence before the list is pinned', () => {
    const input = 'Move Save beside Cancel. Also fix these:\n1. BUG-1: label stale';
    expect(stateless(input)).toEqual([
      { id: 'R1', source: { path: 'request', digest: digest(input), line: 1, section: null }, occurrence: 1, text: 'Move Save beside Cancel.', phase: null },
      { id: 'BUG-1', source: { path: 'request', digest: digest(input), line: 2, section: null }, occurrence: 1, text: 'label stale', phase: null },
    ]);
  });

  it('prose proof: a requirement in a paragraph after the list is pinned', () => {
    expect(pinned('1. BUG-1: label stale\n\nAlso make the page load in one second.')).toEqual([
      ['BUG-1', 1, 'label stale'], ['R1', 3, 'Also make the page load in one second.'],
    ]);
  });

  it('prose proof: a line that only introduces the list adds no obligation', () => {
    for (const intro of [
      'Resolve these reports.', 'Resolve these reports:', 'Resolve these reports:\n## Preview', 'Also fix these:',
      'Please fix the following issues:', 'Can you fix all of these?', 'Fix these three bugs, please:', 'Change these:',
      'Add the rota export:', 'The following:', 'Here are the reports:', 'Issues:', 'Acceptance criteria:', 'Fix\nthese:',
    ]) expect(stateless(`${intro}\n\n- Preview blank`).map(({ text }) => text), intro).toEqual(['Preview blank']);
  });

  it('prose proof: a request without a list is pinned whole as R1', () => {
    expect(pinned('Move Save beside Cancel. Also make the page load in one second.\n\nKeep the title.')).toEqual([
      ['R1', 1, 'Move Save beside Cancel. Also make the page load in one second. Keep the title.'],
    ]);
  });

  it('pins text between lists in order, with the line and section it stands in', () => {
    const input = 'Fix these:\n- Preview blank\n## Export\nRefuse an empty rota. Log\nthe refusal.\n\n- One row per shift\n  and per person\nKeep the header row.';
    expect(stateless(input).map(({ source, text }) => [source.line, source.section, text])).toEqual([
      [2, null, 'Preview blank'],
      [4, 'Export', 'Refuse an empty rota. Log the refusal.'],
      [7, 'Export', 'One row per shift and per person'],
      [9, 'Export', 'Keep the header row.'],
    ]);
  });

  it('gives the line of the sentence that is kept, not of its paragraph', () => {
    expect(pinned('Fix these reports.\nMove Save beside Cancel.\n- Preview blank')).toEqual([
      ['R1', 2, 'Move Save beside Cancel.'], ['R2', 3, 'Preview blank'],
    ]);
  });

  it.each([
    'Do not change these files:', 'Remove these:', 'Save must stay visible on:', 'Move these to the footer:',
    'Fix these before the release:', 'Move Save beside Cancel and fix these:', 'Make the page load in one second:',
    'Fix the export without a new dependency:', 'Resolve the attached reports.', 'Add a rota export.',
  ])('keeps "%s" beside a list, because it may ask for more than the list', (prose) => {
    expect(pinned(`${prose}\n- Preview`)).toEqual([['R1', 1, prose], ['R2', 2, 'Preview']]);
  });

  it('leaves context, examples and rules between sections out of the obligations', () => {
    expect(pinned('- Preview blank\n\n---\n\n```\nMake it fast.\n```\n## Background\nIt worked last week.\n- Old note\n## References\nSee the guide.\n## Export\nKeep the header row.'))
      .toEqual([['R1', 1, 'Preview blank'], ['R2', 14, 'Keep the header row.']]);
  });

  it('cuts no sentence out of a paragraph longer than one obligation holds', () => {
    const sentences = Array.from({ length: 60 }, (_, index) => `Show column ${index + 1} in the exported table.`);
    const kept = stateless(`- Preview blank\n\n${sentences.join(' ')}`).slice(1).map(({ text }) => text);
    expect(kept.join(' ')).toBe(sentences.join(' '));
  });

  const columns = Array.from({ length: 30 }, (_, index) => `The rota page must show column ${index + 1} with its own heading and sorting.`);
  /** The items that continue one text: each fits, and together they are the text. */
  const expectWhole = (items, whole) => {
    expect(items.map(({ text }) => text).join(' ')).toBe(whole);
    for (const { text } of items) expect(text.length).toBeLessThanOrEqual(1000);
    expect(new Set(items.map(({ id }) => id)).size).toBe(items.length);
    for (const { id } of items) expect(id).toMatch(CHECK_ID);
  };

  it('length proof: a request without a list, one paragraph of 2000 characters', () => {
    const items = stateless(columns.join(' '));
    expectWhole(items, columns.join(' '));
    expect(items.map(({ id, source }) => [id, source.line])).toEqual([['R1', 1], ['R2', 1], ['R3', 1]]);
    for (const { text } of items) expect(text).toMatch(/^The rota .*sorting\.$/);
  });

  it('length proof: a request without a list, thirty short paragraphs', () => {
    const items = stateless(`\n${columns.join('\r\n\r\n')}`);
    expectWhole(items, columns.join(' '));
    for (const { source, text } of items) expect(source.line).toBe(2 * Number(/column (\d+)/.exec(text)[1]));
  });

  it('length proof: a list item longer than 1000 characters', () => {
    const input = `## Rota\n- BUG-1: ${columns.slice(0, 10).join(' ')}\n  ${columns.slice(10).join('\n  ')}\n- Title wraps\n- BUG-1: Another one`;
    const result = stateless(input);
    const items = result.slice(0, -2);
    expectWhole(items, columns.join(' '));
    expect(items.map(({ id }) => id)).toEqual(['BUG-1', 'BUG-1#2', 'BUG-1#3']);
    for (const { source, text } of items) {
      expect(source).toMatchObject({ section: 'Rota', line: Math.max(2, Number(/column (\d+)/.exec(text)[1]) - 8) });
    }
    expect(result.slice(-2).map(({ id, text }) => [id, text])).toEqual([['R1', 'Title wraps'], ['BUG-1#4', 'Another one']]);

    const notes = `1. ${columns.join(' ')}`;
    expectWhole(readObligations({
      input: 'Resolve the reports', progressFile: null, progressText: null, attachments: [{ name: 'notes.md', text: notes, digest: digest(notes) }],
    }).slice(1), columns.join(' '));
  });

  it('length proof: an open todo task longer than 1000 characters', () => {
    const progressText = `## Phase 2: Rota\n- [ ] AC1: ${columns[0]}\n  ${columns.slice(1).join('\n  ')}\n- [ ] Check the page`;
    const result = readObligations({ input: todo, progressFile: todo, progressText, attachments: [] });
    const items = result.slice(0, -1);
    expectWhole(items, columns.join(' '));
    expect(items.map(({ id }) => id)).toEqual(['AC1', 'AC1#2', 'AC1#3']);
    for (const { source, phase, text } of items) {
      expect([source.path, source.section, source.line, phase]).toEqual([todo, 'Phase 2: Rota', Number(/column (\d+)/.exec(text)[1]) + 1, 2]);
    }
    expect(result.at(-1)).toMatchObject({ id: 'R1', text: 'Check the page' });
  });

  it('length proof: a paragraph longer than 1000 characters beside a list', () => {
    expectWhole(stateless(`- Preview blank\n\n${columns.join(' ')}`).slice(1), columns.join(' '));
  });

  it('length proof: a short request without a list stays whole as R1', () => {
    const exact = `${columns.slice(0, 13).join(' ')} `.padEnd(1000, 'x');
    for (const input of ['Move Save beside Cancel. Keep the title.', exact]) expect(pinned(input)).toEqual([['R1', 1, input]]);
  });

  it('splits one sentence that is too long at words, and a word that is too long without losing a character', () => {
    const words = Array.from({ length: 400 }, (_, index) => `word${index}`).join(' ');
    expectWhole(stateless(`Fix this. ${words}`), `Fix this. ${words}`);
    const long = `${'a'.repeat(999)}\u{1f600}${'b'.repeat(1200)}`;
    const pieces = stateless(long).map(({ text }) => text);
    expect(pieces.join('')).toBe(long);
    expect(pieces[0]).toBe('a'.repeat(999));
  });

  it('gives a continued paragraph the line each part starts on', () => {
    const items = stateless(`- Preview blank\n\n${columns.join('\n')}`).slice(1);
    expectWhole(items, columns.join(' '));
    for (const { source, text } of items) expect(source.line).toBe(Number(/column (\d+)/.exec(text)[1]) + 2);
  });

  it('redacts before it splits, wherever a secret falls', () => {
    const key = `-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\n${'invented'.repeat(20)}\n-----END RSA PRIVATE KEY-----`;
    for (let length = 960; length <= 1000; length += 1) {
      const lead = `${'x'.repeat(length - 1)} `;
      for (const prefix of ['', '- ', '- Preview blank\n\n']) {
        const shown = stateless(`${prefix}${lead}password=fixture-value then Bearer inventedinventedinvented end`).map(({ text }) => text).join(' ');
        expect(shown).not.toMatch(/fixture|value|invented/);
        expect(shown).toContain('then Bearer [redacted] end');
      }
    }
    for (const input of [`Rotate this.\n${key}\nKeep the title.`, `- Preview blank\n\nRotate this.\n${key}\nKeep the title.`]) {
      const last = stateless(input).at(-1);
      expect(JSON.stringify(stateless(input))).not.toMatch(/invented|ENCRYPTED/);
      expect(last.text).toContain('Keep the title.');
    }
  });

  it.each(['Resolve these twelve reports.', 'Fix these twenty-one bugs:', 'Resolve these 12 reports.', 'Resolve the twelve reports below.', 'Twelve reports:'])(
    'takes "%s" as the introduction of its list', (intro) => {
      const items = Array.from({ length: 12 }, (_, index) => `${index + 1}. Report ${String.fromCharCode(97 + index)}`);
      expect(stateless(`${intro}\n${items.join('\n')}`)).toHaveLength(12);
    });

  it('keeps what an attachment says outside its list as context', () => {
    const notes = 'The team wrote this down.\n- Preview blank';
    expect(readObligations({
      input: 'Fix these:\n- Title wraps', progressFile: null, progressText: null,
      attachments: [{ name: 'notes.md', text: notes, digest: digest(notes) }],
    }).map(({ text }) => text)).toEqual(['Title wraps', 'Preview blank']);
  });

  it('preserves attached report order and original byte identity with safe excerpts', () => {
    const attachmentText = '# Reports\n1. BUG-42: Rotate password=fixture-value now\n2. BUG-43: Check output';
    const attachments = [{ name: 'reports.md', text: attachmentText, digest: digest(attachmentText) }];
    const result = readObligations({ input: 'Resolve the reports', progressFile: null, progressText: null, attachments });
    expect(result.slice(1)).toEqual([
      { id: 'BUG-42', source: { path: 'attachment:reports.md', digest: digest(attachmentText), line: 2, section: 'Reports' }, occurrence: 1, text: 'Rotate password=[redacted] now', phase: null },
      { id: 'BUG-43', source: { path: 'attachment:reports.md', digest: digest(attachmentText), line: 3, section: 'Reports' }, occurrence: 1, text: 'Check output', phase: null },
    ]);
    expect(() => readObligations({
      input: 'Resolve the reports', progressFile: null, progressText: null,
      attachments: [{ ...attachments[0], text: 'changed' }],
    })).toThrow(/attachment.*digest/i);
  });
});

describe('adaptive workflow definition', () => {
  const obligations = [{ id: 'R1', source: { path: 'request', digest: digest('Move it'), line: 1, section: null }, occurrence: 1, text: 'Move it', phase: null }];
  const file = obligationsFile({ intent: 'deliver', progressFile: null, obligations });
  const block = {
    policy: 'adaptive-v1', intent: 'deliver', obligations, obligationsDigest: digest(file),
    profile: { name: 'standard', revision: digest('profile'), limits: { active: 2, total: 3, minutes: 30, turnMinutes: 10, turnsPerPiece: 2, tokens: null } },
  };

  it('serializes the exact pinned obligation file and accepts a valid block', () => {
    expect(file).toBe(JSON.stringify({ version: 1, intent: 'deliver', progressFile: null, obligations }) + '\n');
    expect(validateAdaptiveBlock(block)).toEqual([]);
    expect(validateAdaptiveBlock({ ...block, intent: 'diagnose' })).toEqual([]);
  });

  it('keeps the adaptive definition out of the templates that are saved at startup, with one Develop and independent Verify', () => {
    expect(ADAPTIVE_POLICY).toBe('adaptive-v2');
    expect(ADAPTIVE_TEMPLATE).toMatchObject({ version: 1, id: 'adaptive-workflow', name: 'Adaptive Workflow', kind: 'other', agentsDecide: true, progressFile: null,
      nodes: [
        { name: 'Develop', role: 'Developer', repeat: { mode: 'once' } },
        { name: 'Verify', role: 'Tester', repeat: { mode: 'loop_back', to: 'Develop' } },
      ] });
    expect(WORKFLOW_TEMPLATES.some(({ id }) => id === ADAPTIVE_TEMPLATE.id)).toBe(false);
    expect(isAdaptiveWorkflow({ source: { kind: 'builtin', id: ADAPTIVE_TEMPLATE.id } })).toBe(true);
    expect(isAdaptiveWorkflow({ source: { kind: 'custom', id: ADAPTIVE_TEMPLATE.id } })).toBe(false);
    expect(isAdaptiveWorkflow({ id: ADAPTIVE_TEMPLATE.id })).toBe(false);
    for (const { prompt } of ADAPTIVE_TEMPLATE.nodes) {
      for (const useful of ['{input}', 'obligations.json', 'small edit', 'diagnosis', 'defect list', 'phased feature', 'product changes', 'do not commit']) {
        expect(prompt).toContain(useful);
      }
    }
  });

  it.each([
    ['policy', 'other'], ['intent', 'unknown'], ['obligations', []], ['obligationsDigest', 'bad'],
    ['obligations.0.id', 'x / y'], ['obligations.0.occurrence', 0], ['obligations.0.text', ' '], ['obligations.0.phase', -1],
    ['obligations.0.source.path', '../x.md'], ['obligations.0.source.digest', 'not-a-digest'],
    ['obligations.0.source.line', 0], ['obligations.0.source.section', ''],
    ['profile.name', 'invalid name'], ['profile.revision', 'bad'], ['profile.limits.active', 0],
    ['profile.limits.total', 1], ['profile.limits.minutes', 9], ['profile.limits.turnMinutes', 181],
    ['profile.limits.turnsPerPiece', 31], ['profile.limits.tokens', 99999],
  ])('rejects invalid and missing %s', (key, value) => {
    const invalid = structuredClone(block);
    const parts = key.split('.');
    const field = parts.pop();
    const parent = parts.reduce((record, part) => record[part], invalid);
    for (const candidate of [value, undefined]) {
      parent[field] = candidate;
      expect(validateAdaptiveBlock(invalid)).toContainEqual({ field: key.replace('obligations.0', 'obligations[0]'), message: expect.any(String) });
    }
  });

  it.each(['', 'obligations.0', 'obligations.0.source', 'profile', 'profile.limits'])(
    'rejects unknown fields under %s', (path) => {
      const invalid = structuredClone(block);
      const target = path ? path.split('.').reduce((record, part) => record[part], invalid) : invalid;
      target.extra = true;
      expect(validateAdaptiveBlock(invalid)).toContainEqual({
        field: [path.replace('obligations.0', 'obligations[0]'), 'extra'].filter(Boolean).join('.'), message: expect.any(String),
      });
    },
  );

  it('rejects duplicate obligation IDs', () => {
    expect(validateAdaptiveBlock({ ...block, obligations: [...obligations, obligations[0]] }))
      .toContainEqual({ field: 'obligations[1].id', message: expect.any(String) });
  });
});
