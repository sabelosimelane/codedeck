/**
 * Which work an open question to the owner keeps waiting (Adaptive clarifications §4). Decisions only.
 * A question names requirements and units by their stable IDs. It holds the pieces that cover them and
 * whatever depends on those; everything else goes on. A piece two questions name waits for both.
 */
import { DECISION_KINDS } from './board/recovery-records.js';
import { isObject } from './guard.js';

const KINDS = ['split', 'work', 'repair'];
const STATUS = ['open', 'claimed', 'merging', 'merged', 'dropped', 'stuck'];
const OVER = ['merged', 'dropped'];
/** The unit that stands for all a brief asks for: it places nothing. */
const EVERYTHING = 'B1';
// More work waits for its own approval and holds nothing that was asked for; the crew's own questions are about limits.
const HOLDS_NOTHING = ['expansion', 'service'];

const isText = value => typeof value === 'string' && value.trim() !== '';
const textOrNull = value => value === null || isText(value);
const texts = value => Array.isArray(value) && value.every(isText);
const lineOrNull = value => value === null || (Number.isSafeInteger(value) && value >= 1);
const FIELDS = {
  units: { id: isText, text: isText, line: lineOrNull, done: value => value === 0 || value === 1 },
  pieces: { id: isText, kind: value => KINDS.includes(value), status: value => STATUS.includes(value), covers: texts, depends_on: texts, merge_after: texts, investigation: textOrNull },
  obligations: { id: isText, text: isText, phase: value => value === null || (Number.isSafeInteger(value) && value >= 0), source: value => isObject(value) && isText(value.path) && lineOrNull(value.line) },
  questions: {
    id: value => isText(value) && /^Q[1-9]\d*$/.test(value), kind: value => value === 'service' || DECISION_KINDS.includes(value),
    targets: value => texts(value) && value.length > 0, dependants: texts, pieceId: textOrNull,
  },
};

function checked(input) {
  const need = (ok, field) => { if (!ok) throw new TypeError(`owner holds: ${field} is missing or invalid`); };
  for (const [name, fields] of Object.entries(FIELDS)) {
    need(Array.isArray(input[name]), name);
    input[name].forEach((entry, index) => {
      need(isObject(entry), `${name}[${index}]`);
      for (const [field, valid] of Object.entries(fields)) need(valid(entry[field]), `${name}[${index}].${field}`);
    });
  }
  need(isObject(input.phase), 'phase');
  for (const field of ['source', 'heading']) need(textOrNull(input.phase[field]), `phase.${field}`);
  return input;
}

const plain = value => value.replace(/\s+/g, ' ').trim();
const number = id => Number(id.slice(1));
const ofAnotherPhase = ({ phase }, current) => current !== null && phase !== null && phase !== current;

/**
 * The units one requirement of this phase became. A long task is several requirements; requirements with the same words are
 * told apart only when their lines and their order agree. What cannot be told apart is all named.
 */
function unitsOf(requirement, { units, obligations, phase }, current) {
  const { id, text, source } = requirement;
  const here = unit => source.path === phase.source && unit.line === source.line;
  const own = found => found.some(here) ? found.filter(here) : found;
  const labelled = units.filter(unit => plain(unit.text) === plain(`${id}: ${text}`));
  if (labelled.length > 0) return own(labelled);
  const told = plain(text);
  const same = units.filter(unit => plain(unit.text) === told);
  const named = same.length > 0 || phase.source === null ? same : units.filter(unit => plain(unit.text).includes(told));
  if (source.path !== phase.source) return named;

  const peers = obligations
    .filter(one => one.source.path === phase.source && plain(one.text) === told && !ofAnotherPhase(one, current))
    .sort((a, b) => a.source.line - b.source.line);
  const lines = new Set(peers.map(one => one.source.line));
  const free = named.filter(unit => here(unit) || !lines.has(unit.line));
  // A sentence of a long task, or words no other requirement has: its own line says enough.
  if (same.length === 0 || peers.length === 1) return own(free);
  if (named.length !== peers.length) return named.every(unit => lines.has(unit.line)) ? named.filter(here) : free;
  // As many tasks as requirements: the order of their IDs says which is which, as long as no line says otherwise.
  const ordered = [...named].sort((a, b) => number(a.id) - number(b.id))[peers.indexOf(requirement)];
  const contradicted = (!here(ordered) && lines.has(ordered.line)) || named.some(unit => unit !== ordered && here(unit));
  return contradicted ? named : [ordered];
}

/** What one question names: units, or that it has no place on the board (`unplaced`), or everything. */
function namedBy({ targets, dependants }, board) {
  const { units, obligations, phase } = board;
  const current = phase.heading === null ? null : Number(/\d+/.exec(phase.heading)?.[0]);
  const found = { units: new Set(), unplaced: false, everything: false };
  for (const id of [...targets, ...dependants]) {
    if (id === 'request') { found.everything = true; continue; }
    // A label can be both a requirement and a unit. Which was meant cannot be told, so both wait.
    const unit = id === EVERYTHING ? undefined : units.find(one => one.id === id);
    const obligation = obligations.find(one => one.id === id);
    // What another phase asks for is none of this phase's units, whatever its words.
    const later = obligation !== undefined && ofAnotherPhase(obligation, current);
    const covered = obligation && !later ? unitsOf(obligation, board, current) : [];
    for (const one of unit ? [unit, ...covered] : covered) found.units.add(one.id);
    if (!unit && covered.length === 0 && !later) found.unplaced = true;
  }
  return found;
}

function dependantsOf(roots, pieces) {
  const reached = new Set(roots);
  // The set grows as it is walked; a piece already in it is not walked again, so a cycle ends.
  for (const id of reached) for (const piece of pieces) if ([...piece.depends_on, ...piece.merge_after].includes(id)) reached.add(piece.id);
  return reached;
}

/**
 * @param {{ units: object[], pieces: object[], obligations: object[], phase: { source: string|null, heading: string|null }, questions: object[] }} input
 *   `questions` are the open ones, each with `pieceId`, what its asker was working on
 * @returns {{ pieces: Map<string, string[]>, units: Map<string, string[]> }} the questions each unfinished piece and unit waits for
 */
export function ownerHolds(input) {
  const { units, pieces, questions, ...board } = checked(input);
  const found = { pieces: new Map(), units: new Map() };
  const add = (map, id, question) => map.set(id, [...map.get(id) ?? [], question]);
  const building = pieces.filter(piece => piece.kind !== 'split' && !piece.investigation && piece.status !== 'dropped');
  const open = units.filter(unit => unit.done === 0);

  for (const question of [...questions].filter(one => !HOLDS_NOTHING.includes(one.kind)).sort((a, b) => number(a.id) - number(b.id))) {
    const named = namedBy(question, { units, ...board });
    // What has no place on the board waits with the work it came up in, and with everything once that work is over.
    const asker = building.find(piece => piece.id === question.pieceId && !OVER.includes(piece.status));
    const all = named.everything || (named.unplaced && !asker);
    const waiting = open.filter(unit => all || named.units.has(unit.id));
    for (const unit of waiting) add(found.units, unit.id, question.id);
    const roots = building.filter(piece => all || piece.covers.some(id => named.units.has(id))).map(piece => piece.id);
    if (named.unplaced && asker) roots.push(asker.id);
    const split = pieces.find(piece => piece.kind === 'split');
    if (split && all) roots.push(split.id);
    const reached = dependantsOf(roots, pieces);
    for (const piece of pieces) if (reached.has(piece.id) && !OVER.includes(piece.status)) add(found.pieces, piece.id, question.id);
  }
  // While one unit can still be planned the split goes on, whoever the others wait for.
  const split = pieces.find(piece => piece.kind === 'split' && !OVER.includes(piece.status));
  if (split && !found.pieces.has(split.id) && open.length > 0 && open.every(unit => found.units.has(unit.id))) {
    found.pieces.set(split.id, [...new Set(open.flatMap(unit => found.units.get(unit.id)))].sort((a, b) => number(a) - number(b)));
  }
  return found;
}
