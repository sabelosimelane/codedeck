/** What each item of a round is doing and what keeps the others: for whoever looks at it. Decides nothing. */
const LONGEST_TEXT = 120;
const isRule = held => typeof held === 'string' && held.startsWith('R');
const OVER = ['merged', 'dropped'];
const number = id => Number(id.slice(1));
const once = ids => [...new Set(ids)].sort((a, b) => number(a) - number(b));
const short = value => {
  const line = value.replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();
  return line.length <= LONGEST_TEXT ? line : `${line.slice(0, LONGEST_TEXT - 1)}…`;
};

/**
 * @param {{ units: object[], pieces: object[], heldUnits: Map<string, string[]> }} input `pieces` as the board marks them, with
 *   `held` and `waits_for`; `heldUnits` names the questions a unit waits for, also one without a piece
 * @returns {{ id: string, text: string, state: string, questionIds: string[], ruleIds: string[], after: string[] }[]}
 */
export function readyItems({ units, pieces, heldUnits }) {
  const building = pieces.filter(piece => piece.kind !== 'split' && !piece.investigation && piece.status !== 'dropped');
  const unitsOf = id => building.find(piece => piece.id === id && !OVER.includes(piece.status))?.covers ?? [];
  return units.flatMap(({ id, text, done }) => {
    const own = building.filter(piece => piece.covers.includes(id));
    const open = own.filter(piece => piece.status !== 'merged');
    // Ticked before the round began.
    if (done === 1 && own.length === 0) return [];
    const built = done === 1 || (own.length > 0 && open.length === 0);
    const questionIds = built ? [] : once([...heldUnits.get(id) ?? [], ...open.flatMap(piece => piece.waits_for)]);
    const ruleIds = built ? [] : once(open.map(piece => piece.held).filter(isRule));
    const after = built ? [] : once(open.flatMap(piece => [...piece.depends_on, ...piece.merge_after]).flatMap(unitsOf)).filter(other => other !== id);
    const state = built ? 'built'
      : questionIds.length + ruleIds.length > 0 ? 'held'
        : open.some(piece => piece.status === 'stuck') ? 'stuck'
          : open.some(piece => ['claimed', 'merging'].includes(piece.status)) ? 'building'
            : after.length > 0 ? 'later' : 'ready';
    return [{ id, text: short(text), state, questionIds, ruleIds, after }];
  });
}

const LISTS = ['questionIds', 'ruleIds', 'after'];

/**
 * A record that does not fit names fewer reasons for each item, never none where it had one, and only then fewer items. `total`
 * still counts them all.
 * @param {{ items: object[] }} record
 * @param {(candidate: object) => boolean} fits whether the candidate can be stored
 */
export function fittedRecord(record, fits) {
  let fitted = record;
  for (let most = Math.max(0, ...record.items.flatMap(item => LISTS.map(name => item[name].length))) - 1; most >= 1 && !fits(fitted); most -= 1) {
    fitted = { ...record, items: record.items.map(item => ({ ...item, ...Object.fromEntries(LISTS.map(name => [name, item[name].slice(0, most)])) })) };
  }
  while (fitted.items.length > 0 && !fits(fitted)) fitted = { ...fitted, items: fitted.items.slice(0, -1) };
  return fitted;
}
