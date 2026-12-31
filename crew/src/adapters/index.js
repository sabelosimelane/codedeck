/** One adapter for each CLI (Spec §9.6). Nothing outside this folder depends on the provider. */
import * as claude from './claude.js';
import * as codex from './codex.js';
import * as opencode from './opencode.js';
import * as agy from './agy.js';
import * as cursor from './cursor.js';
import * as grok from './grok.js';

const ADAPTERS = { claude, codex, opencode, agy, cursor, grok };
export const PROVIDERS = Object.keys(ADAPTERS);

export function adapterOf(provider) {
  if (!Object.hasOwn(ADAPTERS, provider)) throw new Error(`there is no adapter for the provider ${JSON.stringify(provider)}`);
  return ADAPTERS[provider];
}
