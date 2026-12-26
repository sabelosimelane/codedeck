// Five accepted rounds. Retain the evidence prefixes, ID changes and aliases,
// omitting private paths, commands, source excerpts and unrelated checks.
const scheduler = 'src/scheduler.js';
const packet = 'src/packet.js';
export const repairPremiseRounds = [
  [
    [scheduler, '4.4 and 5.3, node', 'advice.current', 'review-1-1-1'],
    [packet, '1.5, node', 'packet.recent', 'review-1-1-3'],
    [packet, '1.5, node', 'packet.correction', 'review-1-1-4'],
    ['src/binder.js', '1.2 and 1.6, node', 'binding.folder', 'review-1-1-2'],
    ['src/context.jsx', '5.1, 5.2 and 6.4, node', 'review-1-1-5'],
  ],
  [
    [scheduler, 'Task 4.4, node', 'advice.capture', 'review-1-2-1'],
    [packet, 'Task 1.5, node', 'packet.replacement', 'review-1-2-2'],
  ],
  [
    [scheduler, 'Task 4.4, node', 'pane.external.draft', 'review-1-3-1'],
    [packet, 'Task 1.5, node', 'packet.emphasis', 'packet.verbs', 'review-1-3-2'],
  ],
  [
    [scheduler, 'Task 4.4, node', 'capture.withdrawn', 'advice.capture', 'capture.callback.after.change',
      'capture.sockets.changed', 'capture.superseded', 'capture.thread.absent', 'capture.thread.newer',
      'review-1-2-1', 'review-1-4-1', 'review-1-4-2'],
    [packet, 'Task 1.5, node', 'packet.triple.underscore', 'packet.underscore.width', 'review-1-4-3'],
  ],
  [
    ['src/context.js', 'Task 4.4. node', 'capture.instructions', 'review-1-5-1'],
    [packet, 'Task 1.5. node', 'packet.emphasis.four'],
  ],
].map((groups, index) => {
  const attempt = index + 1;
  const content = groups.flatMap(([file, prefix, root, ...aliases]) =>
    [root, ...aliases].flatMap(id => [
      `REPAIR ${attempt} ${id} | ${file} | ${prefix} probe failed`,
      `IMPACT ${attempt} ${id} product`,
      ...(id === root ? [] : [`REPAIR_ALIAS ${attempt} ${id} ${root}`]),
    ])).join('\n');
  return {attempt,content};
});

// The next failure changed task, file and probe prefix. Keep this replay
// separate so the five-round fixture still exercises notes without CASES.
const captureRule = 'Only advice supported by current project instructions can be displayed or inserted';
const claimRule = 'The first claim and advisor call require current readable instructions';
export const crossTaskRounds = [
  ...repairPremiseRounds.slice(0, 4),
  {
    attempt:5,
    content:[
      repairPremiseRounds[4].content,
      `CASES 5 capture.instructions | ${captureRule} | revised delivery=fail; revised insert=fail; unchanged delivery=pass`,
      `CASES 5 review-1-5-1 | ${captureRule} | none: same rule as capture.instructions`,
    ].join('\n'),
  },
  {
    attempt:6,
    content:[
      'REPAIR 6 claim.instructions | src/scheduler.js | Task 4.5. node probe failed',
      'IMPACT 6 claim.instructions product',
      `CASES 6 claim.instructions | ${claimRule} | automatic revised=fail; explicit revised=fail; automatic unchanged=pass; explicit unchanged=pass`,
      'REPAIR 6 review-1-6-1 | src/scheduler.js | Task 4.5. node probe failed',
      'IMPACT 6 review-1-6-1 product',
      'REPAIR_ALIAS 6 review-1-6-1 claim.instructions',
      `CASES 6 review-1-6-1 | ${claimRule} | none: same rule as claim.instructions`,
    ].join('\n'),
  },
];
