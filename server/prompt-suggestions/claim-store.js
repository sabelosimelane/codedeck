import { claimKey, claimMarkerIssues, requireClaimMarker } from '../../shared/prompt-suggestions.mjs';
import { SuggestionRecordError } from './settings-store.js';

const conversationFields = ['incarnationId', 'provider', 'conversationId'];
const bindingFields = ['hostId', 'sessionId', 'paneId', ...conversationFields];

export function createClaimStore(db) {
  const select = db.prepare('SELECT value FROM configs WHERE key = ?');
  const write = db.prepare(`
    INSERT INTO configs (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const removeRange = db.prepare('DELETE FROM configs WHERE key >= ? AND key < ?');

  function readMarker(key, scope) {
    const row = select.get(key);
    if (!row) return null;
    if (typeof row.value !== 'string') throw new SuggestionRecordError(key, ['value']);

    let marker;
    try {
      marker = JSON.parse(row.value);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new SuggestionRecordError(key, ['value']);
    }
    const issues = claimMarkerIssues(marker, scope);
    if (issues.length) throw new SuggestionRecordError(key, issues.map(({ field }) => field));
    return marker;
  }

  const transaction = db.transaction((marker, { binding }) => {
    requireClaimMarker(marker);
    const { identity, ordinal } = marker;
    if (binding === null || bindingFields.some(field => binding[field] !== identity[field])) return 'stale';

    const { hostId, sessionId, paneId } = identity;
    const scope = { hostId, sessionId, paneId };
    const key = claimKey(scope);
    const previous = readMarker(key, scope);
    if (previous && conversationFields.every(field => previous.identity[field] === identity[field])) {
      if (previous.identity.turnId === identity.turnId) return 'duplicate';
      if (ordinal <= previous.ordinal) return 'stale';
    }

    write.run(key, JSON.stringify(marker));
    return 'claimed';
  });

  return {
    claim: transaction.immediate,
    read(scope) {
      return readMarker(claimKey(scope), scope);
    },
    expire({ hostId, sessionId }) {
      const prefix = claimKey({ hostId, sessionId, paneId: '*' }).slice(0, -'"*"]'.length);
      // The tuple prefix ends at the comma before the pane. Its next byte in binary order is '-'.
      removeRange.run(prefix, prefix.slice(0, -1) + '-');
    },
  };
}
