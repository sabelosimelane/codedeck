import { execFile } from 'node:child_process';
import path from 'node:path';
import { EVAL_LIMITS } from '../../shared/eval-cases.mjs';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { attemptDurations } from '../pipelines/run-clock.js';
import { noteFileName } from '../pipelines/run-notes.js';
import { resolveHomeRepoPath } from '../pipelines/run-worktree.js';
import { getProjectLocation } from '../project-config.js';
import { readStoredRepositories } from '../project-repositories.js';

const KINDS = new Map([['Developer', 'developer'], ['Reviewer', 'reviewer'], ['Tester', 'tester']]);
const FINISHED = new Set(['complete', 'stopped', 'error']);

export function caseDraftErrors(body) {
  const fields = {
    runId: [isUuid, 'Use a run UUID'],
    stepIndex: [value => Number.isInteger(value) && value >= 0 && value <= 32, 'Use a step index from 0 to 32'],
    attempt: [value => Number.isSafeInteger(value) && value >= 1, 'Use a positive attempt number'],
  };
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [{ field: 'body', message: 'Use an object' }];
  const errors = Object.entries(fields).filter(([field, [valid]]) => !valid(body[field]))
    .map(([field, [, message]]) => ({ field, message }));
  return errors.concat(Object.keys(body).filter(field => !Object.hasOwn(fields, field))
    .map(field => ({ field, message: 'Unknown field' })));
}

function conflict(message) {
  return Object.assign(new Error(message), { status: 409 });
}

function eligibleStep(run, stepIndex) {
  if (!FINISHED.has(run.status) || run.finishedAt === null) throw conflict('Choose a step from a finished run.');
  if (run.host !== 'local' || run.purpose !== 'work') throw conflict('Choose a local work run.');
  const step = run.definition.steps[stepIndex];
  if (step?.kind !== 'node' || !KINDS.has(step.role)) {
    throw conflict('Choose a Developer, Reviewer or Tester step.');
  }
  if (run.baseCommit === null) throw conflict('The run has no recorded base commit.');
  return step;
}

export function buildCaseDraft({ run, stepIndex, attempt, boundaries, notes, repository }) {
  const step = eligibleStep(run, stepIndex);
  const seen = new Set();
  const clock = boundaries.map((row, index) => {
    if (row.status !== 'running') return row;
    const key = `${row.step}:${row.attempt}`;
    // A move to a pending step keeps the run running and initially records the previous attempt number.
    if (row.attempt === 0 || (boundaries[index - 1]?.step !== row.step && seen.has(key))) {
      return { ...row, status: 'pending' };
    }
    seen.add(key);
    return row;
  });
  const start = clock.findIndex(row => row.step === stepIndex && row.attempt === attempt && row.status === 'running');
  const duration = attemptDurations(run.id, clock).get(`${stepIndex}:${attempt}`);
  if (start < 0 || duration === undefined) throw conflict('No active time was recorded for this finished step attempt.');
  const startedAt = Date.parse(boundaries[start].at);
  let roundStart = -Infinity;
  for (let index = 1; index <= start; index += 1) {
    if (boundaries[index].step < boundaries[index - 1].step) roundStart = Date.parse(boundaries[index].at);
  }
  const earlier = new Map();
  for (const note of notes) {
    const at = Date.parse(note.createdAt);
    if (note.stepIndex >= stepIndex || note.status !== 'written' || at < roundStart || at > startedAt) continue;
    earlier.set(note.stepIndex, { name: noteFileName(note.stepIndex, run.definition.steps[note.stepIndex].name), content: note.content });
  }
  const referenceSec = Math.max(1, Math.ceil(duration / 1000));
  return {
    role: step.role, kind: KINDS.get(step.role), project: run.project, repository, prompt: step.prompt,
    readOnly: step.readOnly, progressFile: run.definition.progressFile, referenceSec,
    timeLimitSec: Math.max(600, 2 * referenceSec), sourceCommit: run.baseCommit,
    notes: [...earlier].sort(([a], [b]) => a - b).slice(-EVAL_LIMITS.notesMax).map(([, note]) => note),
    setup: true,
  };
}

export async function readCaseDraft(run, { stepIndex, attempt }, { loadProjects, readRunClock, noteStore }) {
  eligibleStep(run, stepIndex);
  const project = loadProjects().find(candidate => candidate.name === run.project);
  const location = project && getProjectLocation(project, 'local');
  if (!location) throw conflict('The run’s local project is no longer configured.');
  const candidates = [{ path: location.path, name: path.basename(location.path) },
    ...readStoredRepositories({ name: run.project, repositories: location.repositories })];
  let selected;
  for (const candidate of candidates) {
    const home = await resolveHomeRepoPath({ projectPath: candidate.path, execFile }).catch(() => null);
    if (home === run.homePath) {
      selected = candidate;
      break;
    }
  }
  if (!selected) throw conflict('The run’s repository is no longer configured in this project.');

  const notes = [];
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const page = noteStore.list(run.id, { offset, limit, direction: 'asc' });
    notes.push(...page);
    if (page.length < limit) break;
  }
  return buildCaseDraft({ run, stepIndex, attempt, boundaries: readRunClock(run.id), notes, repository: selected.name });
}
