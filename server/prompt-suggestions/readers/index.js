// One conversation reader per terminal provider: `conversation({ conversationId, cwd })` answers
// `{ conversationId, cwd, fromStart, events }` for `correlateTurns`, or null when nothing was recorded.
import path from 'node:path';
import { createAgentHistory } from '../../agent-history/index.js';
import { createAiderReader } from './aider.js';
import { createKiroReader } from './kiro.js';
import { createMuseReader } from './muse.js';
import { createOpencodeReader } from './opencode.js';

/** `home`, `fs` and `Database` belong to one host, whose terminals these readers may answer for. */
export function createConversationReaders({ home, fs, Database } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw new Error('conversation readers: home must be an absolute path');
  if (typeof fs?.readFileSync !== 'function') throw new Error('conversation readers: fs must be a file system');
  if (typeof Database !== 'function') throw new Error('conversation readers: Database must be a constructor');
  const { claude, codex, cursor, agy } = createAgentHistory({ home, fs, Database }).readers;
  return {
    claude,
    codex,
    cursor,
    agy,
    opencode: createOpencodeReader({ home, fs, Database }),
    muse: createMuseReader({ home, fs }),
    kiro: createKiroReader({ home, fs }),
    aider: createAiderReader({ home, fs }),
  };
}
