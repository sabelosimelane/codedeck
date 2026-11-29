// Static ACP choices shared by Settings and the server. Runtime command resolution lives on the server.
// heldMode asks before acting; fullMode is the most the agent's ACP server offers, used only when the
// owner turns on full permissions. Both are reached the same way (`via`).
const profile = (id, label, mode, fullMode, via, effortOption, efforts, briefDelivery) => Object.freeze({
  id, label, heldMode: Object.freeze({ id: mode, via }), fullMode: Object.freeze({ id: fullMode, via }), modelOption: 'model', effortOption,
  efforts: Object.freeze(efforts), briefDelivery,
});
export const ASSISTANT_ACP_PROFILES = Object.freeze([
  profile('claude', 'Claude Code', 'default', 'bypassPermissions', 'set_mode', 'effort', ['low', 'medium', 'high', 'xhigh', 'max'], 'system_prompt'),
  profile('codex', 'Codex', 'read-only', 'agent-full-access', 'set_mode', 'reasoning_effort', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], 'first_prompt'),
  // Antigravity offers no bypass mode over ACP: auto still asks before irreversible actions.
  profile('agy', 'Antigravity', 'default', 'auto', 'set_mode', 'thought_level', ['low', 'medium', 'high', 'xhigh'], 'first_prompt'),
  profile('muse', 'Muse Code', 'promptUnmatched', 'allowAll', 'set_mode', null, [], 'first_prompt'),
  profile('opencode', 'OpenCode', 'plan', 'build', 'config_option', 'effort', ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], 'first_prompt'),
]);
export function assistantRefusal(provider) {
  if (provider === 'cursor') return 'Cursor has no Agent Client Protocol server';
  if (provider === null) return 'custom command: CodeDeck cannot run it as an ACP agent';
  return `Unsupported assistant provider: ${String(provider)}`;
}
