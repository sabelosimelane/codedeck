import React, { useState } from 'react';
import { Button, Dialog } from '../ui/index.jsx';
import { namedIgnored } from './ignoredFiles.js';

/** Close the task while letting the owner decide what happens to its unique ignored files. */
export default function CloseTaskDialog({ title, confirmLabel, entries, tone = 'primary', onConfirm, onCancel, children }) {
  const [busy, setBusy] = useState(false);
  const ignored = entries.filter(entry => entry.ignoredAtRiskCount > 0);
  const choices = ignored.filter(entry => !entry.keepsCheckoutOnClose);
  const retainedCheckouts = entries.filter(entry => entry.keepsCheckoutOnClose);
  const confirm = async (options) => {
    setBusy(true);
    try { await onConfirm(options); } finally { setBusy(false); }
  };
  return (
    <Dialog title={title} onClose={onCancel} busy={busy} width={520}
      footer={<>
        <Button onClick={onCancel} disabled={busy}>Cancel</Button>
        {choices.length > 0 && retainedCheckouts.length === 0 && <Button variant="danger" onClick={() => confirm({ deleteIgnored: true })} disabled={busy}>Delete files and close</Button>}
        <Button variant={choices.length > 0 ? 'primary' : tone} onClick={() => confirm(choices.length > 0 ? { preserveIgnored: true } : undefined)} disabled={busy} autoFocus>
          {choices.length > 0 ? 'Keep files and close' : confirmLabel}
        </Button>
      </>}>
      <div className="ui-field-hint" style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        <p>{children}</p>
        {entries.some(entry => !entry.keepsCheckoutOnClose && entry.ignoredAtRiskCount === 0) && <p>Copies without unique ignored files are removed.</p>}
        {ignored.length > 0 && <p>Files Git ignores that exist only in these copies: {ignored.map(entry => entry.repository ? `${entry.repository}: ${namedIgnored(entry)}` : namedIgnored(entry)).join('; ')}.</p>}
        {choices.length > 0 && <p>Keep files and close leaves their folders on disk.</p>}
        {choices.length > 0 && retainedCheckouts.length === 0 && <p>Delete files and close permanently removes the listed files and their folders.</p>}
        {choices.map(entry => <div key={entry.worktreePath} style={{ overflowWrap: 'anywhere' }}>{entry.worktreePath}</div>)}
        {retainedCheckouts.length > 0 && <p>These merged copies are checked out on their base branch and will remain on disk:</p>}
        {retainedCheckouts.map(entry => <div key={entry.worktreePath} style={{ overflowWrap: 'anywhere' }}>{entry.worktreePath}</div>)}
      </div>
    </Dialog>
  );
}
