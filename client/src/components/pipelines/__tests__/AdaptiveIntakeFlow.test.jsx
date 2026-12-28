// The Run workflow dialog over the real routes, stores, Git and SQLite of the adaptive intake stage.
// What it showed before Start is compared with the run that was stored.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import RunWorkflowDialog from '../RunWorkflowDialog';
import { startRun } from '../../../utils/pipelinesApi';
import { ToastProvider } from '../../ToastContext';

const WAIT = { timeout: 15000 };
// Crews are not what this journey proves: the dialog reads them as switched off.
const NO_ASSIGNMENT = { enabled: false, revision: null, providers: [{ id: 'claude', efforts: [] }], profiles: {}, example: {} };
// The stage runs in Node by itself: in jsdom, Vite rewrites the server modules' `new URL(…, import.meta.url)`
// to web addresses. Vitest runs from client/, so the helper is found from there.
const STAGE = pathToFileURL(path.resolve(process.cwd(), '../server/__tests__/helpers/adaptive-intake-journey.js')).href;
const HOST = `
  import { TODO, close, startStage } from ${JSON.stringify(STAGE)};
  const stage = await startStage();
  process.on('message', async message => {
    if (message === 'runs') process.send(stage.runStore.list());
    if (message === 'close') { await close(stage); process.disconnect(); }
  });
  process.send({ TODO, url: stage.url, repo: stage.repo, adaptive: { id: stage.adaptive.id }, legacy: { id: stage.legacy.id } });
`;
const answer = child => new Promise((resolve, reject) => {
  const gone = code => reject(new Error(`The stage process ended with ${code}`));
  child.once('exit', gone);
  child.once('message', message => { child.off('exit', gone); resolve(message); });
});

async function startStage() {
  const child = spawn(process.execPath, ['--input-type=module', '-e', HOST], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const facts = await answer(child);
  return { ...facts, child, runs: () => { const reply = answer(child); child.send('runs'); return reply; } };
}

async function close(stage) {
  const ended = new Promise(resolve => stage.child.once('exit', resolve));
  stage.child.send('close');
  await ended;
}

const PROJECT = 'Demo';
const realFetch = globalThis.fetch;
let stage;

/** The browser's fetch, with the headers of a page of the same origin. jsdom's AbortSignal is not Node's, so an abort is raced. */
async function forward(url, { signal, headers, ...options } = {}) {
  if (url === '/api/crew-settings') return { ok: true, status: 200, json: async () => NO_ASSIGNMENT };
  signal?.throwIfAborted();
  const aborted = new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
  const sent = realFetch(new URL(url, stage.url), { ...options, headers: { ...headers, origin: stage.url, 'sec-fetch-site': 'same-origin' } });
  return Promise.race([sent, aborted]);
}

beforeEach(async () => {
  stage = await startStage();
  vi.stubGlobal('fetch', vi.fn(forward));
});
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await close(stage);
});

const picker = () => screen.getByRole('combobox', { name: 'Workflow' });
const startButton = () => screen.getByRole('button', { name: 'Start' });
const ready = () => waitFor(() => expect(startButton().disabled).toBe(false), WAIT);
const describeWork = value => fireEvent.change(screen.getByLabelText('Input'), { target: { value } });
const attach = (name, text) => fireEvent.change(screen.getByLabelText('Attach files', { selector: 'input' }),
  { target: { files: [new File([text], name)] } });

async function open(workflowId) {
  const onClose = vi.fn();
  render(<ToastProvider><RunWorkflowDialog projectName={PROJECT} planDelay={0} onClose={onClose} onStart={run => startRun({ ...run, project: PROJECT })} /></ToastProvider>);
  await waitFor(() => expect(picker()).toBeTruthy(), WAIT);
  expect(picker().value).not.toBe(stage.adaptive.id);
  if (workflowId) fireEvent.change(picker(), { target: { value: workflowId } });
  return onClose;
}
const shownItems = () => within(screen.getByTestId('adaptive-obligations')).getAllByRole('listitem').map(item => item.textContent);

describe('starting each request type from the dialog', { timeout: 60000 }, () => {
  it.each([
    ['a button change', () => 'Change the Save button label to Store', 'deliver', 'Deliver', 1],
    ['a diagnosis', () => 'Investigate why the export fails', 'diagnose', 'Diagnosis only', 1],
    ['a list with a repeated report', () => '- Export fails\n- Export fails\n- The title wraps', 'deliver', 'Deliver', 3],
    ['a todo of two phases', () => stage.TODO, 'deliver', 'Deliver', null],
  ])('shows and stores %s', async (_title, input, intent, words, count) => {
    const onClose = await open(stage.adaptive.id);
    describeWork(input());
    await ready();
    expect(screen.getByTestId('adaptive-intent').textContent).toBe(words);
    const shown = shownItems();
    if (count !== null) expect(shown).toHaveLength(count);
    if (input() === stage.TODO) expect(screen.getByTestId('adaptive-phase').textContent).toMatch(/Phase 1/);
    else expect(screen.queryByTestId('adaptive-phase')).toBeNull();
    const limits = screen.getByTestId('adaptive-limits').textContent;
    expect(screen.getByTestId('adaptive-verifier').textContent).toMatch(/Independent verifier: \S/);
    expect(await stage.runs()).toEqual([]);

    fireEvent.click(startButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled(), WAIT);
    const runs = await stage.runs();
    expect(runs).toHaveLength(1);
    const { adaptive } = runs[0].definition;
    expect(adaptive.intent).toBe(intent);
    expect(adaptive.obligations.map(item => `${item.id} ${item.text}`)).toEqual(shown);
    expect(limits).toContain(`${adaptive.profile.limits.active} active, ${adaptive.profile.limits.total} in total`);
  });

  it('asks for a new preview when an attachment is replaced, and creates no run', async () => {
    await open(stage.adaptive.id);
    describeWork('Change the Save button label to Store');
    attach('report.md', '- first');
    await waitFor(() => expect(startButton().disabled).toBe(false), WAIT);
    fireEvent.click(screen.getByRole('button', { name: 'Remove report.md' }));
    attach('report.md', '- second');
    expect(startButton().disabled).toBe(true);
    await ready();
    expect(await stage.runs()).toEqual([]);
  });

  // A real capability failure: a diagnosis in Main while Main has uncommitted changes.
  it('says why the run cannot start, and creates no run', async () => {
    writeFileSync(path.join(stage.repo, 'uncommitted.txt'), 'work in progress');
    await open(stage.adaptive.id);
    fireEvent.click(await screen.findByRole('radio', { name: 'Main' }, WAIT));
    describeWork('Investigate why the export fails');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('without uncommitted changes'), WAIT);
    expect(startButton().disabled).toBe(true);
    expect(screen.queryByTestId('adaptive-preview')).toBeNull();
    expect(await stage.runs()).toEqual([]);
  });

  it('starts an ordinary workflow as before', async () => {
    const onClose = await open(stage.legacy.id);
    describeWork('Change the Save button label to Store');
    await ready();
    expect(screen.queryByTestId('adaptive-preview')).toBeNull();
    fireEvent.click(startButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled(), WAIT);
    const [run] = await stage.runs();
    expect(run.definition.adaptive).toBeUndefined();
  });
});
