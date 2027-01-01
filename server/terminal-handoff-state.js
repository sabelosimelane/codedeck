import { redactReviewText } from './cli-naming-client.js';

export const safeLine = (value, limit) => typeof value === 'string' && value.trim().length > 0
  && value.length <= limit && !/[\x00-\x1f\x7f-\x9f]/.test(value);

// Corrective prompts are new submissions in the same pass, not new Test attempts.
// A changing list of errors must not keep a broken agent busy indefinitely.
export const MAX_HANDOFF_PROMPTS = 12;
export const MAX_UNCHANGED_PROMPTS = 2;
function validateRecovery(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)
    || Object.keys(state).some(key => !['count','repeats','stage','reason','digest'].includes(key)))
    throw new Error('Workflow handoffRecovery must contain only count, repeats, stage, reason and digest.');
  if (!Number.isInteger(state.count) || state.count < 1 || state.count > MAX_HANDOFF_PROMPTS)
    throw new Error('Workflow handoffRecovery.count is out of range.');
  if (!Number.isInteger(state.repeats) || state.repeats < 1 || state.repeats > Math.min(state.count, MAX_UNCHANGED_PROMPTS))
    throw new Error('Workflow handoffRecovery.repeats is out of range.');
  if (typeof state.digest !== 'string' || !/^[0-9a-f]{64}$/.test(state.digest))
    throw new Error('Workflow handoffRecovery.digest must be a SHA-256 hex string.');
  if (!safeLine(state.stage, 128)) throw new Error('Workflow handoffRecovery.stage is invalid.');
  if (!safeLine(state.reason, 2000) || redactReviewText(state.reason) !== state.reason)
    throw new Error('Workflow handoffRecovery.reason must be sanitized.');
}

// Both DB hydration and terminal reattachment must check the extended state.
// A pre-upgrade workflow has neither of these fields.
export function validateHandoffState(saved) {
  const invalid = field => {
    throw Object.assign(new Error(`Workflow ${field} is invalid for this pass.`), { field });
  };
  for (const field of ['askedForInput', 'workObserved']) {
    if (Object.hasOwn(saved, field) && typeof saved[field] !== 'boolean') invalid(field);
  }
  if (Object.hasOwn(saved, 'promptSubmitted') && saved.promptSubmitted !== true) invalid('promptSubmitted');
  if (Object.hasOwn(saved, 'quotaWake') && (saved.phase !== 'waiting'
    || !Number.isSafeInteger(saved.quotaWake) || saved.quotaWake < 1)) invalid('quotaWake');
  if (Object.hasOwn(saved, 'handoffDeadline') && saved.handoffDeadline !== null
    && (!Number.isSafeInteger(saved.handoffDeadline) || saved.handoffDeadline < 0 || !saved.workObserved)) invalid('handoffDeadline');
  // A restored screen can only complete work for identifiers actually issued
  // to the active pass. A reset between passes has no current identifier.
  const isIdentifier = id => typeof id === 'string' && /^[\w-]+$/.test(id);
  if (saved.identifier !== null && !isIdentifier(saved.identifier)) invalid('identifier');
  for (const field of ['passIdentifiers', 'issuedIdentifiers']) {
    if (!Array.isArray(saved[field]) || !saved[field].every(isIdentifier)) invalid(field);
  }
  const issued = new Set(saved.issuedIdentifiers);
  if (!saved.passIdentifiers.every(id => issued.has(id))) invalid('passIdentifiers');
  if (saved.phase === 'waiting' && !saved.passIdentifiers.includes(saved.identifier)) invalid('identifier');
  const accepted = saved.acceptedSignal;
  if (Object.hasOwn(saved, 'acceptedSignal') && (!accepted || !saved.passIdentifiers.includes(accepted.id)
    || !['CONTINUE', 'COMPLETE', 'NEEDS_INPUT'].includes(accepted.signal)
    || saved.phase !== 'waiting')) invalid('acceptedSignal');
  if (Object.hasOwn(saved, 'handoffRecovery')) validateRecovery(saved.handoffRecovery);
  if (Object.hasOwn(saved, 'pendingIdentifier')) {
    const id = saved.pendingIdentifier;
    if (saved.status !== 'needs_input' || typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-z]+$/.test(id)
      || !saved.issuedIdentifiers.includes(id) || saved.passIdentifiers.includes(id))
      throw Object.assign(new Error('pendingIdentifier must be an issued identifier reserved for the owner answer.'), {field:'pendingIdentifier'});
  }
}
