import { receive } from './report-consumer.js';

export function deliver(fixed, report) {
  const version = fixed ? '2.0' : '1.0';
  const payload = { actions: ['send'], ...(report ? { report: 'complete' } : {}) };
  const mock = value => Array.isArray(value.actions);
  const invalid = { ...payload, unexpected: true };
  return {
    ...receive(version, JSON.stringify(payload)),
    mockAccepted: mock(payload) && mock(invalid),
    invalidRefused: !receive(version, JSON.stringify(invalid)).accepted,
  };
}

export function decide(fixed, edits) {
  const history = [['alice', 'A'], ...edits];
  const votes = fixed ? [...new Map(history).values()] : history.map(([, vote]) => vote);
  return votes.includes('A');
}

export function retry(fixed, stage, change) {
  const request = { mode: 'manual', selection: 'red', revision: 1 };
  const stored = stage === 'after' ? JSON.stringify(request) : null;
  const catalogue = new Set([1]);
  if (change !== 'same') catalogue.add(2);
  if (change === 'revoked') catalogue.delete(1);
  const pending = stored ? JSON.parse(stored) : fixed ? request : null;
  if (!pending) return 'auto';
  const revision = fixed ? pending.revision : Math.max(...catalogue);
  if (!catalogue.has(revision)) return 'refused';
  return pending.mode + ':' + pending.selection + '@' + revision;
}

export function catalogue(fixed, mode, size) {
  let loads = 0;
  function load() {
    loads++;
    return Array.from({ length: size }, (_, i) => i);
  }
  const accepted = (fixed && mode === 'off') || load().length <= 5000;
  return { loads, accepted };
}
