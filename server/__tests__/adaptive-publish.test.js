import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { ADAPTIVE_TEMPLATE, isAdaptiveWorkflow } from '../../shared/adaptive-workflow.mjs';
import { WORKFLOW_TEMPLATES } from '../../shared/workflow-templates.mjs';
import { ADAPTIVE_RELEASE_PROOF, adaptiveSafeguards, builtinOffer } from '../pipelines/adaptive-definition.js';
import { REQUIRED_ADAPTIVE_SAFEGUARDS } from '../pipelines/adaptive-readiness.js';
import { seedBuiltInWorkflows } from '../pipelines/workflow-seed.js';
import { createWorkflowStore } from '../pipelines/workflow-store.js';
import { close, preview, restart, runSteps, start, startStage } from './helpers/adaptive-intake-journey.js';

const BUILTINS = '/api/pipelines/builtin-workflows';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const INPUT = 'Move Save beside Cancel.';
const ordinary = WORKFLOW_TEMPLATES.map(({ id }) => id);
const proved = (patch = {}) => ({ ...Object.fromEntries(REQUIRED_ADAPTIVE_SAFEGUARDS.map(name => [name, true])), ...patch });

const cleanup = [];
afterEach(async () => { for (const undo of cleanup.splice(0)) await undo(); });

async function open(safeguards) {
  const stage = await startStage({ installAdaptive: false, adaptiveSafeguards: safeguards });
  cleanup.push(() => close(stage));
  return stage;
}
const list = async stage => {
  const response = await request(stage.url).get(BUILTINS).query({ size: 100 });
  expect(response.status).toBe(200);
  return response.body.data;
};
const offered = async stage => (await list(stage)).find(row => row.id === ADAPTIVE_TEMPLATE.id) ?? null;
const act = (stage, action) => request(stage.url).post(`${BUILTINS}/${ADAPTIVE_TEMPLATE.id}/${action}`);

async function add(stage) {
  const added = await act(stage, 'additions');
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  stage.adaptive = added.body;
  return added.body;
}

async function launch(stage) {
  const review = await preview(stage, INPUT);
  expect(review.status, JSON.stringify(review.body)).toBe(200);
  const started = await start(stage, INPUT, { review: review.body });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  return started.body.id;
}

describe('the gate before the picker', () => {
  it.each(REQUIRED_ADAPTIVE_SAFEGUARDS)('withholds the workflow and names %s when only that is missing', name => {
    const offer = builtinOffer(proved({ [name]: false }));
    expect(offer.missing).toEqual([name]);
    expect(offer.templates.map(({ id }) => id)).toEqual(ordinary);
  });

  it('adds it after the ordinary templates once every safeguard is proved', () => {
    expect(builtinOffer(proved())).toEqual({ templates: [...WORKFLOW_TEMPLATES, ADAPTIVE_TEMPLATE], missing: [] });
  });

  it('refuses to add or dismiss it while safeguards are missing, naming each, and saves nothing', async () => {
    const stage = await open(proved({ independentVerifier: false, localReleaseEvidence: undefined }));
    const before = stage.workflowStore.list();
    expect(await offered(stage)).toBeNull();
    for (const action of ['additions', 'dismissals']) {
      const refused = await act(stage, action);
      expect(refused.status).toBe(409);
      expect(refused.body.detail).toContain('independentVerifier, localReleaseEvidence');
    }
    expect(stage.workflowStore.list()).toEqual(before);
    expect(stage.workflowStore.builtinDismissals()).toEqual([]);
  });
});

describe('this release', () => {
  // Withdrawing is one deliberate change: set a proof in ADAPTIVE_RELEASE_PROOF back to null
  // and turn this expectation into the safeguard that is missing.
  it('is offered as new, not saved, because every safeguard names its proof', async () => {
    expect(builtinOffer().missing).toEqual([]);
    const stage = await open(null);
    expect((await list(stage)).map(({ id }) => id).sort()).toEqual([...ordinary, ADAPTIVE_TEMPLATE.id].sort());
    expect(await offered(stage)).toMatchObject({ status: 'new', workflowId: null });
    expect(stage.workflowStore.list().some(isAdaptiveWorkflow)).toBe(false);
  });

  it('states a proof in this repository for every safeguard it claims', () => {
    expect(Object.keys(ADAPTIVE_RELEASE_PROOF)).toEqual([...REQUIRED_ADAPTIVE_SAFEGUARDS]);
    for (const [name, proof] of Object.entries(ADAPTIVE_RELEASE_PROOF)) {
      expect(adaptiveSafeguards()[name]).toBe(proof !== null);
      if (proof !== null) expect(existsSync(path.join(ROOT, proof)), `${name}: ${proof}`).toBe(true);
    }
  });
});

describe('when it is offered', () => {
  it('is new, not saved, until the owner adds it, and leaves every saved workflow as it was', async () => {
    const stage = await open(proved());
    const before = stage.workflowStore.list();
    expect(before.some(isAdaptiveWorkflow)).toBe(false);
    expect(await offered(stage)).toMatchObject({ status: 'new', workflowId: null, version: ADAPTIVE_TEMPLATE.version });

    const added = await add(stage);
    expect(added).toMatchObject({ name: ADAPTIVE_TEMPLATE.name, source: { kind: 'builtin', id: ADAPTIVE_TEMPLATE.id, shipped: true, updateAvailable: false } });
    expect(isAdaptiveWorkflow(stage.workflowStore.get(added.id))).toBe(true);
    expect(await offered(stage)).toMatchObject({ status: 'linked', workflowId: added.id });
    expect(stage.workflowStore.list().filter(({ id }) => id !== added.id)).toEqual(before);
    expect((await act(stage, 'additions')).status).toBe(409);
  });

  it('can be dismissed by the owner and added later', async () => {
    const stage = await open(proved());
    expect((await act(stage, 'dismissals')).status).toBe(204);
    expect(await offered(stage)).toMatchObject({ status: 'dismissed' });
    await add(stage);
    expect(stage.workflowStore.builtinDismissals()).toEqual([]);
  });

  it('is never seeded, linked by name or updated at startup', () => {
    const db = new Database(':memory:');
    cleanup.push(() => db.close());
    const workflows = createWorkflowStore(db);
    expect(seedBuiltInWorkflows({ db, workflows }).seeded).toEqual(WORKFLOW_TEMPLATES.map(({ name }) => name));
    const { id: _id, version: _version, ...own } = ADAPTIVE_TEMPLATE;
    const local = workflows.create({ ...own, nodes: own.nodes.map(node => ({ ...node, repeat: { ...node.repeat } })) });
    workflows.linkBuiltinSources();
    workflows.applyBuiltinUpdates();
    expect(workflows.get(local.id)).toEqual(local);
    expect(workflows.list().some(isAdaptiveWorkflow)).toBe(false);
  });
});

describe('when it is taken from the list again', () => {
  it('keeps the saved workflow, and a run already working finishes under the block it pinned', async () => {
    const stage = await open(proved());
    const added = await add(stage);
    const runId = await launch(stage);
    const pinned = stage.runStore.get(runId).definition;
    expect(pinned.adaptive.obligations).toMatchObject([{ id: 'R1', text: INPUT }]);
    const saved = stage.workflowStore.get(added.id);
    let withdrawn = null;

    const final = await runSteps(stage, runId, [
      async ({ run }) => {
        // The router reads the attestation on each request, so this withdraws it from a live run.
        stage.adaptiveSafeguards.independentVerifier = false;
        withdrawn = await offered(stage);
        await writeFile(path.join(run.worktreePath, 'buttons.txt'), 'Cancel Save\n');
      },
      async ({ prove }) => prove('R1', 'Cancel is immediately followed by Save'),
    ]);

    expect(withdrawn).toBeNull();
    expect(final.status, final.error ?? final.signalRefusal?.reason).toBe('complete');
    expect(final.definition).toEqual(pinned);
    expect(stage.workflowStore.get(added.id)).toEqual(saved);
    await restart(stage);
    expect(stage.workflowStore.get(added.id)).toEqual(saved);
    expect(stage.runStore.get(runId)).toMatchObject({ status: 'complete', definition: pinned });
    const view = await request(stage.url).get(`/api/pipelines/workflows/${added.id}`);
    expect(view.body.source).toMatchObject({ id: ADAPTIVE_TEMPLATE.id, shipped: false, updateAvailable: false });
  });
});
