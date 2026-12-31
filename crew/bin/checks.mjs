import { canBootstrap, CheckDiscoveryError, discoverChecks } from '../src/discover-checks.js';
import { committedFiles } from './committed-files.mjs';

/** Read-only discovery. First setup is allowed only for a delivery in a new project. */
export function checkProject(root, intent = 'deliver', base) {
  if (!['deliver', 'diagnose'].includes(intent)) throw new TypeError('checks needs --intent deliver or diagnose');
  try {
    const files = base === undefined ? undefined : committedFiles(root, base);
    if (intent === 'deliver' && canBootstrap(root, files)) return { ready: true, bootstrap: true };
    discoverChecks(root, files);
    return { ready: true };
  } catch (error) {
    if (!(error instanceof CheckDiscoveryError)) throw error;
    return { refused: 'unreadable', problems: [error.message] };
  }
}
