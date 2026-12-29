import { describe, expect, it } from 'vitest';
import { buildAdvisoryInput } from '../prompt-suggestions/advisory.js';
import { buildContextPacket } from '../prompt-suggestions/packet.js';
import { CONTEXT_LIMITS, requireContextPacket } from '../../shared/prompt-suggestions.mjs';

const turn = (n, extra = {}) => ({
  turnId: `turn-${n}`, ordinal: n, user: `Request ${n}`,
  assistant: `Reply ${n}`, status: 'completed', ...extra,
});
const input = (turns = [turn(1)], extra = {}) => ({
  conversation: { conversationId: 'conversation', cwd: '/project', fromStart: true, continuous: true, turns },
  ...extra,
});
const exchange = ({ user, assistant }) => ({ user, assistant });
const withheld = reason => ({ state: 'withheld', reason });
const bytes = packet => Buffer.byteLength(JSON.stringify(packet), 'utf8');
const syntheticSecret = 'password: invented-test-value';

describe('buildContextPacket', () => {
  it.each([
    { instructions: [] },
    { instructions: [{ path: 'AGENTS.md', text: syntheticSecret }] },
  ])('rejects the instructions field in conversation-only input %#', extra => {
    const build = () => buildContextPacket(input([turn(1)], extra));
    expect(build).toThrow('input: unexpected field');
    expect(build).not.toThrow(syntheticSecret);
  });

  it('keeps exact conversation text without mutating inputs', () => {
    // Completion ordinals can differ from the order in which requests were asked.
    // The original request is the first one, also when the agent was interrupted before it answered.
    const original = turn(1, { user: ' Objective\n', assistant: null, status: 'aborted' });
    const first = turn(5, { assistant: 'Answer\n' });
    const second = turn(4);
    const latest = turn(6, { user: '  Final request', assistant: 'Final reply\n' });
    const turns = [original, first, second, latest].map(Object.freeze);
    const source = Object.freeze({
      conversation: Object.freeze(input(Object.freeze(turns)).conversation),
    });
    const result = buildContextPacket(source);
    expect(result).toEqual({
      state: 'ready', turnId: latest.turnId, ordinal: 6,
      packet: {
        objective: original.user, exchanges: [exchange(first), exchange(second)], currentRequest: latest.user,
        latestReply: latest.assistant,
      },
    });
    expect(requireContextPacket(result.packet)).toBe(result.packet);
  });

  it('keeps old user corrections ahead of recent optional pairs', () => {
    const turns = Array.from({ length: 11 }, (_, n) => turn(n));
    turns[1].user = 'Do not edit generated files.';
    turns[2].assistant = 'Only use the example here.';
    turns[3].user = 'Use the workspace fixture instead.';
    turns[7].user = 'Continue the analysis.';
    expect(buildContextPacket(input(turns)).packet.exchanges).toEqual([1, 3, 6, 7, 8, 9].map(n => exchange(turns[n])));
  });

  it.each([1, 3, 4, 5, 6, 7])('keeps the latest available pairs in order with %i earlier pairs', count => {
    const earlier = Array.from({ length: count }, (_, n) => turn(n));
    const { packet } = buildContextPacket(input([...earlier, turn(count)]));
    expect(packet.exchanges).toEqual(earlier.slice(-CONTEXT_LIMITS.exchanges).map(exchange));
    expect(bytes(packet)).toBeLessThanOrEqual(CONTEXT_LIMITS.contextBytes);
  });

  it('keeps all available optional pairs when a required correction leaves spare capacity', () => {
    const correction = turn(2, { user: 'Actually use SQLite' });
    const earlier = [turn(0), turn(1), correction, turn(3), turn(4)];
    expect(buildContextPacket(input([...earlier, turn(5)])).packet.exchanges).toEqual(earlier.map(exchange));
  });

  it.each([4, 5, 6])('sends all %i earlier pairs to the advisor in order, including the replacement', count => {
    const earlier = Array.from({ length: count }, (_, n) => turn(n));
    earlier[0].user = 'Implement the service with PostgreSQL';
    earlier[1].user = 'Replace PostgreSQL with SQLite';
    const { packet } = buildContextPacket(input([...earlier, turn(count)]));
    const { context } = JSON.parse(buildAdvisoryInput(packet));
    expect(context.exchanges).toEqual(earlier.map(exchange));
  });

  const LATER_FORMS = ['Swap PostgreSQL for SQLite', 'Move from PostgreSQL to SQLite', 'Drop PostgreSQL and use SQLite'];
  const REPAIR_FORMS = [
    '**Swap** PostgreSQL for SQLite', '**Move** from PostgreSQL to SQLite', '**Drop** PostgreSQL and use SQLite',
    'Migrate from PostgreSQL to SQLite', 'Transition from PostgreSQL to SQLite', 'Ditch PostgreSQL and use SQLite',
    'Convert from PostgreSQL to SQLite', 'Port from PostgreSQL to SQLite',
    'Discard PostgreSQL and use SQLite', 'Scrap PostgreSQL and use SQLite',
  ];
  // Bold italic is also written with both delimiters: "**_Swap_**".
  const EMPHASIS_MARKERS = ['*', '**', '***', '_', '__', '___', '**_', '_**', '__*', '*__',
    // A run of markers can have any length.
    '____', '****', '**__', '__**', '*_*_*', '_'.repeat(40), '*_'.repeat(20), '_'.repeat(1_000)];
  const EMPHASIZED_FORMS = EMPHASIS_MARKERS.flatMap(marker => {
    const emphasis = word => `${marker}${word}${[...marker].reverse().join('')}`;
    return [
      `${emphasis('Swap')} PostgreSQL for SQLite`, `Swap PostgreSQL ${emphasis('for')} SQLite`,
      `${emphasis('Move')} from PostgreSQL to SQLite`,
      `Move ${emphasis('from')} PostgreSQL to SQLite`, `Move from PostgreSQL ${emphasis('to')} SQLite`,
      `${emphasis('Drop')} PostgreSQL and use SQLite`, `Drop PostgreSQL and ${emphasis('use')} SQLite`,
      `${emphasis('Migrating')} ${emphasis('from')} PostgreSQL\n${emphasis('to')} SQLite`,
      `${emphasis('Scrapping')} PostgreSQL and ${emphasis('using')} SQLite`,
      // Emphasis over several words, which starts or ends at a cue.
      `Switch ${emphasis('to SQLite')}`, `Move from PostgreSQL ${emphasis('to SQLite')}`, `Swap PostgreSQL ${emphasis('for SQLite')}`,
      `${emphasis('Please swap')} PostgreSQL for SQLite`, `${emphasis('Move from')} PostgreSQL to SQLite`,
      `${emphasis('Now drop')} PostgreSQL and use SQLite`, `Drop PostgreSQL ${emphasis('and use')} SQLite`,
    ];
  });
  const INFLECTED_FORMS = [
    ...['Migrates', 'Migrated', 'Migrating', 'Transitions', 'Transitioned', 'Transitioning',
      'Converts', 'Converted', 'Converting', 'Ports', 'Ported', 'Porting']
      .map(verb => `${verb} from PostgreSQL to SQLite`),
    ...['Ditches', 'Ditched', 'Ditching', 'Discards', 'Discarded', 'Discarding', 'Scraps', 'Scrapped', 'Scrapping']
      .map(verb => `${verb} PostgreSQL and use SQLite`),
  ];
  const replacementHistory = (user, assistant = 'SQLite confirmed') => [
    turn(0, { user: 'Implement the service with PostgreSQL' }),
    turn(1, { user, assistant }),
    ...Array.from({ length: 6 }, (_, n) => turn(n + 2, { user: 'Continue' })),
    turn(8, { user: 'Check the result' }),
  ];

  it.each([
    'Replace PostgreSQL with SQLite', 'Use SQLite in place of PostgreSQL', 'Switch to SQLite',
    'Change the database to SQLite', 'Actually use SQLite', 'Use SQLite instead',
    'Replacing PostgreSQL with SQLite', 'Switching the database to SQLite', 'Changing the database to SQLite',
    'Change PostgreSQL 15.2 to SQLite', 'Switch config.json to SQLite',
    // The six cases of Verify's second round.
    ...LATER_FORMS,
    // The six cases of its fourth round.
    ...['***', '___'].flatMap(marker => [`${marker}Swap${marker} PostgreSQL for SQLite`,
      `Move ${marker}from${marker} PostgreSQL to SQLite`, `Ditch PostgreSQL and ${marker}use${marker} SQLite`]),
    // The six cases of its fifth round.
    '____Swap____ PostgreSQL for SQLite', 'Move ____from____ PostgreSQL to SQLite', 'Ditch PostgreSQL and ____use____ SQLite',
    '**__Swap__** PostgreSQL for SQLite', '___Swap___ PostgreSQL for SQLite',
    'Move from PostgreSQL ____to____ SQLite', 'Swap PostgreSQL ____for____ SQLite',
    'Switch from PostgreSQL to SQLite', 'Use SQLite in place of PostgreSQL.', 'Switch from PostgreSQL to SQLite.',
    ...REPAIR_FORMS, ...EMPHASIZED_FORMS, ...INFLECTED_FORMS,
    // Inflections, letter case and line breaks.
    'She swaps PostgreSQL for SQLite', 'We swapped PostgreSQL for SQLite', 'SWAPPING PostgreSQL\nFOR SQLite', 'Swap out PostgreSQL with SQLite', 'Swap the database to SQLite',
    'The service moves from PostgreSQL to SQLite', 'We moved from PostgreSQL to SQLite', 'MOVING FROM PostgreSQL\nTO SQLite',
    'The plan drops PostgreSQL and will use SQLite', 'We dropped PostgreSQL, use SQLite', 'DROPPING PostgreSQL and USING SQLite',
    // Dots inside a name or version do not end the clause.
    'Swap PostgreSQL 15.2 for SQLite', 'Move from config.json to SQLite', 'Drop PostgreSQL 15.2 and use SQLite',
    // The same replacements in another order, or over two sentences.
    'Move the service from PostgreSQL to SQLite', 'Move to SQLite from PostgreSQL', 'Use SQLite and drop PostgreSQL',
    'Drop PostgreSQL. Use SQLite.', 'Drop PostgreSQL!\n\nUse SQLite.', 'Use SQLite. Drop PostgreSQL.', 'Drop PostgreSQL in favour of SQLite', 'Drop PostgreSQL in favor of SQLite',
  ])('preserves the replacement through history trimming: %s', user => {
    const turns = replacementHistory(user);
    const { packet } = buildContextPacket(input(turns));
    expect(packet.objective).toBe(turns[0].user);
    expect(packet.exchanges).toEqual([1, 3, 4, 5, 6, 7].map(n => exchange(turns[n])));
    expect(packet.currentRequest).toBe(turns[8].user);
  });

  it.each(['Replace PostgreSQL with SQLite', ...LATER_FORMS, ...REPAIR_FORMS])('withholds if a required replacement reply is unsafe, missing or oversized: %s', user => {
    expect(buildContextPacket(input(replacementHistory(user, syntheticSecret)))).toEqual(withheld('unsafe_context'));
    expect(buildContextPacket(input(replacementHistory(user, null)))).toEqual(withheld('incomplete_history'));
    expect(buildContextPacket(input(replacementHistory(user, '🧪'.repeat(8192))))).toEqual(withheld('context_too_large'));
  });

  it('withholds when explicit replacements exceed the exchange count', () => {
    const turns = replacementHistory('Replace PostgreSQL with SQLite');
    for (const turn of turns.slice(2, 8)) turn.user = 'Switch to SQLite';
    expect(buildContextPacket(input(turns))).toEqual(withheld('context_too_large'));
  });

  it.each([...LATER_FORMS, ...REPAIR_FORMS])('withholds when seven replacements exceed the exchange count: %s', user => {
    const turns = replacementHistory(user);
    for (const turn of turns.slice(2, 8)) turn.user = user;
    expect(buildContextPacket(input(turns))).toEqual(withheld('context_too_large'));
  });

  it.each(LATER_FORMS)('keeps the replacement when the byte limit trims the optional pairs: %s', user => {
    const turns = replacementHistory(user, 'b'.repeat(16_000));
    for (const turn of turns.slice(2, 8)) turn.assistant = 'c'.repeat(6_000);
    expect(buildContextPacket(input(turns)).packet.exchanges).toEqual([1, 6, 7].map(n => exchange(turns[n])));
  });

  it.each([
    'Swap the arguments. Send it with the report', 'Move from the parser. Go to the client', 'Move the parser. Copy it from here to there',
    'Drop the table. Run the tests. Use tabs',
    '**Migrate** from the parser. Go **to** the client', 'Transition the parser. Copy it from here to there',
    'Convert from the parser. Go to the client', 'Port from the parser. Go to the client',
    'Ditch the table. Run the tests. Use tabs', 'Discard the table. Run the tests. Use tabs',
    '**Scrap** the table. Run the tests. **Use** tabs',
    '____Scrap____ the table. Run the tests. ____Use____ tabs', '**__Migrate__** from the parser. Go ____to____ the client',
  ])('does not join parts of a replacement across unrelated sentences: %s', user => {
    const turns = replacementHistory(user);
    expect(buildContextPacket(input(turns)).packet.exchanges).toEqual(turns.slice(2, 8).map(exchange));
  });

  it.each([
    'swap ', 'move ', 'move from ', 'drop ', 'use ', 'for with from to ',
    'migrate ', '**transition** **from** ', 'convert ', 'port ', 'ditch ', 'discard ', '***scrap*** ', 'move **to ', '** swap** ', '___swap___ ', 'move ___to ', '___',
  ])('scans 60,000 repetitions of %j in linear time', cue => {
    const turns = replacementHistory(`${cue.repeat(60_000)}report. Send it to the team with a note for them.`);
    const start = performance.now();
    const { packet } = buildContextPacket(input(turns));
    expect(packet.exchanges).toEqual(turns.slice(2, 8).map(exchange));
    expect(performance.now() - start).toBeLessThan(3_000);
  });

  it.each([
    ['one unbroken run', run => run],
    ['a run after a space', run => ` ${run}`],
    ...['swap', 'move', 'drop', 'use', 'from', 'for', 'to'].flatMap(cue => [
      [`a run before "${cue}"`, run => `the ${run}${cue} `],
      [`a run after "${cue}"`, run => `the ${cue}${run} `],
      [`a run after "${cue}" that ends in a word`, run => `the ${cue}${run}`],
    ]),
  ])('scans 60,000 emphasis markers in linear time: %s', (_, place) => {
    for (const run of ['_'.repeat(60_000), '*_'.repeat(30_000)]) {
      const turns = replacementHistory(`${place(run)}report. Look at the result.`);
      const start = performance.now();
      const { packet } = buildContextPacket(input(turns));
      expect(packet.exchanges).toEqual(turns.slice(2, 8).map(exchange));
      expect(performance.now() - start).toBeLessThan(3_000);
    }
  });

  it.each(['.', '!', '?'])('does not carry a change cue across a sentence ending in %s', punctuation => {
    const turns = replacementHistory(`Change the database${punctuation} Go to SQLite`);
    expect(buildContextPacket(input(turns)).packet.exchanges).toEqual(turns.slice(2, 8).map(exchange));
  });

  it('scans repeated change words without backtracking across the clause or treating the next sentence as a correction', () => {
    const turns = replacementHistory(`${'change '.repeat(60_000)}report. Send it to the team.`);
    const start = performance.now();
    const { packet } = buildContextPacket(input(turns));
    expect(packet.exchanges).toEqual(turns.slice(2, 8).map(exchange));
    expect(performance.now() - start).toBeLessThan(3_000);
  });

  // Ten turns, of which the second is far outside the six most recent.
  const withSecond = extra => Array.from({ length: 10 }, (_, n) => turn(n, n === 1 ? extra : {}));

  it.each([
    'Never push to main.', 'Please avoid touching the config.', 'No, keep everything local.', 'Leave the config alone.',
    'Work without network access.', 'You must not deploy.',
    "Don't deploy.", 'Don’t deploy.', 'dont deploy', "It can't use the network.", 'You shouldn’t rename it.', 'I won`t approve a rename.', 'DO\nNOT deploy.', 'Do _not_ deploy.',
    'Nothing in server/ may change.', 'Neither file may change.', 'Refrain from refactoring.', 'Skip the migration.', 'Ignore the client.', 'Everything except the client.',
    'Stay on this branch.', 'Keep the public names.', 'Just the parser, please.', 'Limit it to the parser.', 'At most two files.', 'Read-only, please.', 'It must stay compatible.', 'It should use tabs.', 'Always ask me.',
    'Ask me before you commit.', 'Wait until I have looked.', 'Hold off on the release.', 'The client is off limits.', 'Hands off the schema.',
    'Actually, use the other parser.', 'Use pnpm rather than npm.', 'I meant the other file.', 'That is wrong.', 'Revert that change.', 'Undo it.', 'Roll it back.', 'Go back to the first version.', 'Cancel the rename.', 'Forget the rename.', 'I prefer the short name.',
  ])('keeps a limit or correction from beyond the recent exchanges: %j', user => {
    const turns = withSecond({ user });
    expect(buildContextPacket(input(turns)).packet.exchanges).toEqual([1, 4, 5, 6, 7, 8].map(n => exchange(turns[n])));
  });

  it('keeps a ready packet for an ordinary conversation whose requests use everyday words', () => {
    const users = [
      'Diagnose the intermittent failure locally',
      'Can you just check the logs?',
      'Do not change the public API',
      'Look at the retry path but keep the timeout',
      'Should we add a test first?',
      'Only run the isolated case',
      'Wait, also compare the base branch',
      'Continue with the remaining files',
      'Summarize what you found',
    ];
    const turns = users.map((user, n) => turn(n, { user }));
    const result = buildContextPacket(input(turns));
    expect(result.state).toBe('ready');
    expect(result.packet.objective).toBe(users[0]);
    expect(result.packet.currentRequest).toBe(users[8]);
    expect(result.packet.latestReply).toBe('Reply 8');
    expect(result.packet.exchanges.map(entry => entry.user)).toContain('Do not change the public API');
    expect(result.packet.exchanges.length).toBeLessThanOrEqual(CONTEXT_LIMITS.exchanges);
  });

  it.each([
    'Continue the analysis.', 'Run the tests.', 'Fix the timer', 'Add a test for the parser.', 'Explain the result.', 'Keep going.', 'Commit it.',
    'Show the notes and the known nodes.', 'What does this function do?', 'I want a summary.',
    'Can you just check the logs?', 'Should we add a test first?', 'Wait, also compare the base branch',
    'Drop the file here', 'Move the helper to utils', 'Fix the swap file', 'Swap the two arguments', 'Read the values from the file', 'Use the parser with the fixture',
    'Drop the column used by the report', 'Fix the drop-down and use the theme colour', 'Remove the backdrop and use the panel',
    'Move the helper **to utils**', '**Please move** the helper to utils', '**Now drop** the file here',
    'Migrate the helper to utils', '**Migrate** the helper **to** utils', 'Transition the task to review',
    'Convert the value to a string', 'Port the helper to utils', 'Ditch the file here', '**Ditch** the file here',
    'Discard the file here', 'Scrap the file here',
  ])('leaves a plain request optional: %j', user => {
    const turns = withSecond({ user });
    expect(buildContextPacket(input(turns)).packet.exchanges).toEqual([3, 4, 5, 6, 7, 8].map(n => exchange(turns[n])));
  });

  it('takes the first request for the objective when its turn was interrupted, without repeating it', () => {
    const turns = [turn(0, { user: 'Find the leak. Do not push anything.', assistant: null, status: 'aborted' }), turn(1, { user: 'continue' })];
    expect(buildContextPacket(input(turns)).packet).toEqual({
      objective: turns[0].user, exchanges: [], currentRequest: 'continue', latestReply: 'Reply 1',
    });
  });

  it('requires a limit of the first completed turn when that turn is not the objective', () => {
    const turns = withSecond({ user: 'Never push.' });
    turns[0] = turn(0, { assistant: null, status: 'aborted' });
    expect(buildContextPacket(input(turns)).packet.exchanges[0]).toEqual(exchange(turns[1]));
  });

  it.each(['aborted', 'running'])('withholds when an earlier %s turn states a limit no exchange can show', status => {
    const between = user => input([turn(0), turn(1, { user, assistant: null, status }), turn(2, { user: 'continue' })]);
    expect(buildContextPacket(between('Do not push anything.'))).toEqual(withheld('incomplete_history'));
    // Text that could not be read may have been one.
    expect(buildContextPacket(between(null))).toEqual(withheld('incomplete_history'));
    expect(buildContextPacket(between('Run the tests.')).packet.exchanges).toEqual([exchange(turn(0))]);
  });

  it('withholds when the text of an old request is unknown, however far back', () => {
    expect(buildContextPacket(input(withSecond({ user: null })))).toEqual(withheld('incomplete_history'));
  });

  it('withholds an interrupted first request that is unknown or sensitive', () => {
    const interrupted = user => input([turn(0, { user, assistant: null, status: 'aborted' }), turn(1)]);
    expect(buildContextPacket(interrupted(null))).toEqual(withheld('missing_objective'));
    expect(buildContextPacket(interrupted(syntheticSecret))).toEqual(withheld('unsafe_context'));
  });

  it('withholds when later corrections alone exceed the exchange count', () => {
    const turns = [turn(0), ...Array.from({ length: 7 }, (_, n) => turn(n + 1, { user: 'Stop at the fixture.' })), turn(8)];
    expect(buildContextPacket(input(turns))).toEqual(withheld('context_too_large'));
  });

  it('takes a required UTF-8 packet at exactly 32 KiB and withholds one extra byte', () => {
    const source = input([turn(1, { assistant: '🧪' })]);
    const baseline = bytes(buildContextPacket(source).packet);
    const spare = CONTEXT_LIMITS.contextBytes - baseline;
    const atLimit = '🧪'.repeat(1 + Math.floor(spare / 4)) + 'a'.repeat(spare % 4);
    source.conversation.turns[0].assistant = atLimit;
    const result = buildContextPacket(source);
    expect(result.state).toBe('ready');
    expect(bytes(result.packet)).toBe(32768);
    expect(result.packet.latestReply).toBe(atLimit);
    source.conversation.turns[0].assistant += 'a';
    expect(buildContextPacket(source)).toEqual(withheld('context_too_large'));
  });

  it('trims only the oldest optional complete pairs before withholding required corrections', () => {
    const turns = [
      turn(0, { assistant: 'a'.repeat(10000) }),
      turn(1, { user: 'Only change the fixtures.', assistant: 'b'.repeat(16000) }),
      turn(2, { assistant: 'c'.repeat(10000) }),
      turn(3, { assistant: 'd'.repeat(5000) }),
      turn(4, { assistant: 'e'.repeat(5000) }),
    ];
    expect(buildContextPacket(input(turns)).packet.exchanges).toEqual([exchange(turns[1]), exchange(turns[3])]);
    turns[1].assistant = '🧪'.repeat(8192);
    expect(buildContextPacket(input(turns))).toEqual(withheld('context_too_large'));
  });

  it.each([
    ['no conversation', input([], { conversation: null }), withheld('missing_objective')],
    ['missing start', input([turn(1)], { conversation: { ...input().conversation, fromStart: false } }), withheld('missing_objective')],
    ['empty turns', input([]), { state: 'waiting' }],
    ['running latest turn', input([turn(1), turn(2, { status: 'running' })]), { state: 'waiting' }],
    ['aborted latest turn', input([turn(1), turn(2, { status: 'aborted' })]), { state: 'waiting' }],
    ['history gap', input([turn(1)], { conversation: { ...input().conversation, continuous: false } }), withheld('incomplete_history')],
    ['objective missing', input([turn(1, { user: null }), turn(2)]), withheld('missing_objective')],
    ['latest user missing', input([turn(1), turn(2, { user: null })]), withheld('incomplete_history')],
    ['latest reply missing', input([turn(1), turn(2, { assistant: null })]), withheld('missing_reply')],
    ['earlier user missing', input([turn(1), turn(2, { user: null }), turn(3)]), withheld('incomplete_history')],
    ['earlier reply missing', input([turn(1), turn(2, { assistant: null }), turn(3)]), withheld('incomplete_history')],
  ])('returns the exact state for %s', (_case, source, expected) => {
    expect(buildContextPacket(source)).toEqual(expected);
  });

  it.each([
    ['input', () => null],
    ['conversation', source => { source.conversation = []; }],
    ['conversationId', source => { delete source.conversation.conversationId; }],
    ['cwd', source => { source.conversation.cwd = 'relative'; }],
    ['fromStart', source => { source.conversation.fromStart = 1; }],
    ['continuous', source => { source.conversation.continuous = null; }],
    ['turns', source => { source.conversation.turns = {}; }],
    ['turns.0', source => { delete source.conversation.turns[0]; }],
    ['turnId', source => { source.conversation.turns[0].turnId = ''; }],
    ['ordinal', source => { source.conversation.turns[0].ordinal = -1; }],
    ['user', source => { source.conversation.turns[0].user = '\uD800'; }],
    ['assistant', source => { delete source.conversation.turns[0].assistant; }],
    ['status', source => { source.conversation.turns[0].status = syntheticSecret; }],
  ])('rejects malformed %s without exposing its value', (field, mutate) => {
    const source = input();
    const mutated = mutate(source);
    const build = () => buildContextPacket(mutated === null ? null : source);
    expect(build).toThrow(field);
    expect(build).not.toThrow(syntheticSecret);
  });

  it.each([
    ['objective', input([turn(1, { user: syntheticSecret }), turn(2)])],
    ['current request', input([turn(1), turn(2, { user: syntheticSecret })])],
    ['latest reply', input([turn(1), turn(2, { assistant: syntheticSecret })])],
    ['required correction text', input([turn(1), turn(2, { user: `Do not repeat ${syntheticSecret}` }), turn(3)])],
    ['required correction reply', input([turn(1), turn(2, { user: 'Use this instead.', assistant: syntheticSecret }), turn(3)])],
    ['embedded credential URL', input([turn(1, { assistant: 'Example https://user:invented@invalid.test' })])],
  ])('withholds sensitive content in %s', (_case, source) => {
    expect(buildContextPacket(source)).toEqual(withheld('unsafe_context'));
  });

  it.each(['user', 'assistant'])('excludes a sensitive optional %s and all older optional pairs', field => {
    const turns = [
      turn(0), turn(1, { user: 'Use the fixture instead.' }), turn(2),
      turn(3, { [field]: syntheticSecret }), turn(4), turn(5),
    ];
    expect(buildContextPacket(input(turns)).packet.exchanges).toEqual([exchange(turns[1]), exchange(turns[4])]);
  });
});
