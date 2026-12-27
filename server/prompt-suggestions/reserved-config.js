const RESERVED_NAMESPACES = ['promptSuggestions', 'promptAdvisor', 'promptLastTurn'];

export function isReservedConfigKey(key) {
  if (typeof key !== 'string') throw new TypeError('Expected config key to be a string');
  return RESERVED_NAMESPACES.some(namespace => key === namespace || key.startsWith(`${namespace}.`));
}
