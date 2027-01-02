/** The usage limits that all runs on this machine share, for `codedeck-crew limits`. */
import { PROVIDERS } from './adapters/index.js';
import { readRows, remove } from './board/rows.js';

export function limitLines(db, now = new Date()) {
  const open = readRows(db, 'provider_cooldowns').filter(row => Date.parse(row.until) > now.getTime());
  return open.length === 0 ? ['no provider is at a shared usage limit'] : open.map(row => `${row.provider}: until ${row.until}`);
}

/** For an owner who has quota again before the announced reset. */
export function clearLimit(db, provider) {
  if (!PROVIDERS.includes(provider)) throw new Error(`--clear must name one of ${PROVIDERS.join(', ')}`);
  if (remove(db, 'provider_cooldowns', { provider }) === 0) throw new Error(`${provider} has no shared usage limit`);
  return [`${provider}: cleared for new runs`];
}
