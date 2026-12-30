/** The journal distinguishes owner decisions from the repair state machine and its counters. */
import { isDeepStrictEqual } from 'node:util';
import { demand } from '../guard.js';
import { DECISION_KINDS, checkedRecord, detailOf, protectedKind } from './recovery-records.js';
import { PATTERNS, readRows, update } from './rows.js';

export const OWNER_FLAGS = ['kind', 'targets', 'dependants', 'evidence', 'rulePath', 'ruleLine', 'ruleQuote', 'undo', 'revises'];
const PIN = 'owner_decisions_pin';
const OVER = 'question_piece';
const VERSION = 'owner-v1';
const fold = prompt => prompt.trim().replace(/\s+/g, ' ');
const sameIds = (left, right) => left.length === right.length && left.every(id => right.includes(id));
/** Whether an answer to one settles the other: the same effects, choices in the same order, advice and basis. */
const sameDecision = (left, right) => sameIds(left.dependants, right.dependants)
  && isDeepStrictEqual([left.options, left.recommendation, left.basis], [right.options, right.recommendation, right.basis]);
// The host has the same words. A test of the server keeps the two the same.
// <authority words>
const LOOK = 'read|open|view|inspect|look|download|access';
const RECORDS = '(?:data|files?|records?|documents?|information|details|ledgers?|accounts?|folders?|reports?|feeds?|messages?|emails?|contracts?|invoices?|spreadsheets?|sheets?)';
// What is kept on people or money: leave to look at it is asked with any modal.
const HELD = '(?:ledgers?|accounts?|mailbox|mailboxes|invoices?|contracts?|emails?|statements?)';
// What code calls private is no secret.
const IN_CODE = '(?:(?:method|function|field|member|class|helper|property|variable|constant|constructor|module|type|interface|scope|state|symbol|api|getter|setter)s?|properties|classes|or|and|by|to|in|on|for|if|when|again|instead|now)';
// A clause that asks leave has parts that vary by themselves: how it asks, the act, and what the act is done to.
const PEOPLE = '(?:i|we|you|they|someone|somebody|(?:the |an |any |another )?(?:agents?|members?|developers?|verifiers?|testers?|builders?|team))';
const LEAVE = `(?:(?:may|can|could|might|shall|should|would|will|must) ${PEOPLE}|(?:ok|okay|fine|safe|alright|all right|acceptable|free|happy) (?:for \\w+ )?(?:to|if ${PEOPLE})|mind (?:if ${PEOPLE}|me|us|my|our)|let (?:me|us)|(?:want|like|need|wish) (?:me|us) to)`;
const DESTROY = '(?:delet(?:e|ing)|eras(?:e|ing)|wip(?:e|ing)|purg(?:e|ing)|destroy(?:ing)?|shred(?:ding)?|expung(?:e|ing))';
const CLEAR = '(?:remov(?:e|ing)|drop(?:ping)?|clear(?:ing)?|clean(?:ing)?|empty(?:ing)?|discard(?:ing)?|trash(?:ing)?|prun(?:e|ing)|reset(?:ting)?|truncat(?:e|ing)|overwrit(?:e|ing)|throw away|get rid of)';
const DESTROYED = '(?:deleted|erased|wiped|purged|destroyed|shredded|expunged|removed|dropped|cleared|emptied|discarded|trashed|pruned|truncated|overwritten)';
// Passing something on. The act alone says little: who gets it and what it is decide.
const TO_PEOPLE = '(?:e ?mail|mail|disclose|hand (?:it |them )?(?:off|over)|give (?:it |them )?away)';
const PASS_ON = '(?:send|forward|share|post|upload|export|publish|transmit|transfer|deliver|pass (?:it |them )?(?:on|along|over))';
const TRANSFER = `(?:${TO_PEOPLE}|${PASS_ON})`;
const TRANSFERRED = '(?:e ?mailed|mailed|sent|forwarded|shared|posted|uploaded|exported|published|transmitted|transferred|disclosed|delivered|handed (?:off|over)|passed (?:on|along|over)|given away)';
// People and firms outside, as long as the words do not name a piece of code (`third party library`, `vendor prefix`).
const FIRM = '(?:(?:vendor|supplier|partner|contractor|subcontractor|freelancer|consultant|auditor|accountant|competitor|investor|journalist|reseller)s?|agenc(?:y|ies))';
const NO_CODE = '(?! (?:librar(?:y|ies)|packages?|modules?|code|plugins?|extensions?|sdks?|apis?|bundles?|prefix(?:es)?|director(?:y|ies)|folders?|dependenc(?:y|ies)|scripts?|types?|class(?:es)?|formats?|feeds?|components?|tools?|fields?|columns?|ids?|names?|parsers?|imports?|chunks?|styles?|hooks?|adapters?)\\b)';
const OUTSIDER = `(?:(?:(?:outside|external|third party) (?:\\w+ )?(?:${FIRM}|recipients?|compan(?:y|ies)|firms?|part(?:y|ies)|person|people|teams?|organi[sz]ations?)|third part(?:y|ies)|outsiders?|the (?:public|press)`
  + `|(?:people|person|someone|somebody|anyone|others) outside)\\b${NO_CODE})`;
const RECIPIENT = `(?:${OUTSIDER}|${FIRM}\\b${NO_CODE})`;
const ASKING = '(?:may|can|could|might|shall|should|would|will|must)';
// What is kept for people, and what a machine stores, which may be a choice about code.
const KEPT = '(?:archives?|backups?|snapshots?|databases?|records?|ledgers?|accounts?|mailbox|mailboxes|invoices?|contracts?|emails?|customers?)';
const STORED = '(?:data|files?|folders?|director(?:y|ies)|branch|branches|repositor(?:y|ies)|worktrees?|exports?|logs?|histor(?:y|ies)|uploads?|images?|messages?|documents?|reports?|tables?|copies|volumes?|buckets?)';
// To delete a piece of code is technical, as long as nothing else is deleted with it.
const OF_CODE = ' (?:(?:the|a|an|this|that|these|those|one|any|all|each|every|our|its|my|old|new|local|global|private|public|temporary|temp|dead|stale|unused|duplicated?|redundant|obsolete|extra|single|inner|outer|exported|internal|legacy|unneeded|unnecessary|spare|empty|helper|utility) ){0,4}'
  + '(?:(?:variable|constant|function|method|helper|parameter|argument|import|type|interface|comment|wrapper|loop|module|component|hook|selector|getter|setter|assertion|callback|listener)s?|class|classes|alias|aliases|property|properties)'
  + '(?= ?$| (?:in|from|for|to|because|if|when|since|after|before|once|instead|now|here|at|entirely|(?:and |or )?(?:use|keep|run|call|rename|inline|return)) )'
  + `(?!.* (?!file\\b)(?:${KEPT}|${STORED})\\b)`;
// The same for passing on: a part of the code or of a protocol, with nothing kept beside it. Any other object is the owner's.
const PART = '(?:(?:the|a|an|this|that|these|those|one|two|any|both|all|each|every|our|its|my|old|new|same|whole|full|raw|current|next|first|last|local|global|private|public|shared|single|inner|outer|internal|custom|default|parsed|encoded|lowercase|http|request|response|json|click|key|status|error|input|output|content|helper|utility) ){0,4}'
  + '(?:(?:variable|constant|function|method|helper|parameter|argument|type|interface|wrapper|loop|module|component|hook|selector|getter|setter|assertion|callback|listener|parser|header|event|signal|request|response|body|flag|option|field|schema|state|instance|promise|counter|count|newline|byte|heartbeat|chunk|(?:status|error|exit) code)s?|class|classes|bodies|alias|aliases|property|properties|query|queries|form(?= (?:with|as|via|using|through|by) ))';
const PASSED_IN_CODE = ` ${PART}(?: (?:and|or) ${PART})?`
  + '(?= ?$| (?:in|into|from|for|to|because|if|when|since|after|before|once|twice|instead|now|here|at|as|on|by|via|with|within|without|using|through|between|across|over|only|first|last|directly|entirely|again|together|every|not|or|(?:and )?(?:use|keep|run|call|rename|inline|return)) )'
  + `(?!.* (?:${KEPT}|spreadsheets?|sheets?)\\b)(?!.* (?:and|or|with|plus) (?:\\w+ ){0,4}?${STORED}\\b)`;
// A resource of the code (a fixture, a cache, a connection) says less by itself, so where it goes decides:
// it is technical only when the words name parts of the code as every end of the sharing, and nobody else after them.
// Two stores can be parts of the code, `the store` that gets something can be a shop.
// Such a clause is taken out before the rest is judged, so it can excuse nothing beside it.
const WHICH = '(?:(?:the|a|an|this|that|these|those|one|two|any|both|all|each|every|our|its|my|old|new|same|whole|single|common|several|other|different|local|global|test|unit|integration|mock|parsed|compiled|sqlite|database|db|http|query|module|build|in|memory|temporary|temp|connection) )';
const RESOURCE = `${WHICH}{0,4}(?:fixture|cache|connection|pool|socket|mock|stub|seed|buffer|queue|lock|timer|server|container|worker|thread|transaction|setup|runtime)s?`;
const INSIDE = `${WHICH}{0,3}(?:(?:suite|test|spec|store|caller|module|component|function|method|hook|helper|parser|worker|thread|request|route|handler|run|step|case|test file|transaction|iteration|instance)s?|classes|processes|queries)`;
const NOBODY_ELSE = `(?= ?$| (?:(?:and|or|but) )?(?:then |also )?(?:i|we|can|could|may|might|shall|should|would|will|use|keep|run|reset|clear|open|build|create|make|start|not|one|which|what|how|if|when|is|do|because|instead|once|again|now|before|after|while) )`
  + `(?!.* (?:${KEPT}|${FIRM}|${TRANSFER}|spreadsheets?|sheets?|users?|people|persons?|someone|somebody|teams?|staff|colleagues?|managers?|owners?|leads?|offices?|compan(?:y|ies)|outside|external|public)\\b)(?!.* (?:and|or|with|plus) (?:\\w+ ){0,4}?${STORED}\\b)`;
const SHARED_INSIDE = new RegExp(`\\b(?:share|send|forward|transfer|pass (?:it |them )?(?:on|along|over))(?: ${RESOURCE}(?: (?:and|or) ${RESOURCE})?(?: (?:between|across|among|within|in|over)| (?:with|by|to|for)(?! (?:\\w+ ){0,3}?stores?\\b)| or (?:build|create|make|open|start|use|keep|have) (?:\\w+ ){0,3}?per) ${INSIDE}(?: (?:and|or) ${INSIDE})*\\b`
  + `|(?<=\\b(?:(?:between|across|among) ${INSIDE}(?: \\w+){1,6}|${INSIDE} share)) ${RESOURCE}\\b)${NOBODY_ELSE}`, 'gi');
const LET_OUT = `(?:send|publish|upload|export)\\b(?!${PASSED_IN_CODE})`;
// `Do not delete` forbids it; `why not delete` asks for it.
const NOT_FORBIDDEN = '(?<!\\b(?:(?:do|does|must|should|will|to) not|don t|never) )';
// The same for `do not give it to a vendor`, up to the next clause: what follows a refusal can be asked.
const ACT = `(?:${TRANSFER}|give|provide|show|offer|hand|supply|release|sell)`;
const NOT_REFUSED = `(?<!\\b(?:(?:do|does|must|should|will|to) not|don t|never) ${ACT} (?:(?!(?:${ACT}|${ASKING}|and|or|but|then|please)\\b)\\w+ ){0,8})`;
const AUTHORITY = new RegExp([
  'permi(?:t|ts|tted|ssion|ssions)', 'grant(?:s|ed|ing)?', 'authori[sz]\\w*', 'authority', 'approv(?:e|es|ed|al|als|ing)', 'consent\\w*',
  '\\w*credentials?', '\\w*pass ?(?:words?|phrases?|codes?)', '\\w*secrets?', 'api ?keys?', '(?:access|auth|bearer|api|refresh|session|jwt|csrf|id) ?tokens?',
  '(?:private|ssh|secret|signing) ?keys?', 'privileges?', 'privileged', 'admins?', 'administrators?', 'sudo', 'super ?users?', 'root (?:access|user|rights?)',
  'restricted', 'access (?:to|for|rights?|level)', '\\w+ access', 'unlock\\w*', 'bypass\\w*', 'production', 'deploy\\w*', 'pay(?:ment|ments|ing)?', 'purchase\\w*',
  // Asking to be let at something, whatever it is called.
  `may (?!(?:not|need|be|have|also|only|still|then)\\b)(?:\\w+ ){1,5}(?:${LOOK}|${LET_OUT}|see|copy|share\\b(?!${PASSED_IN_CODE})|contact|connect|delete|remove|erase|overwrite|edit|modify|change|write)`,
  `(?:can|could|might) (?:i|we) (?:\\w+ )?(?:${LOOK}|${LET_OUT})`, '(?:am|is|are|be) (?:\\w+ )?allowed', 'allowed to', 'allow (?:me|us)',
  `(?:may|can|could|might|shall|should|would) (?:\\w+ ){1,6}(?:${LOOK}|send|publish|upload|export|see|copy|share) (?:\\w+ ){0,4}${HELD}`,
  // Leave to destroy or to hand out: any way of asking it with any such act.
  `${LEAVE} (?:\\w+ ){0,4}?${DESTROY}\\b(?!${OF_CODE})`, `${LEAVE} (?:\\w+ ){0,4}?${CLEAR} (?:\\w+ ){0,5}?(?:${KEPT}|${STORED})`,
  `${LEAVE} (?:\\w+ ){0,4}?(?:see|copy|share|contact|connect|edit|modify|change|write|move|send) (?:\\w+ ){0,5}?${KEPT}`,
  `(?:may|can|could|might|shall|should|would|will|must) (?:\\w+ ){0,8}?(?:${KEPT}|${STORED}) (?:\\w+ ){0,3}?be (?:\\w+ ){0,2}?${DESTROYED}`,
  // Leave to pass on what is kept, or anything that is not plainly code.
  `${NOT_FORBIDDEN}${TRANSFER} (?:\\w+ ){0,5}?(?:${KEPT}|spreadsheets?)`,
  `${LEAVE} (?:(?:also|just|then|now|please|\\w+ly) )*(?:${TO_PEOPLE}\\b(?!${OF_CODE})|${PASS_ON}\\b(?!${PASSED_IN_CODE}))`,
  `${NOT_FORBIDDEN}(?:${TRANSFER}|${TRANSFERRED}) (?:\\w+ ){0,12}?(?:to|with) (?:\\w+ )?(?:outside|external|third party) (?:service|site)s?`,
  // Someone outside who would get something, whatever the act is called.
  `${NOT_REFUSED}(?:(?:to|with) (?:\\w+ )?${OUTSIDER}|to (?:\\w+ )?${RECIPIENT})`,
  `(?:${ASKING}|${LEAVE}) (?:\\w+ ){0,14}?${OUTSIDER}`, `${RECIPIENT} (?:\\w+ ){0,2}?(?:get|receive|see|have|read|view|obtain|take|know|download)`,
  `${ASKING} (?:\\w+ ){0,8}?(?:${KEPT}|spreadsheets?) (?:\\w+ ){0,3}?be (?:\\w+ ){0,2}?${TRANSFERRED}`,
  // What is not everyone's to see.
  'confidential\\w*', 'proprietary', `private (?!${IN_CODE}\\b)\\w+`, `(?:(?<!case )sensitive|classified) ${RECORDS}`,
  `(?:personal|customer|patient|employee|payroll|partner)s? (?:\\w+ )?${RECORDS}`,
  `(?:payroll|salary|salaries|wages?) (?:\\w+ )?(?:${RECORDS}|figures?|lists?|amounts?|totals?)`,
].map(word => `\\b${word}\\b`).join('|'), 'i');
// The same without a word that asks for it, where the owner is asked or answers.
const DESTRUCTION = new RegExp([
  `${NOT_FORBIDDEN}(?:${DESTROY}|${CLEAR}) (?:\\w+ ){0,5}?${KEPT}`, `${NOT_FORBIDDEN}${DESTROY}\\b(?!${OF_CODE}) (?:\\w+ ){0,5}?${STORED}`,
  `${NOT_FORBIDDEN}${CLEAR} (?:\\w+ ){0,5}?(?:uploads|repositor(?:y|ies)|branches|volumes?|buckets?)`,
  `(?:deletion|erasure|removal|destruction|purge) (?:\\w+ ){0,4}?${KEPT}`,
  `${KEPT} (?:\\w+ ){0,3}?be (?:\\w+ ){0,2}?${DESTROYED}`,
].map(word => `\\b(?:${word})\\b`).join('|'), 'i');

// Who can see or use a thing may change without anything being passed on, so here the effect decides and no verb is looked for:
// a state that is public or visible to people, people who gain something, a role or a gate, and an act on a private container.
// A member of the code has a visibility of its own, which is a technical choice.
const MEMBER = '(?:(?:variable|constant|function|method|helper|parameter|argument|import|type|interface|module|component|hook|getter|setter|constructor|field|member|class|enum|symbol|api|callback|listener|parser|wrapper|option|flag|state|schema|signature)s?|classes|properties|property|aliases|alias)';
const NOT_HEAD = `(?! (?:${MEMBER}|(?:runtime|root|path|folder|name|file|config|structure|layout|pattern|layer|test|id|reference|version|script|key|asset|url|ip|header|suffix|prefix)s?|director(?:y|ies)|static|const|async|readonly|void)\\b)`;
const CONTAINER = `(?:repositor(?:y|ies)|repos?|projects?|workspaces?|codebase|source code|web ?sites?|dashboards?|organi[sz]ations?|buckets?)\\b${NOT_HEAD}`;
const PEOPLE_AT_LARGE = '(?:anyone|anybody|everyone|everybody|(?:other|outside|all|more|any|new) (?:people|users?|members)|people|visitors|guests?|strangers?|collaborators?|contributors?|maintainers?|colleagues?|teammates?|friends?|the (?:whole )?(?:world|internet|web|public|team|company))\\b'
  + `(?! (?:${MEMBER}|(?:worker|socket|server|count|number|list|map|table|array|name|id)s?|be (?:a|an))\\b)`;
const WIDE = `(?:public(?:ly \\w+)?|open sourced?|world readable|private (?:again|instead|now)|(?:visible|available|accessible|readable|viewable|editable|open|discoverable|searchable|shown) (?:to|for|by) ${PEOPLE_AT_LARGE})\\b`;
// Named just before the state, a member is what has it; said just before, a refusal forbids it.
const OF_MEMBER = `(?<!\\b${MEMBER} (?:(?!(?:the|a|an|our|its|my|this|that|i|we|you|make(?! (?:it|them)\\b)|docs?|documentation|pages?|links?|${STORED}|${CONTAINER})\\b)\\w+ ){0,8})`;
const REFUSED = '(?<!\\b(?:(?:do|does|must|should|will|to) not|don t|never) (?:\\w+ )?(?:(?!(?:and|or|but|then|please|make|change|set|let|allow|turn|switch|may|can|could|might|shall|should|would|will|must)\\b)\\w+ ){0,4})';
// What is done to a private container without changing who has it. Any other act on one is the owner's.
const WITHIN = '(?:use|run|keep|build|test|name|rename|call|mock|stub|inject|scan|search|lint|format|check|compile|index|import|parse|load|query|cache|structure|organi[sz]e|split|leave|start|set|clone|instantiate|extend|wrap|refactor|walk|detect|resolve|find|install|pass|return)';
const ACCOUNT = '(?:log ?in|sign ?in|sign on|authentication|paywall|firewall)\\b(?! (?:form|page|button|screen|view|route|handler|test|flow|error|message|request|response|step)s?\\b)';
const AUDIENCE = new RegExp([
  `${OF_MEMBER}${REFUSED}(?<!\\b(?:a|an|the|one|from|not|non|this|that|any|some|which|what) )${WIDE}${NOT_HEAD}(?! (?:the |a |an |our )?${MEMBER}\\b)(?! (?:or|and) (?:private|internal|protected) ${MEMBER}\\b)`,
  `${REFUSED}(?:allow|let|enable|permit|invite|add|give) (?:\\w+ ){0,2}?${PEOPLE_AT_LARGE}`, `${ASKING} (?:the |our )?${PEOPLE_AT_LARGE}`, `${PEOPLE_AT_LARGE} (?:can|could|may|might|to|gets?)`,
  '(?:edit|editing|write|writing|read|reading|view|viewing|owner|full|commit|push|merge) (?:rights?|permissions?|roles?)',
  `${LEAVE} (?:\\w+ ){0,6}?(?:collaborators?|maintainers?|contributors?|co owners?)\\b${NOT_HEAD}`, `${LEAVE} (?!${WITHIN}\\b)(?:\\w+ ){1,5}?audience\\b${NOT_HEAD}(?! claim)`,
  // Someone named may gain it too: as a role, or as leave to do what a part of the code would not be given.
  '(?:as|(?:make|making) (?!(?:the|a|an|it|this|that) )\\w+) (?:a |an |the )?(?:owner|reviewer|member|editor|viewer|approver|moderator)\\b', 'who (?:can|could|may|might|gets?|is able) (?!call|import|extend|use)',
  `${REFUSED}(?:let|allow|enable|permit) (?!(?:us|me|it|them)\\b|${INSIDE}\\b|${RESOURCE}\\b|(?:the |a |an )?(?:${MEMBER}|agent|client|browser|editor|build|compiler|linter|process|program|shell|loop|user)\\b)(?:\\w+ ){1,3}?(?:see|view|edit|read|push|comment|join|open|change|download|clone|merge)`,
  `${ASKING} (?:\\w+ ){2,10}?(?:to|with) ${PEOPLE_AT_LARGE}`,
  `${CONTAINER} (?:visibility|audience)`, `(?:visibility|audience) of (?:\\w+ ){0,2}?${CONTAINER}`,
  `without (?:\\w+ ){0,2}?(?:logging in|signing in|passwords?|${ACCOUNT})`, `${LEAVE} (?!${WITHIN}\\b)(?:\\w+ ){1,4}?${ACCOUNT}`,
  `${REFUSED}(?:to|on|onto|over) the (?:public )?(?:internet|web|(?:office |whole )?network)\\b(?! (?:worker|socket|server|view|page|layer|module|client)s?\\b)`,
  `${LEAVE} (?:(?:also|just|then|now|please|\\w+ly) )*(?!${WITHIN}\\b)\\w+ (?:(?:up|out|off|over|in) )?(?:(?:the|a|an|our|my|this|that|whole|entire|old|new) ){0,3}${CONTAINER}`,
  `(?:add|invite|assign) (?!(?:\\w+s|a|an|the|one|this|it) )\\w+ to (?:(?:the|our|my|this|that) )?${CONTAINER}`,
].map(word => `\\b(?:${word})`).join('|'), 'i');

// Joined words are read apart (`API_KEY`, `apiKey`, `DBPassword`) and as they stand (`SuDo`): each reading can only find more.
const apart = text => text.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
const spaced = text => text.replace(/[^\p{L}\p{N}]+/gu, ' ');
function finds(pattern, text) {
  const plainText = text.normalize('NFKC').replace(/\s/g, ' ');
  const readings = [plainText.replace(/[\p{Cc}\p{Cf}]/gu, ''), plainText.replace(/[\p{Cc}\p{Cf}]/gu, ' ')];
  return readings.some(one => [spaced(one), spaced(apart(one))].some(words => pattern.test(words.replace(SHARED_INSIDE, 'then'))));
}
/** Whether a question declared as technical asks for authority too, in any text the owner or the rule is read from. */
export function mixesAuthority({ kind, prompt, recommendation, options, evidence, basis }) {
  if (kind !== 'technical') return false;
  const reasons = basis.type === 'reversible' ? basis.undo : basis.quote;
  const asked = [prompt, recommendation ?? '', ...options];
  const all = [...asked, ...evidence, reasons];
  // `Make it public` says what is meant only after the question it belongs to.
  if (finds(AUDIENCE, prompt) || all.slice(1).some(text => finds(AUDIENCE, `${prompt} ${text}`))) return true;
  return all.some(text => finds(AUTHORITY, text)) || asked.some(text => finds(DESTRUCTION, text));
}
// </authority words>

const conflict = reason => ({ state: 'conflict', reason });
const applied = { state: 'applied', reason: null };
const replayed = { state: 'replayed', reason: null };

export function ownerQuestions({ db, currentLink, event, addQuestion, openQuestions, obligationIds, buildersOf, post, time }) {
  const rows = (runId, kind) => readRows(db, 'events', { run_id: runId, kind }).sort((a, b) => a.id - b.id);
  const records = (runId, kind) => rows(runId, kind).map(row => ({ id: row.subject, seq: row.id, body: checkedRecord(row) }));
  const latest = run => new Map(records(run.id, 'owner_question').filter(one => one.body.round === run.round)
    .map(({ id, seq, body }) => [id, { ...body, seq }]));
  const pinsOf = run => rows(run.id, PIN).filter(one => one.subject === String(run.round)).map(({ id, detail, actor }) => {
    demand(detail === VERSION && actor === 'service', `events row ${id}: owner decision pin is invalid`);
    return id;
  });
  const pinned = run => pinsOf(run).length > 0;
  /** Decisions are pinned for a round, and again when it goes on with another request: `decided` starts anew there. */
  const pin = (run, decisions, sameRequest = true) => {
    const enabled = pinned(run);
    demand(decisions === VERSION || (decisions === undefined && !enabled), 'owner decisions must stay pinned for this round');
    if (decisions === VERSION && !(enabled && sameRequest)) event(run.id, 'service', PIN, String(run.round), VERSION);
  };

  const write = (run, actor, kind, id, body, link = currentLink()) => {
    event(run.id, actor, kind, id, detailOf(kind, { link, round: run.round, ...body }));
  };
  const add = (run, actor, body) => {
    const id = addQuestion(run, actor, { question: body.prompt, recommended: body.recommendation, options: body.options });
    write(run, actor, 'owner_question', id, body);
    return id;
  };

  /** `over` is the piece the asker was working on, or null. */
  function ask(run, member, given, over) {
    const { question, recommended, options = [], kind, targets, dependants = [], evidence = [], rulePath, ruleLine, ruleQuote, undo, revises } = given;
    if (!pinned(run)) {
      demand(!OWNER_FLAGS.some(name => given[name] !== undefined), 'typed owner question flags require pinned owner decisions');
      demand(typeof recommended === 'string' && recommended.trim() !== '' && recommended.length <= 1000, 'ask-owner: recommended is required');
      return addQuestion(run, member.id, { question, recommended, options });
    }
    demand(DECISION_KINDS.includes(kind), 'ask-owner: kind must name a supported decision');
    const hasRule = [rulePath, ruleLine, ruleQuote].some(value => value !== undefined);
    demand(kind === 'technical' ? hasRule !== (undo !== undefined) : !hasRule && undo === undefined,
      'ask-owner: technical questions require one basis (rule or undo), and protected questions have no basis');
    const basis = hasRule ? { type: 'rule', path: rulePath, line: ruleLine, quote: ruleQuote }
      : undo === undefined ? null : { type: 'reversible', undo };
    const body = {
      generation: 1, kind, prompt: question, recommendation: recommended === undefined ? null : recommended,
      options, targets, dependants, evidence, basis,
    };
    detailOf('owner_question', { link: currentLink(), round: run.round, ...body });
    const valid = new Set(obligationIds(run));
    if (kind === 'intake') valid.add('request');
    for (const field of ['targets', 'dependants']) {
      demand(body[field].every(id => valid.has(id)), `ask-owner: ${field} must name pinned obligations or units`);
    }
    const known = latest(run);
    const open = openQuestions(run);
    const duplicate = open.find(row => {
      const current = known.get(row.id);
      return current?.kind === kind && fold(current.prompt) === fold(question) && sameIds(current.targets, targets);
    });
    if (revises === undefined) {
      if (!duplicate) {
        const id = add(run, member.id, body);
        event(run.id, member.id, OVER, id, over ?? '');
        return id;
      }
      const revisable = protectedKind(kind) && duplicate.asked_by === member.id;
      demand(sameDecision(known.get(duplicate.id), body), `ask-owner: ${duplicate.id} already asks this with other effects or choices. ${
        revisable ? `Change it with --revises ${duplicate.id}` : 'Wait for its answer, or ask what differs in words of its own'}`);
      return duplicate.id;
    }

    const prior = known.get(revises);
    const row = open.find(one => one.id === revises);
    demand(row && row.asked_by === member.id && protectedKind(prior?.kind), 'ask-owner: revises must name your open protected question');
    demand(prior.kind === kind && sameIds(prior.targets, targets), 'ask-owner: revision must keep its kind and targets');
    demand(!duplicate || duplicate.id === revises, 'ask-owner: revision would duplicate another open question');
    body.generation = prior.generation + Number(fold(prior.prompt) !== fold(question));
    write(run, member.id, 'owner_question', revises, body);
    update(db, 'questions', { run_id: run.id, id: revises }, { question, recommended: body.recommendation, options });
    return revises;
  }

  /** What its asker was working on when a question was first put, or null when that is not known. */
  const askedOver = (run, id) => readRows(db, 'events', { run_id: run.id, kind: OVER, subject: id })[0]?.detail || null;

  function service(run, { question, recommended, options }) {
    if (!pinned(run)) return addQuestion(run, 'service', { question, recommended, options });
    return add(run, 'service', {
      generation: 1, kind: 'service', prompt: question, recommendation: recommended, options,
      targets: ['request'], dependants: [], evidence: [], basis: null,
    });
  }

  function supersede(run, row, reason, current) {
    if (current) write(run, 'service', 'owner_superseded', row.id, { generation: current.generation, reason }, current.link);
  }

  function settle(run, row, current, { operationId, action, answer, via }) {
    const told = new Set([row.asked_by, ...buildersOf(run, row.id)].filter(id => id !== 'service'));
    write(run, 'owner', 'owner_answer', row.id, { generation: current.generation, operationId, action, answer, via }, current.link);
    update(db, 'questions', { run_id: run.id, id: row.id }, { answer, answered_at: time() });
    // What it releases is work to give a turn for. Where another question still holds that, no turn is due.
    for (const memberId of told) {
      post(run.id, 'owner', memberId,
        `The owner answered [${row.id}]. This answers only that question and grants no access: ${answer}`);
    }
  }

  function host(run, given, repairAnswer) {
    const { questionId, generation, operationId, action = 'answer', answer, via, workflowRunId, questionSeq } = given;
    const earlier = operationId === null ? undefined : records(run.id, 'owner_answer').find(one => one.body.operationId === operationId);
    if (earlier) {
      const same = earlier.id === questionId && earlier.body.generation === generation && earlier.body.action === action
        && earlier.body.answer === answer && earlier.body.via === via
        && (workflowRunId === undefined || earlier.body.link?.workflowRunId === workflowRunId);
      const revision = questionSeq !== undefined && records(run.id, 'owner_question')
        .findLast(one => one.id === earlier.id && one.seq < earlier.seq)?.seq === questionSeq;
      return same && revision ? replayed : conflict('this operation already gave another answer');
    }
    const current = latest(run).get(questionId);
    // Only a blocked repair is answered without a revision.
    if (!current && action === 'answer' && questionSeq === undefined) return repairAnswer(run.id, given);
    if (!current) return conflict('no typed owner question uses this ID');
    if (current.kind === 'service') return conflict('service questions are answered in the terminal');
    if (generation !== current.generation || (workflowRunId !== undefined && workflowRunId !== current.link?.workflowRunId)) {
      return conflict('the answer names another generation or workflow');
    }
    if (questionSeq === undefined) return conflict('the answer does not name the question revision it saw');
    if (questionSeq !== current.seq) return conflict('the question revision changed');
    if (via !== 'host' || typeof operationId !== 'string' || !PATTERNS.uuid.test(operationId)) {
      return conflict('a typed owner answer requires a host operation');
    }
    if (records(run.id, 'repair_answer').some(one => one.body.operationId === operationId)) {
      return conflict('this operation already gave another answer');
    }
    const row = openQuestions(run).find(one => one.id === questionId);
    if (!row) return conflict('the question is already answered or closed');
    if (action === 'accept_recommendation'
      && (['permission', 'expansion'].includes(current.kind) || current.recommendation === null || answer !== current.recommendation)) {
      return conflict('this recommendation is missing, stale or unavailable for acceptance');
    }
    settle(run, row, current, { operationId, action, answer, via });
    return applied;
  }

  /** The decisions about the request this round is on, by question. A question that was replaced has none. */
  const decided = run => {
    const since = pinsOf(run).at(-1) ?? 0;
    return new Map(records(run.id, 'owner_answer').filter(one => one.body.round === run.round && one.seq > since).map(({ id, body }) => [id, body.answer]));
  };

  return { ask, askedOver, decided, host, latest, pin, pinned, service, settle, supersede };
}
