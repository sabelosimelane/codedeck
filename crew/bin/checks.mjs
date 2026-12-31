import { canBootstrap, CheckDiscoveryError, discoverChecks } from '../src/discover-checks.js';

/** Read-only discovery. First setup is allowed only for a delivery in a new project. */
export function checkProject(root, intent = 'deliver') {
  if (!['deliver', 'diagnose'].includes(intent)) throw new TypeError('checks needs --intent deliver or diagnose');
  try {
    if (intent === 'deliver' && canBootstrap(root)) return { ready: true, bootstrap: true };
    discoverChecks(root);
    return { ready: true };
  } catch (error) {
    if (!(error instanceof CheckDiscoveryError)) throw error;
    return { refused: 'unreadable', problems: [error.message] };
  }
}
