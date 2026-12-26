// Historical selection logic from 988e57423, task 1.5. Only synthetic,
// non-sensitive completed exchanges enter this isolated regression.
const CONTEXT_LIMITS = {exchanges:6};
const pairContainsSensitiveText = () => false;
const withheld = reason => ({state:'withheld',reason});
// Wordings that state a limit or take something back. Wide on purpose: a plain request taken for a limit
// costs room, or a withheld suggestion when there are too many; a limit that is dropped is advice against
// what the user said. English only: a limit in another language is kept no longer than any other request.
const LIMIT_WORDS = [
  // Negation. Every contraction ends in n't; the listed ones are also typed without the apostrophe.
  'no', 'nope', 'not', 'never', 'none', 'nothing', 'nobody', 'nowhere', 'neither', 'nor', 'cannot', 'without', "[a-z]+n't",
  '(?:do|does|did|ca|wo|would|should|could|must|is|are|was|were|has|have|had|need|ai)nt',
  // How far to go.
  'only', 'just', 'solely', 'except', 'unless', 'until', 'till', 'before', 'within', 'but', 'however', 'at (?:most|least)', 'up to', 'max', 'maximum', 'minimum',
  'must', 'should', 'shall', 'have to', 'has to', 'always', 'limit[a-z]*', 'restrict[a-z]*', 'exclud[a-z]*', 'read[ -]only', 'local(?:ly)?', 'off[ -]limits', 'out of scope',
  // Leave it as it is, or wait.
  'avoid[a-z]*', 'refrain[a-z]*', 'stop[a-z]*', 'skip[a-z]*', 'omit[a-z]*', 'ignor[a-z]*', 'disregard[a-z]*', 'leav(?:e|ing)', 'stay[a-z]*', 'remain[a-z]*',
  'keep(?! (?:going|it up)(?![a-z]))', 'preserv[a-z]*', 'hands off', 'hold', 'wait', 'pause', 'ask', 'confirm', 'approv[a-z]*', 'permission', 'forbid[a-z]*', 'forbidden', 'prohibit[a-z]*',
  // Something said or done before no longer stands.
  'replac(?:e|es|ed|ing)', 'in place of', 'in favou?r of',
  'instead', 'rather', 'actually', 'prefer[a-z]*', 'meant', 'mean', 'wrong', 'incorrect', 'mistake[a-z]*', 'correction', 'sorry', 'revert[a-z]*', 'undo[a-z]*', 'cancel[a-z]*', 'abort[a-z]*',
  'forget', 'roll(?:ed|ing)? (?:[a-z]+ )?back', 'rollback', '(?:go|change|put|back) (?:[a-z]+ )?(?:back|out)',
];
// Not \b: `_not_` is Markdown for a stressed "not".
const LIMIT = new RegExp(`(?<![\\p{L}\\p{N}])(?:${LIMIT_WORDS.join('|')})(?![\\p{L}\\p{N}])`, 'iu');
// Replacements told by two or three words together, because each alone is in plain requests ("Drop the file here").
// Sentence punctuation separates clauses. A dot inside a version or filename stays in the clause.
// Markdown emphasis may start or end at a cue: "**Swap** X for Y", "Switch **to SQLite**", "**_Swap_** X for Y".
// Match whole marker runs. The space before "to" anchors the scan so long runs stay linear.
const EMPHASIS = '[*_]*';
const REPLACEMENT_CUE = new RegExp([
  String.raw`(?<![\p{L}\p{N}])(?:(?<change>chang(?:e|es|ed|ing)|switch(?:es|ed|ing)?)|(?<swap>swap(?:s|ped|ping)?)`
    + String.raw`|(?<move>(?:mov|migrat)(?:e|es|ed|ing)|(?:transition|convert|port)(?:s|ed|ing)?)`
    + String.raw`|(?<drop>(?:drop|scrap)(?:s|ped|ping)?|ditch(?:es|ed|ing)?|discard(?:s|ed|ing)?)`
    + String.raw`|(?<use>use|using)|(?<from>from)|(?<for>for|with))(?=${EMPHASIS} )`,
  String.raw` ${EMPHASIS}(?<to>to)(?![\p{L}\p{N}])`,
  String.raw`(?<end>[.!?])(?= |$)`,
].join('|'), 'giu');
const APOSTROPHES = /[\u2018\u2019\u02bc\u00b4\u0060\uff07]/g;
function mayStateLimit(user) {
  if (user === null) return true;
  const text = user.replace(APOSTROPHES, "'").replace(/\s+/g, ' ');
  if (LIMIT.test(text)) return true;

  return statesReplacement(text);
}

/**
 * Match change or swap with a destination, move verbs with both ends, and drop verbs with use.
 * The last two patterns allow the existing alternate cue orders.
 * One pass over the text: it only remembers in which sentence each cue was last seen, so repeated cues rescan nothing.
 */
function statesReplacement(text) {
  let sentence = 0;
  const lastSeen = {};
  const seen = (cue, sentencesBack = 0) => sentence - lastSeen[cue] <= sentencesBack;
  for (const { groups } of text.matchAll(REPLACEMENT_CUE)) {
    const cue = Object.keys(groups).find(name => groups[name] !== undefined);
    if (cue === 'end') {
      sentence += 1;
      continue;
    }
    if (cue === 'to' && (seen('change') || seen('swap'))) return true;
    if (cue === 'for' && seen('swap')) return true;
    // "Drop PostgreSQL. Use SQLite." is one replacement in two sentences.
    if (cue === 'use' && seen('drop', 1)) return true;
    if (cue === 'drop' && seen('use', 1)) return true;
    // "Move the helper to utils" replaces nothing: a move counts once both its ends are named.
    if (cue === 'from' && seen('move')) {
      if (seen('moveTo')) return true;
      lastSeen.moveFrom = sentence;
    }
    if (cue === 'to' && seen('move')) {
      if (seen('moveFrom')) return true;
      lastSeen.moveTo = sentence;
    }
    lastSeen[cue] = sentence;
  }
  return false;
}

/** `original` is the turn whose request is the objective, which the packet always holds. */
function selectExchanges(previous, original) {
  const history = previous.map(turn => ({
    required: turn !== original && mayStateLimit(turn.user),
    exchange: { user: turn.user, assistant: turn.assistant },
  }));
  const requiredCount = history.filter(entry => entry.required).length;
  const optionalCapacity = CONTEXT_LIMITS.exchanges - requiredCount;
  if (optionalCapacity < 0) return withheld('context_too_large');

  // Fill any room around the corrections with the most recent optional pairs.
  const optional = history.filter(entry => !entry.required);
  const recent = new Set(optional.slice(Math.max(0, optional.length - optionalCapacity)));
  const selected = history.filter(entry => entry.required || recent.has(entry));
  if (selected.some(({ exchange }) => exchange.user === null || exchange.assistant === null)) {
    return withheld('incomplete_history');
  }

  if (selected.some(entry => entry.required && pairContainsSensitiveText(entry.exchange))) {
    return withheld('unsafe_context');
  }
  const lastUnsafe = selected.findLastIndex(entry => !entry.required && pairContainsSensitiveText(entry.exchange));
  return { selected: selected.filter((entry, index) => entry.required || index > lastUnsafe) };
}


module.exports = (correction,count) => {
  const previous = ['Implement the service with PostgreSQL',correction,...Array(count).fill('Continue')]
    .map(user=>({user,assistant:'Acknowledged'}));
  const packet = selectExchanges(previous,previous[0]);
  return packet.state === 'withheld' || packet.selected.some(({exchange})=>exchange.user === correction);
};
