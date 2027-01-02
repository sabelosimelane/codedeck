import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Copy } from 'lucide-react';
import { useToast } from '../ToastContext';
import { Badge, Button, Dialog, Field, IconButton, Note, Select } from '../ui/index.jsx';
import { formatDiskSize, getWorktreeSize, listProjectWorktrees } from '../../utils/tasksApi.js';

const FALLBACK = 'Something went wrong. Please try again.';
const reasonOf = failure => (failure instanceof Error && failure.message ? failure.message : FALLBACK);
// Each size reads a whole folder; more at once would only make the disk slower for everything else.
const AT_ONCE = 3;
const MEASURING = { state: 'measuring' };

const styles = {
  quiet: { fontSize: 12, color: 'var(--text-muted)' },
  list: { display: 'flex', flexDirection: 'column', gap: 8, margin: 0, padding: 0, listStyle: 'none' },
  row: { display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 12px', border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg-elevated)' },
  head: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 },
  name: { margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', minWidth: 0, overflowWrap: 'anywhere' },
  size: { flexShrink: 0, fontSize: 13, fontVariantNumeric: 'tabular-nums', color: 'var(--text-primary)' },
  facts: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '4px 10px', fontSize: 12, color: 'var(--text-secondary)' },
  path: { display: 'flex', alignItems: 'center', gap: 6, fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)', overflowWrap: 'anywhere', userSelect: 'text' },
  failed: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, fontSize: 12, color: 'var(--danger)' },
};

const sizeText = size => `${size.complete ? '' : 'about '}${formatDiskSize(size.sizeBytes)}`;

/** How many there are and what they take together, saying what the sum leaves out. */
function summaryOf(worktrees, sizes) {
  const count = `${worktrees.length} ${worktrees.length === 1 ? 'worktree' : 'worktrees'}`;
  const known = worktrees.map(worktree => sizes[worktree.path]).filter(Boolean);
  const done = known.filter(size => size.state === 'done');
  const failed = known.filter(size => size.state === 'failed').length;
  const total = sizeText({ sizeBytes: done.reduce((sum, size) => sum + size.sizeBytes, 0), complete: done.every(size => size.complete) });
  if (known.some(size => size.state === 'measuring')) return done.length ? `${count}, ${total} so far` : count;
  if (!done.length) return count;
  return `${count}, ${total} in total${failed ? ` without ${failed} that could not be measured` : ''}`;
}

/**
 * The linked worktrees of a project's repositories and the disk space each takes. They are listed
 * at once and measured a few at a time; when all are measured the largest comes first. Everything
 * is read from the backend when the dialog opens; nothing here changes anything.
 */
export default function WorktreesDialog({ project, onClose }) {
  if (typeof project?.name !== 'string' || !project.name.trim()) throw new Error('worktrees dialog: project must have a name');
  if (typeof onClose !== 'function') throw new Error('worktrees dialog: onClose must be a function');
  const { showToast } = useToast();
  const locations = Array.isArray(project.locations) ? project.locations : [];
  const severalHosts = locations.length > 1;
  const [chosenHost, setChosenHost] = useState(project.defaultHost ?? project.host ?? 'local');
  // With one location the backend knows the host.
  const host = severalHosts ? chosenHost : undefined;
  const [worktrees, setWorktrees] = useState(null);
  const [sizes, setSizes] = useState({});
  const [failure, setFailure] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const reading = useRef(null);
  const name = project.name;

  const measure = useCallback(async (worktreePath, signal) => {
    let size;
    try { size = { state: 'done', ...await getWorktreeSize({ project: name, host, worktreePath, signal }) }; }
    catch (error) { size = { state: 'failed', message: reasonOf(error) }; }
    if (!signal.aborted) setSizes(current => ({ ...current, [worktreePath]: size }));
  }, [name, host]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    reading.current = signal;
    setWorktrees(null);
    setSizes({});
    setFailure(null);
    const read = async () => {
      let listed;
      try { listed = await listProjectWorktrees(name, { host, signal }); }
      catch (error) { if (!signal.aborted) setFailure(reasonOf(error)); return; }
      if (signal.aborted) return;
      const waiting = listed.filter(worktree => !worktree.missing).map(worktree => worktree.path);
      setSizes(Object.fromEntries(waiting.map(worktreePath => [worktreePath, MEASURING])));
      setWorktrees(listed);
      const next = async () => { while (waiting.length && !signal.aborted) await measure(waiting.shift(), signal); };
      await Promise.all(Array.from({ length: AT_ONCE }, next));
    };
    read();
    return () => controller.abort();
  }, [name, host, attempt, measure]);

  const again = (worktreePath) => {
    setSizes(current => ({ ...current, [worktreePath]: MEASURING }));
    measure(worktreePath, reading.current);
  };

  const copy = async (worktreePath) => {
    try {
      await navigator.clipboard.writeText(worktreePath);
      showToast({ type: 'success', message: 'Path copied' });
    } catch {
      // The browser refused the clipboard; the path can still be selected by hand.
      showToast({ type: 'error', message: 'The path could not be copied' });
    }
  };

  const settled = worktrees !== null && !Object.values(sizes).some(size => size.state === 'measuring');
  const bytesOf = worktree => sizes[worktree.path]?.sizeBytes ?? -1;
  // Rows keep their place while sizes come in.
  const shown = settled ? [...worktrees].sort((a, b) => bytesOf(b) - bytesOf(a)) : worktrees;

  return (
    <Dialog title={`Worktrees of ${name}`} width={680} onClose={onClose}
      subtitle="Every extra checkout Git keeps for this project, whoever made it, and the disk space it takes. The project's own checkout is not listed."
      footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
      {severalHosts && (
        <Field label="Host">
          <Select label="Host" value={chosenHost} onChange={setChosenHost}>
            {locations.map(location => <option key={location.host} value={location.host}>{location.host === 'local' ? 'local (This Mac)' : location.host} — {location.path}</option>)}
          </Select>
        </Field>
      )}
      {worktrees === null && failure === null && <span style={styles.quiet}>Reading the worktrees…</span>}
      {failure !== null && (
        <Note tone="danger" role="alert">
          <span>The worktrees could not be read: {failure}</span>
          <div><Button size="small" onClick={() => setAttempt(current => current + 1)}>Try again</Button></div>
        </Note>
      )}
      {worktrees?.length === 0 && <span style={styles.quiet}>{name} has no worktrees besides its own checkout.</span>}
      {worktrees?.length > 0 && (
        <>
          <span style={styles.quiet} role="status">{summaryOf(worktrees, sizes)}</span>
          <ul style={styles.list} aria-label={`Worktrees of ${name}`}>
            {shown.map((worktree) => {
              const size = sizes[worktree.path];
              return (
                <li key={worktree.path} style={styles.row}>
                  <div style={styles.head}>
                    <h3 style={styles.name}>{worktree.name}</h3>
                    {worktree.missing && <span style={styles.quiet}>Folder is missing</span>}
                    {size?.state === 'measuring' && <span style={styles.quiet}>Measuring…</span>}
                    {size?.state === 'done' && <span style={styles.size} title={size.complete ? undefined : 'Part of this folder could not be read'}>{sizeText(size)}</span>}
                  </div>
                  <div style={styles.facts}>
                    <Badge>{worktree.repository}</Badge>
                    {worktree.main && <Badge>Main</Badge>}
                    {worktree.locked && <Badge>Locked</Badge>}
                    <span>{worktree.branch ?? `No branch, at ${worktree.head.slice(0, 7)}`}</span>
                    {worktree.task !== null && <span>{`Task: ${worktree.task.title}`}</span>}
                  </div>
                  <div style={styles.path}>
                    <span>{worktree.path}</span>
                    <IconButton title="Copy path" aria-label={`Copy path of ${worktree.name}`} onClick={() => copy(worktree.path)}><Copy size={12} aria-hidden /></IconButton>
                  </div>
                  {size?.state === 'failed' && (
                    <div style={styles.failed}>
                      <span>{size.message}</span>
                      <Button size="small" aria-label={`Measure ${worktree.name} again`} onClick={() => again(worktree.path)}>Measure again</Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Dialog>
  );
}
