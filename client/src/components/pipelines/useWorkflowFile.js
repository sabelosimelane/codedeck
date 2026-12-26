import { useEffect, useState } from 'react';
import { composePrompt, isProgressFilePath, runInputMode, validateRunInputField } from '../../../../shared/pipeline-definitions.mjs';
import { listWorktreeMatches } from '../../utils/pipelinesApi.js';

// Keep the editor text separate from the workflow substitution. In particular, an
// absolute path must never enter a plan, dependency preview, prompt or run request.
export function useWorkflowFile({ project, host, workflow, raw, enabled, delay }) {
  const [result, setResult] = useState(null);
  const pathInput = runInputMode(workflow?.progressFile) === 'path';
  const workflowId = workflow?.id;
  const value = pathInput ? raw.trim() : raw;
  const validation = validateRunInputField(raw, { mode: pathInput ? 'path' : 'descriptive' });
  const absolute = pathInput && value.startsWith('/');
  const pairedSpec = pathInput && /(^|\/)docs\/specifications\/[^/]+-spec\.md$/.test(value);
  const resolvable = pathInput && value && !validation && (absolute || pairedSpec ||
    isProgressFilePath(value, 512) || isProgressFilePath(composePrompt(workflow.progressFile, value), 512));
  const key = enabled && resolvable ? JSON.stringify([project, host, workflowId, value]) : null;
  useEffect(() => {
    setResult(null);
    if (!key) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const { signal } = controller;
      try {
        const matches = await listWorktreeMatches({ project, host, workflowId, input: value }, { signal });
        if (!signal.aborted) setResult({ key, matches });
      } catch (failure) {
        if (!signal.aborted) setResult({ key, matches: [], error: failure.message });
      }
    }, delay);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key, project, host, workflowId, value, delay]);

  const current = key && result?.key === key ? result : null;
  const pending = Boolean(key && !current);
  const matches = current?.matches ?? [];
  const input = matches[0]?.input ?? value;
  const invalid = pathInput && value && !isProgressFilePath(composePrompt(workflow.progressFile, input), 512);
  const error = validation ?? current?.error ?? (pending ? null
    : (absolute || pairedSpec) && !matches.length ? 'No matching todo found. Check the project, file path and workflow.'
    : invalid ? 'Enter the part of the Markdown path that replaces {input} in the Progress file.' : null);
  return { input, pathInput, matches, pending, error };
}

export function workflowFileNames(file, title, path) {
  const stem = file?.split('/').at(-1).replace(/^\d{4}-\d{2}-\d{2}-\d{6}-/, '').replace(/\.md$/i, '');
  const taskTitle = stem?.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) ?? '';
  const source = title || stem || path?.split('/').slice(-2).join('-') || 'worktree';
  const slug = source.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 100).replace(/^-|-$/g, '');
  return { taskTitle, branchSuggestion: 'codex/' + (slug || 'worktree') };
}
