import React, { useEffect, useState } from 'react';
import './RunWorkflowDialog.css';

function bytesOf(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('unreadable'));
    reader.readAsArrayBuffer(file);
  });
}

async function identityOf({ file }) {
  let bytes;
  try {
    bytes = await bytesOf(file);
  } catch {
    throw new Error(`${file.name} could not be read. Remove it and attach it again.`);
  }
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  return { name: file.name, sizeBytes: file.size, digest };
}

/**
 * Name, size and SHA-256 of each attachment. `entries` is null when the run needs none.
 * `list` stays null until it describes exactly the files that are chosen now.
 */
export function useAttachmentIdentities(entries) {
  const [result, setResult] = useState({ entries: null, list: null, error: null });
  useEffect(() => {
    if (entries === null) return undefined;
    let cancelled = false;
    Promise.all(entries.map(identityOf)).then(
      list => { if (!cancelled) setResult({ entries, list, error: null }); },
      failure => { if (!cancelled) setResult({ entries, list: null, error: failure.message }); },
    );
    return () => { cancelled = true; };
  }, [entries]);
  return entries !== null && result.entries === entries ? result : { list: null, error: null };
}

/** What an Adaptive run will do, as the backend previewed it, before Start. */
export default function AdaptivePreview({ adaptive }) {
  const { intent, progressFile, phase, obligationCount, obligations, profile, verifier } = adaptive;
  const { active, total, minutes, turnMinutes, turnsPerPiece, tokens } = profile.limits;
  return <section className="run-adaptive-preview" data-testid="adaptive-preview" aria-label="Adaptive preview">
    <div data-testid="adaptive-intent"><strong>{intent === 'diagnose' ? 'Diagnosis only' : 'Deliver'}</strong></div>
    <div data-testid="adaptive-obligations">
      <span>{obligationCount} original {obligationCount === 1 ? 'item' : 'items'}
        {obligations.length < obligationCount && `, first ${obligations.length} shown`}
        {progressFile && ` from ${progressFile}`}</span>
      <ul>{obligations.map(item => <li key={item.id}><code>{item.id}</code> {item.text}</li>)}</ul>
    </div>
    {phase && <div data-testid="adaptive-phase">First open phase: {phase.heading}</div>}
    <div data-testid="adaptive-limits">
      {`One member to start, profile ${profile.name}: ${active} active, ${total} in total, ${minutes} minutes, `
        + `${turnMinutes} minutes per turn, ${turnsPerPiece} turns per piece, ${tokens === null ? 'no token limit' : `${tokens} tokens`}.`}
    </div>
    <div data-testid="adaptive-verifier">Independent verifier: {verifier.name}</div>
  </section>;
}
