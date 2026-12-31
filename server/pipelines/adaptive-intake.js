import { createHash } from 'node:crypto';
import { isAdaptiveDigest, isAdaptiveProgressPath } from '../../shared/adaptive-workflow.mjs';
import { isSafeAttachmentName } from '../../shared/workflow-attachments.mjs';
import { redactReviewText } from '../cli-naming-client.js';
import { CHECK_ID } from './repair-accountability.js';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const secrets = /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._~+/-]{16,}=*)\b/g;
/** A private key spans lines and blank lines, so it goes before the text is read by line. The line count stays. */
const withoutKeys = (text) => text.replace(/-----BEGIN [^-]+PRIVATE KEY-----[\s\S]*?-----END [^-]+PRIVATE KEY-----/g,
  key => '[redacted key]' + '\n'.repeat(key.split('\n').length - 1));
const redacted = (text) => redactReviewText(withoutKeys(text)).replace(secrets, '[redacted]');
const safeText = (text) => redacted(text).replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
const OBLIGATION_MAX = 1000;
const markdownNames = /[^\s`'"()<>[\]{},;:*]+\.md\b/gi;
const solePath = /^(?:`([^`]+\.md)`|([^\s`]+\.md))$/i;
const internalPlan = /(?:^|[\\/])\.codedeck[\\/]runs[\\/][^\\/]+[\\/]plan\.md$/i;

function demand(valid, field, message) {
  if (!valid) throw Object.assign(new Error(`${field}: ${message}`), { status: 400, errors: [{ field, message }] });
}

function checkInput(input) {
  demand(typeof input === 'string' && input.trim() !== '', 'input', 'Enter a request');
}

// The request is read clause by clause. What each clause does: asks for a change, asks for a cause or
// an explanation, or withholds changes, in general or for one part of the product only.
const change = '(?:fix|repair|correct|resolve|patch|implement|build|create|make|write|add|insert|put|set|move|remove|delete|drop|replace|rename|swap|change|edit|modify|update|upgrade|refactor|rewrite|convert|migrate|restore|revert|improve|simplify|extend|enable|disable|hide|ship|deliver|clean up|use (?=.* instead\\b))';
const causeRequest = '(?:find|check|see|show (?:me|us)|report) (?:(?:the )?(?:root )?(?:cause|reason)|why|what|where|how|whether|if|on|back)';
const inquiry = '(?:investigate|diagnose|understand|research|troubleshoot|debug|explain|describe|analy[sz]e|assess|review|audit|trace|determine|identify|(?:work|figure|find) out|look into|tell (?:me|us)|' + causeRequest + ')';
const inquiryOnly = new RegExp('^' + inquiry + ' only\\b| only(?: please)?$', 'i');
const question = '(?:why|how(?! about)|what(?! (?:if|about|i|we)\\b))';
const ban = '(?:do not|don\'t|never)';
const filler = '(?:please|kindly|also|then|now|next|finally|first|afterwards|after that|instead|and|but|so|go ahead and|(?:can|could|would|will) you|(?:i want|i need|i\'d like|i would like) (?:you )?to|(?:we|you) (?:need to|should|have to)|let\'s|try to)';
const starts = words => new RegExp(`^${words}\\b`, 'i');
// "Build fails" and "Debug panel is blank" name a thing; "Fix what is broken" does not.
const named = new RegExp(`^(?:${change}|${inquiry})(?: (?!what|which|who|the|an?|all|any|it|this|that|these|those|why|how)[\\w-]+)? (?:for|of|is|are|was|were|does|did|has|fails?|failed|failing|breaks|broke|broken|hangs|crashes|stays|shows|takes|never|cannot|can't|doesn't|missing)\\b`, 'i');
const reporting = /^(?:write|create|make|add|put|build|deliver) (?:[\w-]+ ){0,3}(?:report|summary|findings|diagnosis|analysis|note)(?= (?:of|on|about|with|for|in|to)\b|$)/i;
const onlyWord = '(?:only|just)';
const reportNoun = '(?:diagnosis|report|summary|analysis|explanation)';
const reportRequest = '(?:(?:provide|give|send|share|prepare|write)(?: (?:me|us)(?: with)?)?|(?:i |we )?(?:' + onlyWord + ' )?(?:want|need)|(?:i|we) would like|(?:i|we)\'d like)';
const reportLead = new RegExp('^' + reportRequest + ' ', 'i');
const reportHead = new RegExp('^' + reportNoun + '$', 'i');
const reportOnlyCompound = new RegExp('\\b(' + reportNoun + ')-only\\b|\\bonly-(' + reportNoun + ')\\b', 'gi');
const reportArticle = /^(?:an?|the|your) /i;
const reportTopic = / (?:of|on|about|with|for|in|to|without) /i;
// A report can qualify an actual product request ("report export button"). Unknown
// detail after a request for a diagnosis cannot by itself authorise a product edit.
const reportFeature = /^(?:api|endpoint|route|panel|page|screen|dialog|view|form|field|widget|button|menu|tab|mode|feature|builder|generator|tool|service|component|module|dashboard|template|export|import|filter|column|option|link|command|handler|plugin)$/i;
const onlyIn = new RegExp('(?:^| )' + onlyWord + '(?= |$)', 'gi');
const reportOnlyDetail = new RegExp(' ' + onlyWord + '(?: please)?$', 'i');
const code = '(?:any |the |product |source )*(?:code|product|repository|repo|codebase)|(?:any |the |product |source )*files|any (?:product |source )?file';
const tail = `(?: (?:in|to) (?:${code}|anything))?(?: (?:yet|for now|now|please|here|at all))*$`;
const unlimited = `(?: (?:anything|it|this|them|${code}|(?:any )?(?:product |code |file )*(?:changes|edits)))?${tail}`;
const generalBans = [
  /^(?:this is )?(?:an? )?(?:report|diagnosis|investigation|analysis)[ -]only(?: please)?$/i,
  new RegExp(`^(?:make |with )?no (?:product |code |file )*(?:changes|edits|fixes|modifications)${tail}`, 'i'),
  new RegExp(`^${ban} (?:edit|fix|implement|change|modify|touch|make|write)${unlimited}`, 'i'),
];
const withoutChanges = new RegExp(` without (?:(?:any |product |code |file )*(?:changes|edits|fixes|modifications)${tail}|(?:editing|fixing|changing|modifying|touching|making)${unlimited})`, 'i');

/** Remove paired emphasis from the text used for authority. Keep unmatched markers, globs and identifiers. */
function withoutEmphasis(text) {
  const parts = [];
  const open = [];
  let cursor = 0;
  for (const match of text.matchAll(/\\[*_~]|\*+|_+|~{2,}/g)) {
    const [run] = match;
    const start = match.index;
    const end = start + run.length;
    parts.push(text.slice(cursor, start), run);
    cursor = end;
    const marker = run[0];
    if (marker === '\\' || (marker === '~' && run.length !== 2)) continue;

    const before = text[start - 1] ?? ' ';
    const after = text[end] ?? ' ';
    const nestedInStrong = marker === '*' && run.length === 1 &&
      open.at(-1)?.marker === '*' && parts[open.at(-1).part].length > 1;
    const inPath = /[/\\]/.test(before) || /[/\\]/.test(after) || (before === '.' && nestedInStrong) ||
      (after === '.' && /[\p{L}\p{N}]/u.test(text[end + 1] ?? ''));
    if (inPath) continue;
    const nested = open.at(-1)?.end === start;
    const opens = (nested || /[\s([{"':;=,–—-]/.test(before)) && !/\s/.test(after);
    const closes = !/\s/.test(before) && !/[\p{L}\p{N}]/u.test(after);
    const part = parts.length - 1;
    let remaining = run.length;
    while (closes && remaining && open.at(-1)?.marker === marker) {
      const opener = open.at(-1);
      const paired = Math.min(remaining, parts[opener.part].length);
      parts[opener.part] = parts[opener.part].slice(paired);
      remaining -= paired;
      if (!parts[opener.part]) open.pop();
    }
    parts[part] = run.slice(0, remaining);
    if (opens && remaining) open.push({ marker, part, end });
  }
  return parts.join('') + text.slice(cursor);
}

/** Ignore quoted instructions and render emphasis before reading sentence and clause boundaries. */
function intentLines(input) {
  const quoted = /(?<!\x60)(\x60+)(?!\x60)[\s\S]*?(?<!\x60)\1(?!\x60)|"[^"]*"|\u201c[^\u201d]*\u201d|\u2018[^\u2019]*\u2019|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu;
  const prose = markdownLines(input).map(({ raw }) => /^\s*>/.test(raw) ? '' : raw).join('\n');
  return prose.split(/(\n[ \t]*\n)/).map(block => withoutEmphasis(block.replace(quoted, 'quoted')))
    .join('').split('\n');
}

/** The sentences that carry the request's own authority. */
function sentencesOf(input) {
  const paragraphs = [];
  let open = false;
  for (const raw of intentLines(input)) {
    const line = raw.replace(/^\s*#{1,6}\s+/, '').trim();
    const item = /^(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/.exec(line);
    const own = item !== null || /^\s*#/.test(raw) || /^[A-Z]/.test(line);
    const value = item ? line.slice(item[0].length) : line;
    // A line that goes on in lower case continues the sentence above it.
    if (value && open && !own) paragraphs[paragraphs.length - 1] += ` ${value}`;
    else if (value) paragraphs.push(value);
    open = value !== '';
  }
  return paragraphs.flatMap(text => text.replace(/[\u2018\u2019]/g, "'")
    .replace(/\b(?:e\.g|i\.e)\.\s*/gi, '').replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/));
}

const joined = new RegExp('\\s*[,;:()\\u2013\\u2014]\\s*|\\s+-\\s+|\\s+(?=(?:and|then|but)\\s+(?:(?:' + filler + '|' + onlyWord + ')\\s+)*(?:' + change + '|' + inquiry + '|' + question + '|' + ban + '|' + reportRequest + '|no)\\b)', 'i');

const paired = new RegExp(`\\b(to \\w+|(?:the|an?) ${change}) and (?!\\w+ (?:it|this|that|them|the)\\b)(?=\\w)`, 'gi');
const instruction = starts(`(?:${change}|${inquiry}|${ban}|${question}|${reportRequest}|no)`);

/** Read the head of the requested phrase before its topic. Scope words are separate from the head. */
function readReport(text, only) {
  const lead = reportLead.exec(text)?.[0] ?? '';
  if (!lead && starts(change).test(text)) return null;
  const object = text.slice(lead.length);
  const topicAt = object.search(reportTopic);
  const phrase = (topicAt === -1 ? object : object.slice(0, topicAt))
    .replace(/ please$/i, '').replace(reportOnlyCompound, '$1$2 only');
  const exclusive = only || lead.search(onlyIn) !== -1 ||
    phrase.search(onlyIn) !== -1 || reportOnlyDetail.test(object) || withoutChanges.test(text);
  const nounPhrase = phrase.replace(onlyIn, '').trim();
  const words = nounPhrase.replace(reportArticle, '').split(' ');
  const head = words.findIndex(word => reportHead.test(word));
  if (head < 0 || reportFeature.test(words[head + 1])) return null;
  // Even a fragment such as "Diagnosis regarding Save" is read-only unless
  // the owner has actually named a deliverable or requested a separate change.
  if (!lead && !reportArticle.test(nounPhrase) && words.length > 1 && !exclusive &&
    words[head].toLowerCase() !== 'diagnosis') return null;
  return exclusive ? 'ban' : 'inquiry';
}

function clauseParts(clause) {
  let text = clause;
  let only = false;
  for (let match; (match = new RegExp(`^(?:${filler}|(only|just))\\s+`, 'i').exec(text));) {
    only ||= match[1] !== undefined;
    text = text.slice(match[0].length);
  }
  return { text, only };
}

function readClause({ text, only }, asked) {
  if (generalBans.some(rule => rule.test(text))) return 'ban';
  if (starts(ban).test(text)) return new RegExp(`^${ban} (?:fix|implement)\\b`, 'i').test(text) ? 'withheld' : 'limit';
  const report = readReport(text, only);
  if (report) return report;
  // "of" in "report the cause of" introduces a topic, not a product name.
  if ((named.test(text) && !starts(causeRequest).test(text)) || reporting.test(text)) return 'statement';
  if (starts(change).test(text)) return 'change';
  if (starts(inquiry).test(text)) return only || inquiryOnly.test(text) || withoutChanges.test(text) ? 'ban' : 'inquiry';
  if (starts(question).test(text) || (asked && starts('(?:is|are|was|were|does|do|did|has|have|when|where|which|who)').test(text))) return 'inquiry';
  return 'statement';
}

export function requestIntent(input) {
  checkInput(input);
  const found = new Set(sentencesOf(input).flatMap(sentence => {
    // In "how to add and remove rows" and "the build and update process" the second verb belongs to the first.
    const parts = sentence.replace(/[.!?]+$/, '').replace(paired, '$1 & ').split(joined).filter(Boolean);
    // A requested noun can follow several punctuated modifiers. Join only its
    // descriptive fragments. A fresh directive always has its own authority.
    const clauses = [];
    let request = null;
    for (const part of parts.map(clauseParts)) {
      if (request && !instruction.test(part.text) && !generalBans.some(rule => rule.test(part.text))) {
        request.text += ' ' + part.text;
        request.only ||= part.only;
      } else {
        clauses.push(part);
        request = reportLead.test(part.text) || reportArticle.test(part.text) ? part : null;
      }
    }
    return clauses.map(clause => readClause(clause, sentence.endsWith('?')));
  }));
  demand(!(found.has('ban') && found.has('change')), 'input', 'Clarify whether you want diagnosis only or a product change');
  if (!found.has('change') && ['ban', 'withheld', 'inquiry'].some(kind => found.has(kind))) {
    return { intent: 'diagnose', reason: 'The request asks for investigation or a report without a product change' };
  }
  return { intent: 'deliver', reason: 'The request asks for an outcome to deliver' };
}

export function progressFileOf(input) {
  checkInput(input);
  const paths = [...input.matchAll(markdownNames)].map(([value]) => value);
  const sole = solePath.exec(input.trim());
  const explicit = sole?.[1] ?? sole?.[2];
  demand(![...paths, explicit].some(value => value && internalPlan.test(value)), 'input', 'An internal plan is valid only for its own run');
  const todos = [...new Set(paths.filter(value => /(?:^|\/)docs\/todos\//i.test(value)))];
  demand(todos.length <= 1, 'input', 'Specify one repository-relative todo');
  const file = explicit ?? todos[0] ?? null;
  demand(file === null || isAdaptiveProgressPath(file), 'input', 'Expected a repository-relative Markdown path without traversal');
  return file;
}

function markdownLines(text) {
  const lines = [];
  let fence = null;
  for (const [index, raw] of withoutKeys(text).split(/\r?\n/).entries()) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(raw);
    if (marker) {
      if (fence === null) fence = marker[1];
      else if (marker[1].startsWith(fence) && marker[2].trim() === '') fence = null;
    }
    if (fence !== null || marker) lines.push({ raw: '', line: index + 1 });
    else lines.push({ raw, line: index + 1 });
  }
  return lines;
}

function allTasks(text) {
  let phase = null;
  let task = null;
  const tasks = [];
  for (const { raw, line } of markdownLines(text)) {
    if (/^#{1,2} /.test(raw)) {
      const heading = /^## (Phase (\d+)\b.*?)\s*$/.exec(raw);
      phase = heading ? { number: Number(heading[2]), heading: heading[1] } : null;
      if (phase) demand(Number.isSafeInteger(phase.number) && phase.number >= 0, 'progressText', `Expected nonnegative phase number at line ${line}`);
    }
    const match = phase && /^\s*[-*] \[([ xX])\] (.*)$/.exec(raw);
    if (match) {
      task = { line, text: match[2].trim(), phase, open: match[1] === ' ' };
      tasks.push(task);
    } else if (task && /^\s+\S/.test(raw) && !/^\s*([-*+]|\d+\.) /.test(raw)) {
      task.text += `\n${raw.trim()}`;
    } else task = null;
  }
  return tasks;
}

/** The open tasks of the phases a request named, or of all of them (`phases` null). */
const todoTasks = (text, phases) => allTasks(text).filter(task => task.open && (phases === null || phases.includes(task.phase.number)));

export function openPhase(progressText, phases = null) {
  demand(typeof progressText === 'string', 'progressText', 'Expected Markdown text');
  return todoTasks(progressText, phases)[0]?.phase ?? null;
}

const phaseSpan = '\\d{1,4}(?:\\s*(?:-|–|to|through)\\s*\\d{1,4})?';
const phaseList = `phases?\\s+(${phaseSpan}(?:\\s*(?:,\\s*(?:and\\s+)?|and\\s+|&\\s*)(?:phases?\\s+)?${phaseSpan})*)(?![\\w-])`;
const politely = "(?:ok(?:ay)?|right|great|hi|hey|please|pls|kindly|now|and|but|so|go ahead and|(?:can|could|would|will) you|(?:i want|i need|i'd like|i would like) (?:you )?to|(?:we|you) (?:need to|should|have to)|let'?s|try to),?";
const builds = '(?:build|complete|implement|finish|work (?:through|on)|do|deliver|develop|fix|repair|continue)';
const theTodo = '(?:(?:(?:the|this|our|my) )?(?:(?:todo|file|plan|list) )?TODOFILE|(?:the|this|our|my) (?:todo|plan))\\b';
const namesTodo = new RegExp(theTodo, 'i');
// "phase 2 only with two agents" limits the agents, not the phases.
const onlyHow = ` (?:with|after|when|if|once|where|while|until|unless|for(?! now)|on|by|as|because|at|to|via|using|in(?! ${theTodo}))\\b`;
const phaseSuffix = `((?: ?[,:–—-]?(?: (?:of|in|from))? ?${theTodo}| quoted| (?:tasks?|items?|work)\\b|,? (?:only|alone)\\b(?!${onlyHow}))*)`;
const phaseRequests = [
  // "Build phase 2 of <todo>": the phases are what is asked for, so nothing after them makes it a remark.
  { asks: true, pattern: new RegExp(`^((?:${politely} |${onlyWord} )*(?:${builds}|(?:continue|go on|go ahead|proceed|carry on) with)(?: the)?(?: ${onlyWord})?(?: (?:(?:all|every|each|the)(?: of)?(?: the)?(?: open| remaining)? )?tasks? (?:of|in|from)(?: ${onlyWord})?)?) ${phaseList}${phaseSuffix}`, 'i') },
  // "Phase 2 of <todo>", "Only phase 2"
  { pattern: new RegExp(`^((?:${politely} )*(?:${onlyWord})?) ?${phaseList}${phaseSuffix}`, 'i') },
  // "<todo>: phase 2 only"
  { todoFirst: true, pattern: new RegExp(`^(?:(?:${politely}|${onlyWord}|${builds}) )*${theTodo} ?[:,;–—-]? ?((?:${politely} |${builds} )*(?:${onlyWord})?) ?${phaseList}${phaseSuffix}`, 'i') },
];
const closing = '(?:stop|pause|wait|end|commit|push|merge|report|summari[sz]e|tell|show|ask|run|test|verify|check|review|tick)';
const alongside = `(?:${closing}|keep|make|use|write|leave|follow|add|do not|don't|not|no|never|please)`;
const nothingMore = /^[\s,;:–—-]*(?:(?:and|but|with) )?(?:nothing (?:more|else|further)(?=\s*(?:[.,;:!?–—-]|$)| (?:so|because|since|for now|please|now|from|in|of|than that|beyond|and)\b)|no (?:more|further)(?=\s*(?:[.,;!?]|$))|no (?:other|later|more|further) (?:phases?|tasks?)\b)/i;
const sentenceEnd = /^\s*(?:[.!?]+(?:\s|$)|\n|:?$)/;
const goesOn = new RegExp(`^ ?[,;–—-]? ?(?:please|now|for now|so|because|since|(?:and |but )?(?:then )?${alongside})\\b|^[,;] ?(?:with|without)\\b`, 'i');
const goesOnOfTodo = new RegExp(`^(?: ?[,;:–—-]? ?(?:with|without|using|to|for|by|as|before|under|in|on|per|following)\\b| ?[:–—-] ?(?:${builds}|${alongside})\\b)`, 'i');
const states = /\b(?:is|are|was|were|(?<!\b(?:must|should|can|may|to|will|shall|not) )have|has|had|got|gets|needs?|remains?|works?|worked|fail(?:s|ed)|passe[sd])\b/i;
// The other phases, and the words that leave them out.
const otherPhases = `(?:${phaseList}(?: (?:and|or) (?:later|up|beyond|onwards?))?|(?:(?:the|any|all) )*(?:(?:other|later|next|following|remaining|subsequent|further|more)(?: open)? (?:phases?|ones?|tasks?)|rest(?: of ${theTodo}| of (?:it|them|the phases))?|others)\\b)`;
const leftOut = new RegExp(`(?:[,;]? ?\\b(?:and|but) |[,;] ?)?(?:(?:\\b(?:do not|don't|never|not)(?: (?:yet|also|even|start|begin|build|do|touch|implement|change|work on|go on (?:to|with)|continue (?:to|with|into)|move on to|open|include|add))*|\\bno|(?<!\\b(?:not|don't|never) )\\b(?:skip|leave|ignore|omit|exclude)(?: out)?) ${otherPhases}|\\b${otherPhases} (?:(?:is|are|stays?|comes?|waits?) )?(?:out of scope|(?:for )?later\\b(?! (?:than|phases?))|for another run|not (?:part of this|in scope|included|needed|wanted)))`, 'gi');
const goesFurther = new RegExp(`\\bphases?\\s+\\d|\\b(?:the|all) (?:rest|remainder|others?)\\b|\\bremaining (?:phases?|tasks?|items?|work|ones?)\\b|\\b(?:all|every|each|both|other|later|next|following|subsequent|further|more)(?: of)?(?: the| these| those)?(?: open| other| unfinished)? (?:phases?|(?<=(?:open|other|unfinished) )tasks?)\\b|\\bthe next one\\b|\\bonwards?\\b|\\b(?:and|or) (?:up|later|beyond|so on)\\b|\\bwhat(?:ever)?(?:'s| is|) (?:left|open|missing|remains?|remaining)\\b|\\b(?:${builds}|and|then|plus) everything\\b|(?<!\\b(?:not|don't|never) )\\b(?:continue|go on|carry on|proceed|move on|keep going)\\b`, 'i');
const comesBefore = new RegExp(`(?<!tests?[ -])\\bfirst\\b|\\bto (?:start|begin)\\b|\\binitially\\b|\\b(?:then|next|afterwards?|after (?:that|this))\\b(?!,? (?:please )?${closing}\\b)`, 'i');
const comesAfter = new RegExp(`^(?:and )?(?:then|next|later|finally|afterwards?|after (?:that|this)|(?:once|when) (?:that|it|this)\\b[^,]*)\\b(?!,? (?:please )?${closing}\\b)`, 'i');
const wholeTodo = new RegExp(`(?<!\\b(?:not|don't|never) )\\b${builds}(?: with)?(?: (?:all|whole|entire|full|of|open|tasks?|in|the))* ${theTodo}`, 'i');

/** The phases a sentence asks for, or null. `strict` when it also says that there is nothing else. */
function askedPhases(sentence) {
  for (const { asks, todoFirst, pattern } of phaseRequests) {
    const match = pattern.exec(sentence);
    if (!match) continue;
    const [text, lead, list, suffix] = match;
    const tail = sentence.slice(text.length);
    const ofTodo = namesTodo.test(suffix);
    const strict = /\b(?:only|just)\b/i.test(lead) || /\b(?:only|alone)\b/i.test(suffix) || nothingMore.test(tail);
    const [remark] = tail.split(/\b(?:so|because|since)\b/i);
    const follows = nothingMore.test(tail) || sentenceEnd.test(tail) || (asks && ofTodo)
      || ((strict || (ofTodo && !todoFirst)) && !states.test(remark) && (goesOn.test(tail) || (ofTodo && goesOnOfTodo.test(tail))));
    if ((strict || (ofTodo && !/ with$/i.test(lead)) || todoFirst) && follows) return { list, strict, tail: tail.replace(nothingMore, ' ') };
  }
  return null;
}

function phaseNumbers(list) {
  const numbers = new Set();
  for (const [, from, to = from] of list.matchAll(/(\d+)(?:\s*(?:-|–|to|through)\s*(\d+))?/gi)) {
    demand(Number(from) >= 0 && Number(to) >= Number(from) && Number(to) - Number(from) < 100, 'input', `Phases ${from}-${to} is not a range of phases`);
    for (let number = Number(from); number <= Number(to); number += 1) numbers.add(number);
  }
  return [...numbers].sort((a, b) => a - b);
}

/**
 * The phases the request limits itself to, or null for the whole todo. Only a sentence that asks for
 * phases limits it ("Phase 2 of <todo>", "only phase 2", "phase 2 and nothing more"); a remark about
 * one ("use two agents for phase 2 only") does not. With any doubt it is the whole todo, because the
 * preview shows an item too many and nothing shows one that was lost.
 */
export function requestedPhases({ input, progressFile, progressText }) {
  checkInput(input);
  if (progressFile === null) return null;
  demand(typeof progressText === 'string', 'progressText', 'Expected Markdown text');
  const tasks = allTasks(progressText);
  let text = input;
  for (const { heading, number } of tasks.map(task => task.phase)) text = text.replaceAll(heading, `Phase ${number}`);
  const prose = intentLines(text.replace(/`([^`]+\.md)`/gi, '$1').replaceAll(progressFile, 'TODOFILE')).join('\n')
    .replace(/\(([^)]*)\)/g, (_, words) => /\bphases?\b|TODOFILE/i.test(words) || goesFurther.test(words) ? `, ${words}` : ' ')
    .replace(/[^\S\n]+/g, ' ').replace(/ ,/g, ',')
    // A line break ends a sentence only before a new line of its own; a wrapped line goes on.
    .replace(/ ?\n ?(?=[a-z]|TODOFILE|Phases?\b)/g, ' ').replace(leftOut, ' ').trim();
  const found = [];
  let whole = false;
  for (const part of prose.split(/(?<=[.!?])\s+|\n\s*(?=\n|[-*+#] |\d+[.)] )/)) {
    const sentence = part.replace(/^\s*(?:[-*+] |#+ |\d+[.)] )?\s*/, '').trimEnd();
    const asked = askedPhases(sentence);
    const others = asked ? asked.tail : sentence;
    if (goesFurther.test(others) || (asked ? comesBefore.test(others) : comesAfter.test(others))) return null;
    if (wholeTodo.test(others)) {
      if (found.length > 0 || asked) return null;
      whole = true;
    }
    if (asked && whole && !asked.strict) return null;
    if (asked) found.push(...phaseNumbers(asked.list));
  }
  if (found.length === 0) return null;
  const phases = [...new Set(found)].sort((a, b) => a - b);
  for (const number of phases) {
    demand(tasks.some(task => task.phase.number === number), 'input', `Phase ${number} has no tasks in ${progressFile}`);
  }
  demand(tasks.some(task => task.open && phases.includes(task.phase.number)), 'input',
    `Phase ${phases.join(', ')} of ${progressFile} has no open tasks`);
  return phases;
}

const contextSection = /^(?:session notes|background|references|glossary|open questions)\b/i;

/** The list items and the paragraphs beside them, in document order. Each keeps its line breaks. */
function reportBlocks(text) {
  let section = null;
  let block = null;
  const blocks = [];
  for (const { raw, line } of markdownLines(text)) {
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*$/.exec(raw);
    if (heading) section = safeText(heading[1]) || null;
    const match = /^\s*(?:[-*+]\s+|\d{1,9}[.)]\s+)(?:\[[ xX]\]\s+)?(.+)$/.exec(raw);
    if (heading || raw.trim() === '' || contextSection.test(section ?? '')) block = null;
    else if (match) {
      block = { prose: false, line, section, text: match[1], phase: null };
      blocks.push(block);
    } else if (block && !block.prose && /^\s{2,}\S/.test(raw)) block.text += `\n${raw.trim()}`;
    else if (block?.prose) block.text += `\n${raw}`;
    else {
      block = { prose: true, line, section, text: raw, phase: null };
      blocks.push(block);
    }
  }
  return blocks;
}

const reportItems = text => reportBlocks(text).filter(block => !block.prose);

// Which sentences only introduce a list. Anything else is kept, because a lost requirement is never
// noticed and one obligation too many is.
const things = '(?:(?:reports?|issues?|bugs?|problems?|defects?|items?|points?|tasks?|things?|requirements?|changes?|findings?)|acceptance criteria)';
const digit = '(?:one|two|three|four|five|six|seven|eight|nine)';
const count = `(?:\\d+|(?:ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty(?:[- ]${digit})?|${digit}|(?:a )?dozen))`;
const listed = `(?:(?:all|each|both)(?: of)? )?(?:(?:the following|these|those)(?: ${count})?(?: ${things})?(?: below)?|the (?:${count} )?(?:${things}|list) below)`;
const work = '(?:add|address|build|change|complete|correct|create|deliver|do|fix|handle|implement|improve|make|repair|resolve|solve|update|work through)';
const pointsAtList = new RegExp(`^(?:${filler} )*(?:${work} |here (?:are|is) |see )?${listed}(?:,? (?:please|now|too|as well|in order|one by one))*$`, 'i');
const labelsList = new RegExp(`^(?:here are )?(?:(?:the|my|our|open|known) )*(?:${count} )?${things}$`, 'i');
// "Add the rota export:" names what the items below it describe. A number, a place, a condition or a
// second part says more than the items do.
const namesList = new RegExp(`^(?:${filler} )*${work} (?:the|an?) (?!.*(?:\\d|[,;]|\\b(?:in|on|at|to|for|from|with|without|by|before|after|until|under|within|over|into|only|and|or|but|not|no|never|so|that|which|when|if|must|should|attached|above)\\b))\\S+(?: \\S+){0,3}$`, 'i');

function onlyIntroduces(sentence, beforeList) {
  const words = sentence.replaceAll('**', '').replace(/\s+/g, ' ').replace(/[\s.!?:]+$/, '').trim();
  if (pointsAtList.test(words)) return true;
  return beforeList && /:[\s*]*$/.test(sentence) && (labelsList.test(words) || namesList.test(words));
}

/** What a paragraph asks for: its sentences without those that only introduce the list, with the line they start on. */
function proseItems(block, beforeList, progressFile) {
  const items = [];
  let from = null;
  const sentences = [...block.text.matchAll(/\S[\s\S]*?(?:[.!?](?=\s|$)|$)/g)];
  for (const [index, { 0: sentence, index: start }] of sentences.entries()) {
    const last = index === sentences.length - 1;
    if (!/[\p{L}\p{N}]/u.test(sentence) || onlyIntroduces(sentence, beforeList && last) || isTodoOnly(sentence, progressFile)) {
      from = null;
      continue;
    }
    if (from === null) {
      from = start;
      items.push({ line: block.line + block.text.slice(0, start).split('\n').length - 1, section: block.section, phase: null });
    }
    items.at(-1).text = block.text.slice(from, start + sentence.length);
  }
  return items;
}

function requestItems(input, progressFile) {
  const blocks = reportBlocks(input);
  if (blocks.some(block => !block.prose)) {
    return blocks.flatMap((block, index) => (block.prose
      ? proseItems(block, blocks[index + 1]?.prose === false, progressFile) : [block]));
  }
  if (isTodoOnly(input, progressFile)) return [];
  return [{ line: input.split(/\r?\n/).findIndex(line => line.trim()) + 1, text: input.trimStart(), phase: null }];
}

/** Where to cut a text that is longer than one obligation: after a sentence, else after a word, else in a word. */
function cutOf(text) {
  if (text.length <= OBLIGATION_MAX) return text.length;
  const sentence = Math.max(...['. ', '! ', '? '].map(end => text.lastIndexOf(end, OBLIGATION_MAX - 1)));
  if (sentence >= 0) return sentence + 1;
  const word = text.lastIndexOf(' ', OBLIGATION_MAX);
  if (word > 0) return word;
  return /[\ud800-\udbff]/.test(text[OBLIGATION_MAX - 1]) ? OBLIGATION_MAX - 1 : OBLIGATION_MAX;
}

/**
 * The obligations of items from one source. Every source passes here, so none can lose text: what one
 * obligation cannot hold goes on in the next, under the same declared ID, from the line it starts on.
 * Secrets are redacted before the text is cut.
 */
function anchored(items, path, digest) {
  const field = path.startsWith('attachment:') ? 'attachments' : path === 'request' ? 'input' : 'progressText';
  return items.flatMap(item => {
    const raw = redacted(item.text.replaceAll('**', ''));
    const starts = [];
    let text = '';
    let line = item.line;
    let end = 0;
    for (const { 0: word, index } of raw.matchAll(/[^\s\x00-\x1f\x7f]+/g)) {
      line += raw.slice(end, index).split('\n').length - 1;
      end = index + word.length;
      if (text) text += ' ';
      starts.push({ at: text.length, line });
      text += word;
    }
    demand(text !== '', field, `Expected an obligation at line ${item.line}`);
    const declared = /^(?:\[([a-z][\w.-]*\d[\w.-]*)\]\s*|([a-z][\w.-]*\d[\w.-]*)\s*[:–—]\s*|([a-z][\w.-]*\d[\w.-]*)\s+-\s+)(.+)$/i.exec(text);
    const id = declared && (declared[1] ?? declared[2] ?? declared[3]);
    const declaredId = id && CHECK_ID.test(id) ? id : null;

    const parts = [];
    let word = 0;
    for (let at = declaredId ? text.length - declared[4].length : 0; at < text.length;) {
      const cut = at + cutOf(text.slice(at));
      while (starts[word + 1]?.at <= at) word += 1;
      parts.push({
        declaredId,
        source: { path, digest, line: starts[word].line, section: item.section ?? null },
        text: text.slice(at, cut),
        phase: item.phase,
      });
      at = text[cut] === ' ' ? cut + 1 : cut;
    }
    return parts;
  });
}

function numberItems(items) {
  const reserved = new Set(items.map(({ declaredId }) => declaredId).filter(Boolean));
  const used = new Set();
  const occurrences = new Map();
  let next = 1;
  return items.map(({ declaredId, ...item }) => {
    let id = declaredId;
    if (id === null) {
      do { id = `R${next++}`; } while (reserved.has(id));
    } else if (used.has(id)) {
      for (let suffix = 2; used.has(id); suffix++) {
        const tail = `#${suffix}`;
        id = declaredId.slice(0, 256 - tail.length) + tail;
        if (reserved.has(id)) {
          id = declaredId;
        }
      }
    }
    used.add(id);
    const occurrence = (occurrences.get(item.text) ?? 0) + 1;
    occurrences.set(item.text, occurrence);
    return { id, source: item.source, occurrence, text: item.text, phase: item.phase };
  });
}

function isTodoOnly(input, progressFile) {
  if (progressFile === null) return false;
  const remainder = input.trim().replaceAll(progressFile, '').replace(/[`()[\].]/g, '').trim();
  return /^(?:(?:please\s+)?(?:build|complete|implement|finish|work through|follow|use|continue|deliver)(?:\s+(?:the|this|attached|following|remaining|open|todo|tasks|plan|from|in))*)?$/i.test(remainder);
}

export function readObligations({ input, progressFile, progressText, attachments, phases = null }) {
  checkInput(input);
  demand(progressFile === null || isAdaptiveProgressPath(progressFile), 'progressFile', 'Expected a repository-relative Markdown path or null');
  demand(progressFile === null ? progressText === null : typeof progressText === 'string', 'progressText',
    'Expected Markdown text for the progress file or null without one');
  demand(Array.isArray(attachments), 'attachments', 'Expected a list of textual attachments');

  const items = anchored(requestItems(input, progressFile), 'request', sha256(input));
  if (progressFile !== null) {
    const tasks = todoTasks(progressText, phases).map(task => ({ ...task, section: safeText(task.phase.heading), phase: task.phase.number }));
    items.push(...anchored(tasks, progressFile, sha256(progressText)));
  }

  for (const [index, attachment] of attachments.entries()) {
    const field = `attachments[${index}]`;
    demand(attachment !== null && typeof attachment === 'object' && !Array.isArray(attachment), field, 'Expected an object');
    const { name, digest, text } = attachment;
    demand(isSafeAttachmentName(name), `${field}.name`, 'Expected a safe attachment name');
    demand(typeof text === 'string', `${field}.text`, 'Expected attachment text');
    demand(isAdaptiveDigest(digest) && sha256(text) === digest, `${field}.digest`, 'Expected the digest of the exact attachment text');
    items.push(...anchored(reportItems(text), `attachment:${name}`, digest));
  }

  demand(items.length > 0, 'input', 'The todo has no open tasks. Clarify what should be done next.');
  return numberItems(items);
}

export function toRequirements(obligations) {
  return obligations.map(({ id, source, occurrence, text, phase }) => ({
    id, declaredId: id, source, occurrence, excerpt: text, expected: text,
    applicability: 'required', phase,
    critical: /\b(?:critical|must|required|security|permission|auth|unauthorized|403|401|reject|integrity|data loss)\b/i.test(text)
      || /\bcritical\b/i.test(source.section ?? ''),
    dependencyIds: [],
  }));
}
