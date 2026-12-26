/** The paths of a piece: an exact file, or a folder ending in `/`. No wildcards (Spec §8.3). */
import { demand } from '../guard.js';

export const WHOLE = './';
const LONGEST = 512;

// Git returns concrete filenames, as distinct from the board's file and directory declarations.
export const changedFile = file => typeof file === 'string' && file.length <= 2000 && file.trim().length > 0
  && !/[\x00-\x1f\x7f]/.test(file)
  && file.split('/').every(part => part !== '' && part !== '.' && part !== '..');

/** What is wrong with a path, or null. */
export function pathProblem(value) {
  if (typeof value !== 'string' || value === '' || value.length > LONGEST) return `must be a path of 1 to ${LONGEST} characters`;
  if (value === WHOLE) return null;
  if (/[*?\0\n\r\\]/.test(value)) return 'must be one file or folder, without wildcards or control characters';
  const parts = (value.endsWith('/') ? value.slice(0, -1) : value).split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) return 'must be a relative path inside the repository';
  return null;
}

/** `src/a` and `src/a/` name the same thing: whoever left the slash out still means it. */
const bare = entry => (entry.endsWith('/') ? entry.slice(0, -1) : entry);
const contains = (folder, entry) => folder === WHOLE || (folder.endsWith('/') && entry.startsWith(folder));

export const touches = (one, other) => bare(one) === bare(other) || contains(one, other) || contains(other, one);

/** The first entry of `mine` that overlaps one of `theirs`, or null. Shared paths never overlap. */
export function overlap(mine, theirs, sharedPaths) {
  demand([mine, theirs, sharedPaths].every(Array.isArray), 'overlap: paths must be lists');
  const whole = mine.includes(WHOLE) || theirs.includes(WHOLE);
  if (whole) return WHOLE;
  const own = entries => entries.filter(entry => !sharedPaths.includes(entry));
  const others = own(theirs);
  return own(mine).find(entry => others.some(other => touches(entry, other))) ?? null;
}
