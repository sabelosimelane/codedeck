import { demand } from './guard.js';

/** A detached cleaner consumes the same verified program over its own stdin. */
export function cleanupLaunch(args, input) {
  demand(Array.isArray(args) && args.length === 4 && args[0] === '--input-type=commonjs'
    && args[1] === '-e' && typeof args[2] === 'string' && args[2].trim() && !args[2].includes('\0')
    && args[3] === '--', 'Invalid cleanup loader');
  demand(typeof input === 'string' && input.length > 0 && input.length <= 1024 * 1024
    && Buffer.from(input, 'base64').toString('base64') === input, 'Invalid cleanup bundle');
  return { args, input };
}
