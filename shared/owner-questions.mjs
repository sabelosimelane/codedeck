/**
 * The questions of an adaptive run whose owner decisions are protected: what one declares, whether it may
 * be answered for the owner, and which declared question a request in a terminal is about. Pure.
 * A choice is technical because it was declared so with a basis that can be looked up; no wording makes
 * it so. Wording can only take that away: whatever asks for authority is the owner's.
 */
export const REQUEST_TARGET = 'request';
export const PROTECTED_KINDS = Object.freeze(['intake', 'behaviour', 'acceptance', 'permission', 'conflict', 'expansion']);
/** `service` is a question of the board's own program, about its limits: no member can declare one. */
const KINDS = [...PROTECTED_KINDS, 'technical', 'service'];
/** These add authority or scope, so agreeing with a suggestion is not enough. */
const NEEDS_WORDS = ['permission', 'expansion'];
export const ANSWER_ACTIONS = Object.freeze(['answer', 'accept_recommendation']);

/** An answer names a question as `<UUID>:<ID>` in at most 200 characters, so a longer ID could never be answered. */
export const QUESTION_ID = /^Q[1-9]\d{0,161}$/;

const LETTERS = 'abcdef';
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const said = most => value => typeof value === 'string' && value.trim() !== '' && value.length <= most && !value.includes('\0');
const positive = value => Number.isSafeInteger(value) && value > 0;
const criterion = value => typeof value === 'string' && /^[a-zA-Z0-9_.:#-]{1,256}$/.test(value);
const listOf = (rule, least, most) => value => Array.isArray(value) && value.length >= least && value.length <= most
  && value.every(rule) && new Set(value).size === value.length;
const repositoryPath = value => said(1000)(value) && !/[\\\x00-\x1f\x7f]/.test(value) && !value.startsWith('/')
  && value.split('/').every(part => part !== '' && part !== '.' && part !== '..');
const exactly = (value, names) => Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

function isBasis(value) {
  if (!plain(value)) return false;
  if (value.type === 'reversible') return exactly(value, ['type', 'undo']) && said(1000)(value.undo);
  return value.type === 'rule' && exactly(value, ['type', 'path', 'line', 'quote'])
    && repositoryPath(value.path) && positive(value.line) && said(1000)(value.quote);
}

export const isAffectedList = listOf(criterion, 1, 100);
const QUESTION = {
  generation: positive,
  kind: value => KINDS.includes(value),
  prompt: said(1000),
  recommendation: value => value === null || said(1000)(value),
  options: listOf(said(200), 0, LETTERS.length),
  targets: listOf(criterion, 1, 50),
  dependants: (value, { targets }) => listOf(criterion, 0, 50)(value) && !value.some(id => targets.includes(id)),
  evidence: listOf(said(300), 0, 10),
  basis: (value, { kind }) => (kind === 'technical' ? isBasis(value) : value === null),
};

// What is wrong is typed into a terminal, so a name someone else chose is repeated only when it is a plain word.
const nameOf = field => (/^\w{1,40}$/.test(field) ? field : '(unknown)');

/** The first field of a question that is wrong, or null. */
export function questionProblem(question) {
  if (!plain(question)) return 'question';
  for (const [field, valid] of Object.entries(QUESTION)) {
    if (!Object.hasOwn(question, field) || !valid(question[field], question)) return field;
  }
  const extra = Object.keys(question).find(field => !Object.hasOwn(QUESTION, field));
  return extra === undefined ? null : nameOf(extra);
}

export const isProtected = question => PROTECTED_KINDS.includes(question.kind);
/** Everything one decision is about: what it names and what follows from it. */
export const affectedIds = question => [...question.targets, ...question.dependants];

// The program of the members has the same words for its board. A test keeps the two the same.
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

/** Why a technical question cannot be settled without the owner, or null. */
export function technicalProblem(question) {
  const { kind, recommendation } = question;
  if (kind === 'service') return null;
  if (kind !== 'technical') return 'The question is one for the owner';
  if (recommendation === null) return 'The question has no recommendation';
  return mixesAuthority(question) ? 'The question also asks for authority' : null;
}

/** Whether the owner can take the recommendation as it stands. `isAnswer` says what can be typed on. */
export const isAcceptable = (question, isAnswer) =>
  question.recommendation !== null && !NEEDS_WORDS.includes(question.kind) && isAnswer(question.recommendation);

// How a request in a terminal names a declared question.
const ASKED = /^\s*(\d{1,3})[.)]\s*\[(Q[1-9]\d*)\]/gm;
// A terminal wraps and indents what it shows.
const packed = text => text.replace(/\s+/g, '');
const listed = ({ id, prompt, options, recommendation }, index) => packed(`${index + 1}. [${id}] ${prompt}`
  + options.map((option, at) => `${LETTERS[at]}) ${option}`).join('') + (recommendation === null ? '' : `Recommended: ${recommendation}`));
// Without a recommendation a terminal says so or leaves the line out. Neither says anything that could be accepted.
const withoutNone = text => text.replace(/Recommended:(?:none|\(none\)|Norecommendation\.?)?(?=\d{1,3}[.)]\[Q|$)/g, '');

/** Whether a terminal shows this question in exactly the words of this version, whatever else it asks. */
export function isShown(request, question) {
  // What is left of a cut request can look like a whole one.
  if (request === null || request.questions === null || request.truncated) return false;
  const words = withoutNone(packed(request.questions));
  return [...request.questions.matchAll(ASKED)].some(([, number, id]) => {
    if (id !== question.id) return false;
    const entry = withoutNone(listed(question, Number(number) - 1));
    const at = words.indexOf(entry);
    return at !== -1 && /^(?:$|\d{1,3}[.)]\[Q)/.test(words.slice(at + entry.length));
  });
}

/** What the program of the members advises for a blocked repair. A test keeps it the same as theirs. */
export const HOLD_ADVICE = 'Pick an option or explain what to change (your reply allows one more repair attempt).';
/** Whether a request is about this blocked repair and says nothing else. */
export function asksOnly({ questions, truncated }, { question, options }) {
  if (questions === null || truncated) return false;
  const words = packed(`${question}${options.map((option, at) => `${LETTERS[at]}) ${option}`).join('')}Recommended: ${HOLD_ADVICE}`);
  return packed(questions).replace(/^\d{1,3}[.)](?:\[Q[1-9]\d*\])?/, '') === words;
}

/**
 * Which declared questions a request in a terminal is about. Every word of it has to be declared: a
 * request that says anything else is refused as a whole, and no question is guessed for it.
 * @param {{ questions: string|null, truncated: boolean }} request
 * @param {object[]} open the open questions, each with its `id`
 * @returns {{ problem: string|null, automatic: boolean, questions: object[] }}
 */
export function bindRequest(request, open) {
  const refused = problem => ({ problem, automatic: false, questions: [] });
  if (request.questions === null) return refused('The request lists no question');
  if (request.truncated) return refused('The list of questions was cut');
  const ids = [...request.questions.matchAll(ASKED)].map(match => match[2]);
  if (ids.length === 0) return refused('The request names no declared question');
  if (new Set(ids).size !== ids.length) return refused('The request names one question twice');
  const questions = ids.map(id => open.find(question => question.id === id));
  if (questions.includes(undefined)) return refused('The request names a question that is not open');
  if (withoutNone(packed(request.questions)) !== withoutNone(questions.map(listed).join(''))) return refused('The request says something that was not declared');
  return { problem: null, automatic: questions.every(question => technicalProblem(question) === null), questions };
}

/** Field errors of the questions a step wrote into its run notes. `known` are the pinned criteria. */
export function declarationErrors(value, known) {
  if (!plain(value)) return [{ field: 'questions file', message: 'Expected an object' }];
  const errors = [];
  const check = (ok, field, message) => { if (!ok) errors.push({ field, message }); };
  for (const key of Object.keys(value)) check(['version', 'questions'].includes(key), nameOf(key), 'Unexpected field');
  check(value.version === 1, 'version', 'Expected 1');
  check(Array.isArray(value.questions) && value.questions.length <= 50, 'questions', 'Expected a list of up to 50');
  if (!Array.isArray(value.questions)) return errors;
  const ids = new Set();
  value.questions.forEach((entry, index) => {
    const at = `questions[${index}]`;
    if (!plain(entry)) return check(false, at, 'Expected an object');
    const { id, ...question } = entry;
    check(typeof id === 'string' && QUESTION_ID.test(id) && !ids.has(id), `${at}.id`, 'Expected an ID such as Q1 of up to 163 characters, used once');
    ids.add(id);
    check(question.kind !== 'service', `${at}.kind`, 'Expected technical or a kind of owner question');
    // The host counts the generations.
    check(!Object.hasOwn(question, 'generation'), `${at}.generation`, 'Unexpected field');
    const wrong = questionProblem({ ...question, generation: 1 });
    check(wrong === null, `${at}.${wrong}`, 'Missing, unexpected or invalid');
    if (wrong === null) {
      // The board has the same rule: before intake is settled there is nothing else to name.
      const named = name => known.includes(name) || (question.kind === 'intake' && name === REQUEST_TARGET);
      for (const field of ['targets', 'dependants']) check(question[field].every(named), `${at}.${field}`, 'Names no pinned obligation');
    }
  });
  return errors;
}
