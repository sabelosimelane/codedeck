import { describe, expect, it } from 'vitest';

import * as api from '../../shared/prompt-suggestions.mjs';
const agentId = '11111111-1111-4111-8111-111111111111';
const enabled = {
  claude: false, codex: true, cursor: true, agy: true,
  opencode: true, muse: true, kiro: true, aider: true,
};
const settings = { revision: 0, agentId, enabled };
const background = {
  agentId, agentRevision: 3, revision: 0, mode: 'explicit',
  executable: '/opt/example/advisor', args: ['--text-only'],
};
const identity = {
  hostId: 'host', sessionId: 'session', paneId: 'pane', incarnationId: 'instance',
  provider: 'codex', conversationId: 'conversation', turnId: 'turn',
};
const claim = { identity, ordinal: 0 };
const packet = {
  objective: 'Diagnose the intermittent failure locally.',
  exchanges: [],
  currentRequest: 'Diagnose the intermittent failure locally.',
  latestReply: 'The isolated test passed once.',
  instructions: [{ path: 'AGENTS.md', text: 'Reproduce a defect before fixing it.' }],
};
const exchange = { user: 'Use the base branch', assistant: 'The failure reproduced' };
const advice = {
  kind: 'suggestion',
  text: 'Repeat the isolated test and compare the same run on the base branch.',
};
const scope = { hostId: 'host', sessionId: 'session', paneId: 'pane' };

describe('shared next prompt suggestion contracts', () => {
  it('returns independent first-use settings and accepts the wire examples', () => {
    const first = api.firstUseSettings();
    expect(first).toStrictEqual({ ...settings, agentId: null });
    first.enabled.claude = true;
    expect(api.firstUseSettings().enabled).toStrictEqual(enabled);
    expect(api.requireSettings(settings)).toBe(settings);
    expect(api.requireBackground(background, { agentId })).toBe(background);
    const auto = { ...background, mode: 'auto', executable: null, args: [] };
    expect(api.requireBackground(auto, { agentId })).toBe(auto);
    expect(api.requireTurnIdentity(identity)).toBe(identity);
    expect(api.requireClaimMarker(claim, scope)).toBe(claim);
    expect(api.requireContextPacket(packet)).toBe(packet);
    expect(api.requireContextPacket({ ...packet, exchanges: Array(6).fill(exchange),
      instructions: [{ path: 'nested/AGENTS.md', text: '' }] }).exchanges).toHaveLength(6);
    expect(api.requireAdvice(advice)).toBe(advice);
    expect(api.requireAdvice({ kind: 'none' })).toStrictEqual({ kind: 'none' });
  });

  it('pins storage keys, enums and limits', () => {
    expect(api.settingsKey).toBe('promptSuggestions.v1');
    expect(api.backgroundKey(agentId)).toBe('promptAdvisor.v1.' + agentId);
    expect(() => api.backgroundKey('agent name')).toThrow(/agentId/);
    expect(api.claimKey(scope)).toMatch(/^promptLastTurn\.v1\./);
    expect(api.claimKey(scope)).toBe(api.claimKey({ ...scope }));
    expect(api.claimKey({ ...scope, hostId: 'a:b', sessionId: 'c' }))
      .not.toBe(api.claimKey({ ...scope, hostId: 'a', sessionId: 'b:c' }));
    expect(() => api.claimKey({ ...scope, paneId: '' })).toThrow(/paneId/);
    expect(api.SUGGESTION_PROVIDERS).toEqual(Object.keys(enabled));
    expect(api.SUGGESTION_STATES).toEqual([
      'inactive', 'waiting', 'withheld', 'pending', 'visible', 'finished', 'failed',
    ]);
    expect(api.WITHHELD_REASONS).toEqual([
      'unbound_session', 'missing_objective', 'incomplete_history', 'missing_reply',
      'instructions_unavailable', 'unsafe_context', 'context_too_large',
    ]);
    expect(api.FAILURE_REASONS).toEqual([
      'setup_required', 'agent_unavailable', 'invalid_data', 'timeout', 'execution_failed', 'invalid_reply',
    ]);
    expect(api.CONTEXT_LIMITS).toEqual({ contextBytes: 32768, exchanges: 6, suggestionChars: 500 });
  });

  const cases = [
    ['Settings', settings, [], [
      ['revision', -1], ['revision', 1.5], ['revision', Number.MAX_SAFE_INTEGER + 1],
      ['agentId', 'display name'], ['agentId', '11111111-1111-3111-8111-111111111111'],
      ['enabled', []], ['enabled.surplus', true],
      ...Object.keys(enabled).flatMap(key => [[`enabled.${key}`, undefined], [`enabled.${key}`, 1]]),
    ]],
    ['Background', background, [{ agentId }], [
      ['agentId', 'advisor'], ['agentId', '22222222-2222-4222-8222-222222222222'],
      ['agentRevision', 0], ['agentRevision', 1.1], ['agentRevision', Number.MAX_SAFE_INTEGER + 1],
      ['revision', -1], ['mode', 'shell'], ['executable', null], ['executable', 'bin/advisor'],
      ['executable', ''], ['executable', '/a\t'], ['executable', '/' + 'a'.repeat(1024)],
      ['executable', '/a\ud800'], ['args', '--text-only'], ['args', Array(33).fill('a')],
      ...[null, '', 'a'.repeat(513), 'line\nfeed', 'a\ud800', '--api-key',
        'PASSWORD=example', 'sk-example00000000000000000000'].map(value => ['args.0', value]),
    ]],
    ['TurnIdentity', identity, [], [
      ...Object.keys(identity).filter(key => key !== 'provider').map(key => [key, ' ']),
      ['provider', 'custom'], ['turnId', 'turn\ud800'],
    ]],
    ['ClaimMarker', claim, [scope], [
      ['identity', []], ['identity.incarnationId', undefined], ['identity.extra', true],
      ['identity.hostId', 'other'], ['identity.sessionId', 'other'], ['identity.paneId', 'other'],
      ['ordinal', -1], ['ordinal', 0.5], ['ordinal', Number.MAX_SAFE_INTEGER + 1],
    ]],
    ['ContextPacket', { ...packet, exchanges: [exchange] }, [], [
      ['objective', ' '], ['currentRequest', 42], ['latestReply', 'bad\ud800'],
      ['exchanges', {}], ['exchanges', Array(7).fill(exchange)], ['exchanges.0', null],
      ['exchanges.0.user', undefined], ['exchanges.0.assistant', undefined],
      ['exchanges.0.user', ' '], ['exchanges.0.assistant', ' '], ['exchanges.0.extra', true],
      ['instructions', {}], ['instructions.0', null], ['instructions.0.path', undefined],
      ['instructions.0.text', undefined], ['instructions.0.text', 1], ['instructions.0.text', '\ud800'],
      ['instructions.0.extra', true],
      ...['', '/AGENTS.md', 'C:\\AGENTS.md', '..\\AGENTS.md', 'a/../AGENTS.md', 'a\0b']
        .map(path => ['instructions.0.path', path]),
    ]],
    ['Advice', advice, [], [
      ['kind', 'command'],
      ...['', ' ', ' leading', 'trailing ', 'two\nlines', 'two\rlines', 'tab\ttext', 'escape\x1b',
        'control\x85', 'line\u2028separator', 'paragraph\u2029separator', '\ud800', '\udc00',
        '😀'.repeat(501)].map(value => ['text', value]),
    ]],
  ];

  for (const [name, valid, options, invalid] of cases) {
    const issueName = name[0].toLowerCase() + name.slice(1) + 'Issues';
    const examples = [
      ...Object.keys(valid).map(key => [key, undefined]), ['surplus', true], ...invalid,
    ];
    for (const [index, [field, value]] of examples.entries()) {
      it(`${name} rejects ${field} (case ${index + 1})`, () => {
        const malformed = structuredClone(valid);
        const path = field.split('.');
        const key = path.pop();
        const parent = path.reduce((object, segment) => object[segment], malformed);
        if (value === undefined) delete parent[key];
        else parent[key] = value;
        expect(api[issueName](malformed, ...options)).toEqual([{ field, message: expect.any(String) }]);
        expect(() => api['require' + name](malformed, ...options)).toThrow(field);
      });
    }
  }

  it('reports independent violations without echoing command data', () => {
    const { backgroundIssues, requireBackground } = api;
    const malformed = { ...background, mode: 'auto', executable: '/example',
      args: ['PASSWORD=invented-secret', '--access-token'] };
    const options = { agentId };
    expect(backgroundIssues(malformed, options).map(issue => issue.field)).toEqual(['executable', 'args']);
    expect(() => requireBackground(malformed, options)).toThrow(/executable.*args/);
    expect(() => requireBackground({ ...malformed, mode: 'explicit' }, options)).toThrow(/args\.0.*args\.1/);
    expect(() => requireBackground({ ...malformed, mode: 'explicit' }, options)).not.toThrow(/invented-secret/);
  });

  it('requires an advisor key identity and omits advice text entirely for none', () => {
    expect(() => api.requireBackground(background)).toThrow(/agentId/);
    expect(api.adviceIssues({ kind: 'none', text: undefined })).toEqual([
      { field: 'text', message: expect.any(String) },
    ]);
    expect(api.requireAdvice({ ...advice, text: '😀'.repeat(500) }).text).toHaveLength(1000);
  });

  it('measures the exact serialized context in UTF-8 bytes', () => {
    const base = new TextEncoder().encode(JSON.stringify({ ...packet, latestReply: '' })).length;
    const budget = 32768 - base;
    const latestReply = '😀'.repeat(Math.floor(budget / 4)) + 'x'.repeat(budget % 4);
    const exact = { ...packet, latestReply };
    expect(api.requireContextPacket(exact)).toBe(exact);
    expect(api.contextPacketIssues({ ...exact, latestReply: latestReply + '"' })).toEqual([
      { field: 'packet', message: expect.any(String) },
    ]);
  });
});
