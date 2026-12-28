/**
 * The one name of what each declared path touches (Spec §5): a link names what it leads to, and two
 * spellings a macOS checkout keeps as one file are one. For comparing paths only: never stored or shown.
 */
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { absolute, demand } from '../guard.js';
import { Refused } from './errors.js';
import { pathProblem, WHOLE } from './paths.js';

/** Nothing is there, or a file stands where a folder would have to be. */
const isAbsent = error => error.code === 'ENOENT' || error.code === 'ENOTDIR';

function linkAt(full) {
  try {
    return lstatSync(full).isSymbolicLink() ? readlinkSync(full) : null;
  } catch (error) {
    if (isAbsent(error)) return null;
    throw error;
  }
}

/** The most links followed for one name, as a kernel counts them: all of them, not only one chain. */
const MOST_LINKS = 40;

/** Where `full` leads, whether or not anything is there yet. Its parent holds no `..`. */
function destination(full, followedSoFar) {
  try {
    return realpathSync.native(full);
  } catch (error) {
    if (!isAbsent(error)) throw error;
  }
  const parent = destination(path.dirname(full), followedSoFar);
  const target = linkAt(full);
  if (target === null) return path.join(parent, path.basename(full));
  followedSoFar.links += 1;
  if (followedSoFar.links > MOST_LINKS) throw Object.assign(new Error(`ELOOP: too many links at ${full}`), { code: 'ELOOP' });
  return followed(parent, target, followedSoFar);
}

/**
 * Where a link's target leads from the real folder `from`, a segment at a time: `..` after a link is
 * the parent of what the link leads to, which joining the text would get wrong.
 */
function followed(from, target, followedSoFar) {
  let current = path.isAbsolute(target) ? path.parse(target).root : from;
  for (const segment of target.split(path.sep)) {
    if (segment === '' || segment === '.') continue;
    current = segment === '..' ? path.dirname(current) : destination(path.join(current, segment), followedSoFar);
  }
  return current;
}

/** `paths` under `root`, in their order, each by its one name. A trailing slash and `./` are kept. */
export function canonicalPaths(root, paths) {
  absolute(root, 'canonicalPaths: root');
  demand(Array.isArray(paths), 'canonicalPaths: paths must be a list');
  paths.forEach((entry, index) => {
    const problem = pathProblem(entry);
    demand(problem === null, `canonicalPaths: paths[${index}] ${problem}`);
  });
  const top = realpathSync.native(root);
  return paths.map(entry => {
    const inside = path.relative(top, destination(path.join(top, entry), { links: 0 }));
    if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
      throw new Refused(`${entry} is a link that leaves the repository: name a path that stays inside it`);
    }
    if (inside === '') return WHOLE;
    return `${inside}${entry !== WHOLE && entry.endsWith('/') ? '/' : ''}`.toLowerCase().normalize('NFC');
  });
}
