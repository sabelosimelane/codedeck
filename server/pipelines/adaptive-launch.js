/**
 * What an Adaptive start is bound to: the intent and the original items of the request, the todo it
 * names, the attachments, the developer's profile and the verifier. The preview shows it, its digest
 * covers it, and the run pins it.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ADAPTIVE_POLICY, DECISIONS_POLICY, obligationsFile } from '../../shared/adaptive-workflow.mjs';
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT, isSafeAttachmentName } from '../../shared/workflow-attachments.mjs';
import { openPhase, progressFileOf, readObligations, requestedPhases, requestIntent, toRequirements } from './adaptive-intake.js';
import { createSafeDocReader } from './safe-doc-reader.js';

const DIGEST = /^[a-f0-9]{64}$/;
const TEXT_FILE = /\.(?:md|txt)$/i;
const TEXT_MAX_BYTES = 1024 * 1024;
// A quality snapshot holds at most 512 KiB; the rest of it needs room as well.
const PINNED_MAX_BYTES = 192 * 1024;
const SHOWN = 50;

const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const refuse = (field, message) => { throw Object.assign(new Error(message), { status: 400, field }); };

/** The objective every Adaptive run is measured under when its start names none. */
export const defaultObjective = () => ({ version: 'objective-v1', continuesRunId: null });

/** Field errors of the attachment identities a preview is asked with. */
export function attachmentErrors(value) {
  if (!Array.isArray(value) || value.length > ATTACHMENT_MAX_COUNT) {
    return [{ field: 'attachments', message: `Use a list of up to ${ATTACHMENT_MAX_COUNT} files` }];
  }
  const errors = [];
  value.forEach((entry, index) => {
    const at = `attachments[${index}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push({ field: at, message: 'Expected name, sizeBytes and digest' });
      return;
    }
    for (const key of Object.keys(entry)) if (!['name', 'sizeBytes', 'digest'].includes(key)) errors.push({ field: `${at}.${key}`, message: 'Unknown field' });
    if (!isSafeAttachmentName(entry.name)) errors.push({ field: `${at}.name`, message: 'Use a file name without folders or control characters' });
    if (!Number.isInteger(entry.sizeBytes) || entry.sizeBytes < 0 || entry.sizeBytes > ATTACHMENT_MAX_BYTES) errors.push({ field: `${at}.sizeBytes`, message: 'Use the size in bytes, up to 20 MiB' });
    if (typeof entry.digest !== 'string' || !DIGEST.test(entry.digest)) errors.push({ field: `${at}.digest`, message: 'Use the SHA-256 of the file as 64 lowercase hex characters' });
  });
  return errors;
}

/** What the request's own text says; nothing is read from disk. */
export function readRequest(input) {
  const { intent, reason } = requestIntent(input);
  return { intent, reason, progressFile: progressFileOf(input) };
}

/** The text of the attached Markdown and text files, whose bytes the preview's digest already covers. */
export async function readAttachedText(files) {
  const texts = [];
  for (const { name, sizeBytes, digest, stagingPath } of files) {
    if (!TEXT_FILE.test(name)) continue;
    if (sizeBytes > TEXT_MAX_BYTES) refuse('files', `${name} is too large to read its items. Attach a text file of at most 1 MiB.`);
    const bytes = await readFile(stagingPath);
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw Object.assign(new Error(`${name} changed while it was read. Start again.`), { status: 409 });
    const text = bytes.toString('utf8');
    if (text.includes('\0') || text.includes('\ufffd')) refuse('files', `${name} is not UTF-8 text, so its items cannot be read.`);
    texts.push({ name, digest, text });
  }
  return texts;
}

/**
 * `reviewed` is what the digest covers; `pinned` also holds the items found in attached files, which
 * only a start can read.
 */
export async function bindRequest({ input, request, roots, host, fs, attachments, attachedText, profile, verifier }) {
  const { intent, reason, progressFile } = request;
  let progressText = null;
  if (progressFile !== null) {
    try {
      ({ text: progressText } = await createSafeDocReader({ roots, host, fs, label: 'requirement', allowedExtRe: /\.md$/i })(progressFile));
    } catch (error) {
      // The request named this file, so what is wrong with it is said at the request.
      if (error.status === 400) error.field = 'input';
      throw error;
    }
  }
  const phases = requestedPhases({ input, progressFile, progressText });
  const from = texts => {
    try {
      return readObligations({ input, progressFile, progressText, attachments: texts, phases });
    } catch (error) {
      // The owner typed the request, not the text of the todo it names.
      error.errors = error.errors?.map(item => (item.field === 'progressText' ? { ...item, field: 'input' } : item));
      throw error;
    }
  };
  const obligations = from([]);
  const pinned = attachedText.length ? from(attachedText) : obligations;
  if (Buffer.byteLength(JSON.stringify(pinned)) > PINNED_MAX_BYTES) refuse('input', 'This request holds too many items for one run. Split it into several requests.');
  return {
    reviewed: {
      policy: ADAPTIVE_POLICY,
      intent,
      reason,
      progressFile,
      phase: progressText === null ? null : openPhase(progressText, phases),
      ...(phases && { phases }),
      obligations,
      attachments: attachments.map(({ name, sizeBytes, digest }) => ({ name, sizeBytes, digest })).sort(byName),
      profile,
      verifier,
    },
    pinned,
  };
}

/**
 * The original items beside the documents' own requirements: none of them twice, and no ID twice.
 * What the todo says for a phase the request left out is not asked for.
 */
export function withObligations({ requirements, coverage }, obligations, { progressFile = null, phases = null } = {}) {
  const leftOut = ({ source, phase }) => phases !== null && source.path === progressFile && phase !== null && !phases.includes(phase);
  const lines = new Set(obligations.map(({ source }) => `${source.path}\n${source.line}`));
  const used = new Set(obligations.map(({ id }) => id));
  const others = requirements.filter(({ source }) => source.path !== 'request' && !lines.has(`${source.path}\n${source.line}`))
    .filter(item => !leftOut(item)).map(item => {
    let id = item.id;
    for (let number = 2; used.has(id); number += 1) id = `${item.id}#${number}`;
    used.add(id);
    return id === item.id ? item : { ...item, id };
  });
  return {
    requirements: [...toRequirements(obligations), ...others],
    coverage: coverage.status === 'missing' ? { status: 'complete', reason: null, missingSources: [] } : coverage,
  };
}

/** The block a run's definition keeps (its steps and Resume read nothing else). */
export function pinnedBlock({ adaptive, obligations }) {
  const { intent, progressFile, phases, profile: { name, revision, limits } } = adaptive;
  const text = obligationsFile({ intent, progressFile, phases, obligations, decisions: DECISIONS_POLICY });
  return {
    policy: ADAPTIVE_POLICY, intent, ...(phases && { phases }), obligations, obligationsDigest: createHash('sha256').update(text).digest('hex'),
    profile: { name, revision, limits }, decisions: DECISIONS_POLICY,
  };
}

/** What the preview answers. */
export function previewView({ policy, intent, progressFile, phase, obligations, attachments, profile, verifier }) {
  return {
    policy, intent, progressFile, phase,
    obligationCount: obligations.length,
    obligations: obligations.slice(0, SHOWN).map(({ id, text, phase: number }) => ({ id, text, phase: number })),
    attachments,
    profile: { name: profile.name, limits: profile.limits },
    verifier: { name: verifier.name },
  };
}
