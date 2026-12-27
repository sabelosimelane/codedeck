// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  CONTEXT_LIMITS, FAILURE_REASONS, firstUseSettings, SUGGESTION_PROVIDERS, WITHHELD_REASONS,
} from '../../../../shared/prompt-suggestions.mjs';
import { REASON_TEXT } from '../suggestionBar.js';
import guide from '../../../../docs/next-prompt-suggestions.md?raw';
import readme from '../../../../README.md?raw';

const firstUse = firstUseSettings();

describe('the owner guide reflects the suggestion settings and terminal bar', () => {
  it.each(SUGGESTION_PROVIDERS)('lists the first-use switch for %s', provider => {
    const expected = firstUse.enabled[provider] ? 'On' : 'Off';
    expect(guide).toMatch(new RegExp(`^\\| \`${provider}\` \\| ${expected} \\|`, 'm'));
  });

  it.each([...WITHHELD_REASONS, ...FAILURE_REASONS])('uses the wording shown for %s', reason => {
    expect(guide).toContain(`| ${REASON_TEXT[reason]} |`);
  });

  it('states that an advisor must be selected and explains insertion', () => {
    expect(firstUse.agentId).toBeNull();
    expect(guide).toContain('No advisor (suggestions off)');
    expect(guide).toContain('Ctrl+Shift+Space');
    expect(guide).toContain('pastes once and never sends');
  });

  it.each([
    [CONTEXT_LIMITS.contextBytes, 'bytes of context'],
    [CONTEXT_LIMITS.exchanges, 'earlier exchanges'],
    [CONTEXT_LIMITS.suggestionChars, 'Unicode scalar values'],
  ])('documents the limit of %i %s', (limit, unit) => {
    expect(guide).toContain(`${limit} ${unit}`);
  });

  it('is discoverable from the README', () => {
    expect(readme).toContain('](docs/next-prompt-suggestions.md)');
  });
});
