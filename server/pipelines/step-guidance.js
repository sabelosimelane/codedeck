/**
 * What a step's agent is told beyond the loop engine's standard instruction, built from the
 * run's definition snapshot. One line; the loop engine adds it to the prompt of every pass.
 */
import path from 'node:path';
import { notePath, feedbackPath, NOTES_DIR, askingPath } from './run-notes.js';
import { DECISIONS_POLICY } from '../../shared/adaptive-workflow.mjs';
import { checksAlone } from './run-progress.js';
import { GUIDANCE_MAX } from '../terminal-workflow.js';
import { coveredReference, phaseNames, phaseNumbers } from './review-scope.js';
import { isPhasesPerCheck, plannedCheckSteps } from '../../shared/pipeline-definitions.mjs';

const DECIDE = 'The owner is not available during this run. Do not stop for a decision you can make yourself: choose the option you would recommend, write down the decision and your reason where this project keeps such notes, and continue. Use NEEDS_INPUT only when you cannot continue at all.';

/**
 * What an eval step's agent is told beyond the loop engine's standard instruction
 * (Spec §8.4): the run is a measurement and it publishes nothing, and no one answers
 * its questions because CodeDeck never answers for an agent in an eval run.
 */
export const EVAL_STEP_GUIDANCE = 'This run is a measurement of an agent on a fixed eval case, not ordinary work: you must not push, open a pull request or a merge request, deploy, or change anything outside the eval repository. NEEDS_INPUT gets no answer in an eval run: when you cannot continue, end the run so it is scored as it stands.';

const SUMMARY = "This is the run's last step, and the owner reads your note in their list of changes. Start the note with one line that says what this run changed, in plain words, then summarize what changed and why before anything else you record.";

// Setup reads the owner's request to judge what to prepare; without this an agent can take that
// request for its own task and report CONTINUE after every finished pass until Setup's limit.
const SETUP_DONE = "This step only prepares the worktree for the steps after it: its task is what your instructions ask of it, not the owner's request, which later steps of the run work on. Use COMPLETE once your instructions are done, also when something you could not make work is recorded rather than fixed. Use CONTINUE only when part of what your instructions ask is unfinished.";

// The agent, not the owner, provides whatever a check needs that the machine can give.
const OWN_ENVIRONMENT = 'You own the test environment: whatever a check needs that this machine can give (the app running from this worktree on ports nothing else uses, test data, a test sign-in, an emulator or simulator, a browser), set it up yourself and stop what you started.';
const ASK_LAST = 'Do not ask the owner for an environment, a test harness or evidence you can produce yourself: use NEEDS_INPUT for one only after you tried, and say what you tried and what failed.';

// What a review or verification step is told in place of any advice to ask. It also reaches saved workflows
// and runs whose prompts still send such a step to the owner.
const DECIDE_ALONE = 'Nobody answers or decides anything while this run works, so this step never waits. This replaces everything in your instructions about asking the owner, using NEEDS_INPUT, or a decision only the owner may take: decide yourself, with the option you would recommend. Make your best attempt at every check. When a check needs what no agent here can have (a physical device, a real account or recipient, production), verify the closest thing you can here and record the check as not verified: what you tried, what you verified instead, and exactly what the owner should do and expect after the run. Never count it as passed.';
const MOVE_OWNER_CHECKS = 'When a task of the plan or todo is only such a check, move it to a plain bullet without a box under ## Owner checks in that file, so that it does not keep the run open.';

const DISCUSS_DEPENDENCIES = 'Settle which dependencies need local checks, which need independent contracts and which are rollout checks. Raise only unresolved choices that affect scope or feasibility with the owner.';
const SPEC_DEPENDENCIES = 'Resolve dependencies now. In the spec (or plan.md if there is no separate spec), when needed add ## Dependency decisions with one unique bullet per dependency. Use "- Local check: name | method or simulation | expected result" for locally testable behaviour, "- Contract: relative/path.json" for an independent repository contract, "- Optional dependency: follow-up" for rollout only, or "- Required dependency: missing prerequisite" for a genuine blocker. Use at most 500 characters per field without extra pipes. Local checks still require proof. Never waive a required check or authorise live work. Mark separate integration checklists "Tracking — not a phase gate" only for rollout. Link the spec from the todo or plan.md with a standalone Spec: docs/specifications/filename.md line using its actual repository-relative path.';

// In place of DECIDE_ALONE where the owner's decisions are protected: a check still never waits.
const CHECK_ALONE = 'This step does not wait for the owner over a check: make your best attempt at every one. When a check needs what no agent here can have (a physical device, a real account or recipient, production), verify the closest thing you can here and record the check as not verified: what you tried, what you verified instead, and exactly what the owner should do and expect after the run. Never count it as passed.';

/** What a step of a run that protects its owner's decisions is told; how to ask is in a file of its own. */
const questionGuidance = notesDir => 'Owner decisions are protected in this run. Settle only what a documented rule or an easily undone technical choice resolves. '
  + `Never guess or take as given what the product should do, what is accepted, a missing target, more scope or a permission: finish what does not depend on it, then ask as ${askingPath(notesDir)} says. A request put in any other way is not answered.`;

/**
 * What a step built pass after pass is told about handing over: every pass starts in a cleared
 * session, and in a measured run most of what a pass read was the code of the passes before it.
 */
function fileMapGuidance(progressFile) {
  return `Each pass of this step starts in a fresh session that has to read earlier work again. Keep one file map in the session notes of ${progressFile}: each file later passes build on, with the exports or commands they need and a line on what it does. Correct that map each pass instead of adding another. Start from it: read the files it names and the parts you change, and read further only where it does not answer.`;
}

/** What a step of an adaptive run is told about the obligations pinned when the run started. */
function adaptiveGuidance({ adaptive, notesDir }, step) {
  if (notesDir === null) throw new TypeError('step guidance: definition.notesDir is required for an adaptive run');
  const parts = [`OBLIGATIONS ${notesDir}/obligations.json sha256=${adaptive.obligationsDigest}`];
  if (step.role === 'Tester') parts.push('Judge each original obligation in that file yourself, from your own checks, whatever an earlier note says about it.');
  if (adaptive.intent === 'diagnose') parts.push('This run only diagnoses: no product or test file may change. Report what you found in your note.');
  return parts;
}

/** The record of how a run's worktree is tested and run: Setup writes it, later steps read and correct it. */
export function environmentPath(notesDir) {
  if (typeof notesDir !== 'string' || !NOTES_DIR.test(notesDir)) throw new TypeError('step guidance: notesDir must be a run notes path to hold the test environment record');
  return `${notesDir}/environment.md`;
}

/** One-line pointer to the Attachments section and managed folder for Setup and every node. */
export function attachmentStepGuidance(notesDir) {
  if (typeof notesDir !== 'string' || !NOTES_DIR.test(notesDir)) {
    throw new TypeError('step guidance: notesDir must be a run notes path when attachments are present');
  }
  return `Attachments for this run are listed under Attachments in ${notesDir}/README.md and ${notesDir}/brief.md; open each checkout-relative path under ${notesDir}/attachments/.`;
}

/**
 * The step whose note is the summary of what a run changed: its last agent step, the one that
 * commits in the built-in workflows. Null for a run that keeps no notes.
 */
export function summaryStepIndex(definition) {
  if (definition === null || typeof definition !== 'object' || !Array.isArray(definition.steps)) throw new TypeError('summary step: definition.steps must be an array');
  if (definition.notesDir === null) return null;
  const index = definition.steps.findLastIndex(step => step?.kind === 'node');
  return index === -1 ? null : index;
}

/**
 * Where a run may work and read: `worktrees` are the worktrees of its task (or the one checkout
 * it runs in), `current` names the repository of its working directory, and `readOnly` are the
 * project's other repositories at their own checkouts. Left out for a run that has only its worktree.
 */
function requirePlaces(places, worktreePath) {
  if (places === undefined) return null;
  const fail = message => { throw new TypeError(`step guidance: places ${message}`); };
  if (places === null || typeof places !== 'object' || Array.isArray(places)) fail('must be an object');
  const entries = (list, field) => {
    if (!Array.isArray(list)) fail(`${field} must be a list`);
    for (const entry of list) {
      if (entry === null || typeof entry !== 'object' || typeof entry.repository !== 'string' || !entry.repository.trim() || /[\x00-\x1f\x7f]/.test(entry.repository)) fail(`${field} must name each repository`);
      if (typeof entry.path !== 'string' || !path.isAbsolute(entry.path) || /[\x00-\x1f\x7f]/.test(entry.path)) fail(`${field} must give each repository an absolute path`);
    }
    return list;
  };
  const worktrees = entries(places.worktrees, 'worktrees');
  const readOnly = entries(places.readOnly, 'readOnly');
  if (worktrees.length === 0) fail('worktrees must hold the worktree the run works in');
  if (typeof places.current !== 'string' || !places.current) fail('current must name the repository of the working directory');
  if (worktrees.find(entry => entry.repository === places.current)?.path !== worktreePath) fail('current must be the repository of the working directory');
  return { current: places.current, worktrees, readOnly };
}

// Saved prompts can say the opposite, such as "you run once, after every phase is built" (Spec §7.5).
const REPLACES_CHECK_RULES = 'This replaces whatever the instructions of this step say about when the work is checked, whether repairs and a new phase share a pass, and how much one check covers.';

/** What the Develop step is told when CodeDeck hands its work over for a check after every few phases. */
function pacedGuidance(checks) {
  const everyPhases = checks?.everyPhases;
  if (!isPhasesPerCheck(everyPhases)) throw new TypeError('step guidance: definition.checks.everyPhases must be a whole number from 1 to 20');
  const pace = everyPhases === 1 ? 'a phase was built' : `${everyPhases} phases were built since the last check`;
  return `${REPLACES_CHECK_RULES} CodeDeck ends this step for a check by itself each time ${pace}. Build one phase per pass, tick its tasks when they are done, and leave the next phase to the next pass. Use CONTINUE as long as a phase is open and COMPLETE only when every phase is finished. When the last check asked for repairs, make them first and then build the first open phase in the same pass.`;
}

/**
 * A planned check whose phases fit in no other form than the reference to the list in the brief. Every other check
 * falls back to that form, so a step with room for this one has room for any: the start measures with it.
 */
export const LARGEST_PLANNED_CHECK = { attempt: 999, plannedCheck: { kind: 'planned', covered: Array.from({ length: 4000 }, (_, i) => ({ position: i + 1, number: i * 2 + 1, title: '' })) } };

/** The covered phases as guidance can name them, the best form first and the one that always fits last. */
const coveredForms = covered => [
  () => phaseNames(covered, ({ number, title }) => {
    const text = title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
    return text ? `Phase ${number} "${text}"` : `Phase ${number}`;
  }),
  () => phaseNumbers(covered),
  () => coveredReference(covered),
];

function requirePlannedCheck(value, attempt) {
  const fail = message => { throw new TypeError(`step guidance: ${message}`); };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('plannedCheck must be an object');
  if (!['planned', 'final'].includes(value.kind)) fail('plannedCheck.kind must be planned or final');
  if (!Array.isArray(value.covered)) fail('plannedCheck.covered must be a list');
  for (const [index, phase] of value.covered.entries()) {
    const field = `plannedCheck.covered[${index}]`;
    if (phase === null || typeof phase !== 'object') fail(`${field} must be a phase`);
    if (!Number.isSafeInteger(phase.position) || phase.position < 1) fail(`${field}.position must be a whole number of 1 or more`);
    if (!Number.isSafeInteger(phase.number) || phase.number < 0) fail(`${field}.number must be a whole number of 0 or more`);
    if (typeof phase.title !== 'string' || phase.title.length > 120) fail(`${field}.title must be a string of at most 120 characters`);
  }
  if (value.kind === 'planned' && attempt === undefined) fail('attempt is required for a planned check');
  return value;
}

/** What the check step is told: what this check covers, which tests run and how it states its result (Spec §7.2, §7.3). */
function checkGuidance({ kind, covered }, attempt, developName, names) {
  if (kind === 'final') {
    return `${REPLACES_CHECK_RULES} Every phase is built, so this is the final check: it covers the whole change, and the full suite runs now. A brief that says what to review again after repairs still applies.`;
  }
  const scope = covered.length > 0
    ? `it covers ${names}, the repairs made since the last passed check, and what those touch. Run the tests of the covered phases`
    : 'no phase was finished since the last passed check, so it covers the work and the repairs made since then, and what those touch. Run the tests of that work';
  return `${REPLACES_CHECK_RULES} This is a planned check while phases are still open: ${scope} and the build or type check of each changed package, not the full suite. A phase that is not built yet is no finding. `
    + `Put in your note exactly one line that reads CHECK ${attempt} PASSED or CHECK ${attempt} REPAIRS. Write PASSED only when every task of the covered phases is ticked and no repair is open. Write REPAIRS when something must be repaired, and name each repair in the note or untick the tasks that do not hold. `
    + `After either, CodeDeck goes back to "${developName}" while phases are open, so use CONTINUE.`;
}

/**
 * @param {object} definition — a run's definition snapshot
 * @param {number} stepIndex — the step about to run
 * @returns {string|undefined} guidance for that step, or undefined when it needs none
 */
export function buildStepGuidance(definition, stepIndex, options) {
  if (definition === null || typeof definition !== 'object' || Array.isArray(definition)) {
    throw new Error('step guidance: definition must be an object');
  }
  if (!Array.isArray(definition.steps)) throw new Error('step guidance: definition.steps must be an array');
  if (typeof definition.agentsDecide !== 'boolean') throw new Error('step guidance: definition.agentsDecide must be true or false');
  if (definition.notesDir !== null && (typeof definition.notesDir !== 'string' || !NOTES_DIR.test(definition.notesDir))) throw new TypeError('step guidance: definition.notesDir must be null or a run notes path');
  if (definition.progressFile !== null && (typeof definition.progressFile !== 'string' || !definition.progressFile.trim()
    || definition.progressFile.length > 512 || /[\x00-\x1f\x7f]/.test(definition.progressFile))) {
    throw new TypeError('step guidance: definition.progressFile must be null or a path on one line');
  }
  const step = Number.isInteger(stepIndex) ? definition.steps[stepIndex] : undefined;
  if (!step) throw new Error(`step guidance: stepIndex ${stepIndex} is not a step of the definition`);
  if (options === null || typeof options !== 'object' || Array.isArray(options)
    || typeof options.worktreePath !== 'string' || !options.worktreePath || !path.isAbsolute(options.worktreePath)) {
    throw new TypeError('step guidance: worktreePath must be a non-empty absolute path');
  }
  if (options.feedbackPath !== undefined && options.feedbackPath !== feedbackPath(definition, stepIndex)) throw new TypeError('step guidance: feedbackPath must be the step feedback path');
  if (options.attempt !== undefined && (!Number.isInteger(options.attempt) || options.attempt < 1)) throw new TypeError('step guidance: attempt must be a positive integer');
  if (options.purpose !== undefined && options.purpose !== 'work' && options.purpose !== 'eval') {
    throw new TypeError('step guidance: purpose must be work or eval');
  }
  if (options.independentReview !== undefined && (typeof options.independentReview !== 'boolean'
    || (options.independentReview && step.testCapability !== 'test-v1' && !['independent', 'combined'].includes(step.reviewCapability)))) {
    throw new TypeError('step guidance: independentReview must be true or false, and true only on a step with a review capability or test-v1');
  }
  // The first brief of an independent review or test withholds earlier notes and the repeat instruction (Spec §5.2).
  const independent = options.independentReview === true;
  const places = requirePlaces(options.places, options.worktreePath);
  // Who hands over for planned checks and who makes them. An eval run has none.
  const wantsCheck = options.plannedCheck !== undefined;
  const pacing = options.purpose !== 'eval' && (wantsCheck || definition.checks !== undefined) ? plannedCheckSteps(definition.steps) : null;
  const plannedCheck = wantsCheck && options.purpose !== 'eval' ? requirePlannedCheck(options.plannedCheck, options.attempt) : null;
  if (plannedCheck && pacing?.checkIndex !== stepIndex) throw new TypeError('step guidance: plannedCheck belongs to the step that checks what Develop built');
  // An eval run works in its throw-away eval repository only: the project's own
  // repositories are never named, so a later commit holding the answer stays out of
  // reach (Spec §8.2, §8.4).
  const inEvalRepo = options.purpose === 'eval';
  // More than one worktree to work in, or other repositories of the project to read: the run is told about each.
  const several = !inEvalRepo && places !== null && places.worktrees.length > 1;
  const named = !inEvalRepo && places !== null && (several || places.readOnly.length > 0);
  const hasAttachments = Array.isArray(options.attachments) && options.attachments.length > 0;
  if (hasAttachments && definition.notesDir === null) {
    throw new TypeError('step guidance: attachments require a notes directory');
  }
  const inLoop = definition.steps.some((item, index) => index >= stepIndex
    && item?.repeat?.mode === 'loop_back'
    && Number.isInteger(item.repeat.toStepIndex)
    && item.repeat.toStepIndex <= stepIndex);

  const parts = [];
  if (step.kind === 'node' && !named) parts.push(`Work only inside this run's worktree, ${options.worktreePath}, which is your current directory. Do not create, change or delete files outside it. You may read files outside it that your instructions, your skills or the project's documents refer to. If the files of the task itself are not in the worktree, do not look for them in other repositories: use NEEDS_INPUT and say what is missing.`);
  if (step.kind === 'node' && named) {
    const list = entries => entries.map(entry => `${entry.repository} at ${entry.path}`).join(', ');
    const scope = several ? 'task' : 'run';
    parts.push(several
      ? `Work only inside this task's worktrees: ${list(places.worktrees)}. Your current directory is the ${places.current} one. Each is a separate Git repository on its own branch: run Git inside the worktree it concerns, commit each separately and switch no branch. Do not create, change or delete files anywhere else.`
      : `Work only inside this run's worktree, ${options.worktreePath}, which is your current directory and the ${places.current} repository. Do not create, change or delete files outside it.`);
    if (places.readOnly.length > 0) parts.push(`These repositories of the project are not part of this ${scope}: ${list(places.readOnly)}. Read them there when a document refers to them and never change them.`);
    parts.push(`If a repository that is not part of this ${scope} must change, or the files of the task are in none of these places, use NEEDS_INPUT and say what is missing.`);
  }
  if (step.kind === 'node' && !inEvalRepo && !independent) {
    if (['Brainstorm', 'Requirements'].includes(step.name)) parts.push(DISCUSS_DEPENDENCIES);
    if (step.role === 'Planner' || ['Specify', 'Plan'].includes(step.name) || /^\s*[/$]feature-spec(?:\s|$)/.test(step.prompt)) {
      parts.push(SPEC_DEPENDENCIES);
    }
  }
  if (step.kind === 'node' && definition.notesDir !== null) {
    parts.push(independent
      ? `Before your final signal write your note to ${notePath(definition, stepIndex)}.`
      : `Run notes: read ${definition.notesDir}/README.md before you start, and before your final signal write your note to ${notePath(definition, stepIndex)}.`);
    if (!independent && options.attempt !== undefined && options.attempt > 1 && inLoop) {
      parts.push(`Pass ${options.attempt} of ${step.name} in this loop: read your previous note in ${definition.notesDir} and focus on what changed since that pass instead of re-auditing already-verified work.`);
    }
  }
  if (step.kind === 'node' && definition.adaptive) parts.push(...adaptiveGuidance(definition, step));
  // A step that may change the worktree sets up what its checks need; a read-only step only reads what is recorded.
  const alone = !inEvalRepo && checksAlone(definition, step);
  if (step.kind === 'node' && step.readOnly !== true) parts.push(OWN_ENVIRONMENT, ...(alone ? [] : [ASK_LAST]));
  const asks = step.kind === 'node' && !inEvalRepo && definition.adaptive?.decisions === DECISIONS_POLICY;
  if (asks) parts.push(questionGuidance(definition.notesDir));
  if (alone) parts.push(asks ? CHECK_ALONE : DECIDE_ALONE, ...(step.readOnly === true ? [] : [MOVE_OWNER_CHECKS]));
  if (definition.notesDir !== null) {
    const record = environmentPath(definition.notesDir);
    if (step.kind === 'setup') parts.push(`Write the test environment record your instructions ask for to ${record}.`);
    else if (step.kind === 'node' && step.readOnly === true) parts.push(`What can be tested and run in this worktree is recorded in ${record}, when that file exists.`);
    else if (step.kind === 'node') parts.push(`How this worktree is tested and run is recorded in ${record}; when that file is missing or wrong, work it out and write it there.`);
  }
  // Each pass of such a step is a cleared session: without a map it reads the earlier passes' files whole.
  if (step.kind === 'node' && !inEvalRepo && !independent && definition.progressFile !== null
    && step.repeat?.mode === 'until_complete' && step.repeat.max > 1) parts.push(fileMapGuidance(definition.progressFile));
  if (step.kind === 'setup') parts.push(SETUP_DONE);
  // Setup and every node are pointed at the attachment manifest when the run has files.
  if (hasAttachments) parts.push(attachmentStepGuidance(definition.notesDir));
  if (step.kind === 'node' && summaryStepIndex(definition) === stepIndex) parts.push(SUMMARY);
  if (step.kind === 'node' && options.feedbackPath !== undefined) parts.push(`The owner sent this step back: read ${options.feedbackPath} before you start.`);
  const untouched = several ? "any of the task's worktrees" : 'the worktree';
  if (step.kind === 'node' && step.readOnly === true) parts.push(definition.notesDir === null
    ? `This step is read-only: change nothing in ${untouched}.`
    : `This step is read-only: change nothing in ${untouched} except files in the run notes folder, ${definition.notesDir}.`);
  // An eval step measures an agent: it publishes nothing and asks no one (Spec §8.4).
  if (step.kind === 'node' && options.purpose === 'eval') parts.push(EVAL_STEP_GUIDANCE);
  if (step.repeat?.mode === 'loop_back') {
    // The agent of this step alone decides whether the loop runs again, so it is told what the loop is.
    const { toStepIndex } = step.repeat;
    const first = Number.isInteger(toStepIndex) && toStepIndex >= 0 && toStepIndex < stepIndex
      ? definition.steps[toStepIndex]
      : undefined;
    if (!first) throw new Error(`step guidance: step ${stepIndex} loops back to step ${toStepIndex}, which is not an earlier step`);
    // Work left for a step after the loop (a commit, say) is no reason for another round:
    // that step runs only once this one reports COMPLETE.
    const next = definition.steps[stepIndex + 1];
    const complete = next
      ? `Use COMPLETE when no step of the loop has work left, even when work remains for "${next.name}" or a later step: those steps run only after you report COMPLETE.`
      : 'Use COMPLETE when no step of the loop has work left; the run then ends.';
    parts.push(`This step closes a loop: CodeDeck repeats the steps from "${first.name}" to "${step.name}" in order, round after round. ${complete} Use CONTINUE only when a step of the loop has work left.`);
  }
  if (definition.checks !== undefined && pacing?.shape === 'paced' && pacing.developIndex === stepIndex) parts.push(pacedGuidance(definition.checks));
  const checkAt = parts.length;
  if (plannedCheck) parts.push('');
  // Setup follows CodeDeck's own rules for what it may copy and change; it keeps asking.
  // A step marked to always ask the owner is not told to decide for them.
  if (definition.agentsDecide && step.kind === 'node' && step.askOwner !== true && !alone) parts.push(DECIDE);
  // Guidance has a fixed limit, and a run must not end because one pass built many phases or their titles are long.
  for (const names of plannedCheck ? coveredForms(plannedCheck.covered) : []) {
    parts[checkAt] = checkGuidance(plannedCheck, options.attempt, definition.steps[pacing.developIndex].name, names());
    if (parts.join(' ').length <= GUIDANCE_MAX) break;
  }
  return parts.length > 0 ? parts.join(' ') : undefined;
}
