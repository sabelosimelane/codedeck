import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function openDatabase() {
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
}

/**
 * Loads the native database module, which is built for one major version of Node (Spec §9.1).
 * Throws with both versions, so the owner sees which Node to use.
 */
export function checkNativeModule({ load = openDatabase, nodeVersion = process.version, moduleVersion = process.versions.modules } = {}) {
  if (typeof load !== 'function') throw new TypeError('checkNativeModule: load must be a function');
  if (typeof nodeVersion !== 'string' || !nodeVersion) throw new TypeError('checkNativeModule: nodeVersion must be a non-empty string');
  if (typeof moduleVersion !== 'string' || !moduleVersion) throw new TypeError('checkNativeModule: moduleVersion must be a non-empty string');
  try {
    load();
  } catch (error) {
    const reason = String(error?.message ?? error);
    // Node's own message names the module version the binary was built for first.
    const built = /NODE_MODULE_VERSION (\d+)/.exec(reason)?.[1];
    throw new Error(`better-sqlite3 cannot be loaded under Node ${nodeVersion} (module version ${moduleVersion})`
      + (built && built !== moduleVersion ? `: it is built for module version ${built}. Run Crew with that Node, or rebuild the module.` : `: ${reason}`),
    { cause: error });
  }
}
