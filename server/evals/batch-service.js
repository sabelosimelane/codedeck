import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AGENT_PRESETS, buildLaunchCommand, parseLaunchCommand } from '../../shared/agent-presets.mjs';
import { validateManifest } from '../../shared/eval-cases.mjs';
import { caseResult, deriveQualification, estimatedAgentSeconds, isWorkingBatch, isWorkingEvalRun } from '../../shared/eval-results.mjs';
import { isUuid } from '../../shared/pipeline-definitions.mjs';

const roleName = (value) => typeof value === 'string' && value.trim() === value
  && value.length >= 1 && value.length <= 32 && !/[\x00-\x1f\x7f-\x9f<>]/.test(value);
const effortName = (value) => value === null || (typeof value === 'string' && /^[a-z]{1,16}$/.test(value));
const offered = (preset, effort) => effort === null
  || AGENT_PRESETS.some((entry) => entry.id === preset.provider && entry.efforts.includes(effort));

function refusal(status, message, errors) {
  return Object.assign(new Error(message), { status, errors });
}

function validateBatchRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw refusal(400, 'Use an object with agentId, effort and roles.', [{ field: 'body', message: 'Expected an object' }]);
  }
  const errors = Object.keys(body).filter((field) => !['agentId', 'effort', 'roles'].includes(field))
    .map((field) => ({ field, message: 'Unknown field' }));
  if (!isUuid(body.agentId)) errors.push({ field: 'agentId', message: 'Use a saved agent UUID' });
  if (!effortName(body.effort)) errors.push({ field: 'effort', message: 'Use an offered effort or null for the CLI default' });
  if (!Array.isArray(body.roles) || body.roles.length < 1 || body.roles.length > 8) {
    errors.push({ field: 'roles', message: 'Choose 1–8 distinct roles' });
  } else {
    const seen = new Set();
    for (const [index, role] of body.roles.entries()) {
      if (!roleName(role) || seen.has(role.toLowerCase())) {
        errors.push({ field: `roles[${index}]`, message: 'Use a distinct role name of 1–32 characters' });
      } else {
        seen.add(role.toLowerCase());
      }
    }
  }
  if (errors.length) throw refusal(400, 'One or more fields failed validation.', errors);
}

const matchingKey = (batch, role, agentId, effort) => batch.role === role && batch.agentId === agentId
  && batch.profile.effort === effort;
const customReason = 'Cannot be evaluated: custom command';

function reasonFor(preset, readyCases, working, effort) {
  if (!preset) return customReason;
  if (readyCases < 3) return 'Choose at least three ready cases for this role.';
  if (working) return 'Already evaluating this role, agent and effort.';
  if (!offered(preset, effort)) return 'This effort is no longer offered by the agent’s provider.';
  return null;
}

/**
 * Copies one ready case's stored files into the batch. `fs.cpSync` aborts the whole
 * process when a source folder cannot be read (a C++ exception, not a JS error), so the
 * copy is done here where a permission fault is a thrown error the caller can roll back.
 */
function copyCaseFolder(source, destination) {
  const entry = statSync(source, { throwIfNoEntry: false });
  if (entry === undefined) return;
  if (!entry.isDirectory()) throw new Error(`eval case files ${source} are not a directory`);
  mkdirSync(destination, { recursive: true });
  for (const child of readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, child.name);
    const to = path.join(destination, child.name);
    if (child.isDirectory()) copyCaseFolder(from, to);
    else if (child.isFile()) copyFileSync(from, to);
    else throw new Error(`eval case file ${from} is not a file or directory`);
  }
}

function writeSnapshot(directory, agent, cases, casesRoot) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const snapshot = {
    agent: { id: agent.id, name: agent.name, launchCommand: agent.launchCommand, resetCommand: agent.resetCommand },
    cases: cases.map(({ id, name, project, repository, manifest }) => ({ id, name, project, repository, manifest })),
  };
  writeFileSync(path.join(directory, 'batch.json'), JSON.stringify(snapshot), { mode: 0o600 });
  for (const row of cases) {
    const source = path.join(casesRoot, row.id);
    // Keep the case in the batch so its missing files are reported as case_unreadable.
    if (statSync(source, { throwIfNoEntry: false }) === undefined) continue;
    copyCaseFolder(source, path.join(directory, 'cases', row.id));
  }
}

export function createEvalBatchService({ caseStore, runStore, agentStore, casesRoot, workRoot, onQueued = () => {}, stopActive = async () => {} }) {
  const directoryFor = (batchId) => path.join(workRoot, 'batches', batchId);
  const snapshotFor = (batch) => {
    const snapshot = JSON.parse(readFileSync(path.join(directoryFor(batch.id), 'batch.json'), 'utf8'));
    const requireField = (ok, field) => {
      if (!ok) throw new Error(`eval batch ${batch.id} snapshot field ${field} is invalid`);
    };
    requireField(snapshot?.agent?.id === batch.agentId, 'agent.id');
    for (const key of ['name', 'launchCommand', 'resetCommand']) {
      requireField(typeof snapshot.agent[key] === 'string' && snapshot.agent[key].length > 0, `agent.${key}`);
    }
    requireField(Array.isArray(snapshot.cases) && snapshot.cases.length === batch.cases.length, 'cases');
    for (const [index, entry] of batch.cases.entries()) {
      const row = snapshot.cases[index];
      requireField(row?.id === entry.caseId, `cases[${index}].id`);
      for (const field of ['name', 'project', 'repository']) {
        requireField(typeof row[field] === 'string' && row[field].length > 0, `cases[${index}].${field}`);
      }
      requireField(Number.isInteger(row.manifest?.referenceSec) && row.manifest.referenceSec >= 1
        && row.manifest.referenceSec <= 86400, `cases[${index}].manifest.referenceSec`);
    }
    return snapshot;
  };

  const view = (batch) => {
    const snapshot = snapshotFor(batch);
    const runs = runStore.listRuns({ batchId: batch.id });
    return {
      id: batch.id, role: batch.role, agentId: batch.agentId, agentName: snapshot.agent.name,
      agentRevision: batch.agentRevision, profile: batch.profile, state: batch.state, runsPerCase: batch.runsPerCase,
      estimatedSec: estimatedAgentSeconds(snapshot.cases),
      cases: batch.cases.map(({ caseId, revision }, index) => ({
        caseId, revision, name: snapshot.cases[index].name,
        ...caseResult(runs.filter((run) => run.caseId === caseId), batch.state),
      })),
      createdAt: batch.createdAt, finishedAt: batch.finishedAt,
    };
  };

  return {
    view,
    list: runStore.listBatches,
    get: runStore.getBatch,

    start(body) {
      validateBatchRequest(body);
      const folders = [];
      let created;
      try {
        created = runStore.atomic(() => {
          const { agentId, roles, effort } = body;
          const agent = agentStore.get(agentId);
          if (!agent) throw refusal(404, 'Saved agent not found.');
          const preset = parseLaunchCommand(agent.launchCommand);
          if (preset && !offered(preset, effort)) {
            throw refusal(400, 'Choose an effort the provider offers.', [{ field: 'effort', message: 'Use an offered effort or null for the CLI default' }]);
          }
          const existing = runStore.listBatches().filter(isWorkingBatch);
          const ready = caseStore.list().filter((entry) => entry.state === 'ready');
          const casesByRole = roles.map((role) => ready.filter((entry) => entry.role === role));
          const errors = roles.flatMap((role, index) => {
            const reason = reasonFor(preset, casesByRole[index].length,
              existing.some((batch) => matchingKey(batch, role, agentId, effort)), effort);
            return reason === null ? [] : [{ field: `roles[${index}]`, message: reason }];
          });
          if (errors.length) throw refusal(409, errors.map(({ message }) => message).join(' '), errors);
          const { command, errors: launchErrors } = buildLaunchCommand({ ...preset, effort: effort ?? '' });
          if (launchErrors.length) throw new Error(`eval batch: invalid launch selection for agent ${agent.id}`);
          return roles.map((role, index) => {
            const cases = casesByRole[index];
            const batch = runStore.createBatch({
              role, agentId, agentRevision: agent.revision,
              profile: { provider: preset.provider, model: preset.model || null, effort },
              cases: cases.map(({ id, revision }) => ({ caseId: id, revision })),
            });
            const directory = directoryFor(batch.id);
            folders.push(directory);
            writeSnapshot(directory, { ...agent, launchCommand: command }, cases, casesRoot);
            for (const { caseId, revision } of batch.cases) {
              for (let ordinal = 1; ordinal <= batch.runsPerCase; ordinal++) {
                runStore.createRun({ batchId: batch.id, caseId, caseRevision: revision, ordinal });
              }
            }
            return view(batch);
          });
        });
      } catch (error) {
        for (const folder of folders) rmSync(folder, { recursive: true, force: true });
        throw error;
      }
      onQueued();
      return created;
    },

    execution(batch, run) {
      const snapshot = snapshotFor(batch);
      const index = batch.cases.findIndex(({ caseId, revision }) => run.caseId === caseId && run.caseRevision === revision);
      if (index === -1) throw new Error(`eval run ${run.id} case revision is missing from batch ${batch.id}`);
      const row = snapshot.cases[index];
      return {
        agent: snapshot.agent, caseRow: { ...row, role: batch.role, manifest: validateManifest(row.manifest) },
        casesRoot: path.join(directoryFor(batch.id), 'cases'),
        workRoot: path.join(workRoot, run.id),
      };
    },

    releaseOldRepositories(batch) {
      rmSync(path.join(directoryFor(batch.id), 'cases'), { recursive: true, force: true });
      for (const prior of runStore.listBatches()) {
        if (prior.id !== batch.id && !isWorkingBatch(prior)
          && matchingKey(prior, batch.role, batch.agentId, batch.profile.effort)) {
          for (const run of runStore.listRuns({ batchId: prior.id })) {
            rmSync(path.join(workRoot, run.id), { recursive: true, force: true });
          }
          rmSync(path.join(directoryFor(prior.id), 'cases'), { recursive: true, force: true });
        }
      }
    },

    async cancel(id) {
      const batch = runStore.atomic(() => {
        const found = runStore.getBatch(id);
        if (!found) throw refusal(404, 'Eval batch not found.');
        if (found.state === 'done') throw refusal(409, 'This evaluation has already finished.');
        if (found.state === 'cancelled') return found;
        for (const run of runStore.listRuns({ batchId: id })) {
          if (run.state === 'queued' || isWorkingEvalRun(run)) {
            runStore.updateRun(run.id, { state: 'cancelled', reason: 'cancelled' });
          }
        }
        return runStore.updateBatch(id, 'cancelled');
      });
      await stopActive(id);
      rmSync(path.join(directoryFor(id), 'cases'), { recursive: true, force: true });
      return view(batch);
    },

    qualifications({ role, agentId } = {}) {
      const allCases = caseStore.list();
      const roles = [...new Set(allCases.map((entry) => entry.role))].filter((name) => role === undefined || role === name);
      const agents = agentStore.list().filter((agent) => agentId === undefined || agent.id === agentId);
      const allBatches = runStore.listBatches().filter((batch) => batch.state !== 'cancelled');
      return roles.flatMap((name) => {
        const ready = allCases.filter((entry) => entry.role === name && entry.state === 'ready');
        return agents.flatMap((agent) => {
          const preset = parseLaunchCommand(agent.launchCommand);
          const related = allBatches.filter((batch) => batch.role === name && batch.agentId === agent.id);
          const efforts = !preset || related.length === 0 ? [null] : [...new Set(related.map((batch) => batch.profile.effort))];
          return efforts.map((effort) => {
            const matching = related.filter((batch) => batch.profile.effort === effort);
            const working = matching.find(isWorkingBatch);
            const finished = matching.filter((batch) => batch.state === 'done').reduce(
              (latest, batch) => !latest || batch.finishedAt >= latest.finishedAt ? batch : latest, null,
            );
            const batch = preset ? working ?? finished : null;
            const readyKeys = ready.map(({ id, revision }) => ({ caseId: id, revision }));
            const counts = deriveQualification({
              ready: readyKeys, agentRevision: agent.revision, batch, summaries: batch ? view(batch).cases : [],
            });
            const reason = reasonFor(preset, ready.length, working, effort);
            const showBatch = batch && counts.qualification !== 'too_few_cases';
            return {
              role: name, agentId: agent.id, agentName: agent.name, effort,
              ...counts, ...(!preset && { qualification: 'not_evaluated' }),
              batchId: showBatch ? batch.id : null, at: showBatch ? batch.finishedAt : null,
              readyCases: ready.length, estimatedSec: estimatedAgentSeconds(ready),
              canEvaluate: reason === null, cannotEvaluateReason: reason,
            };
          });
        });
      });
    },
  };
}
