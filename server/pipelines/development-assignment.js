import { firstReassignableStep, isDevelopmentStep } from '../../shared/pipeline-definitions.mjs';
import { attributedAgent } from './team-attribution.js';
import { progressForAgent } from './run-machine.js';

/** The profile chosen for one run, for the policy's selection; nothing when the saved one is used. */
export const chosenProfile = name => (name === undefined ? {} : { profile: name });

export const developmentNode = step => step.kind === 'node' && isDevelopmentStep(step);

/** Resolve a stopped run against today's settings, including steps a later loop can revisit. */
export async function remainingDeveloper(run, policy, optOut = run.definition.developmentOptOut) {
  if (!policy || optOut || run.purpose !== 'work') return null;
  const first = firstReassignableStep(run.definition.steps, run.currentStepIndex);
  if (!run.definition.steps.slice(first).some(developmentNode)) return null;
  const agent = run.definition.adaptive ? await singleMember(run, policy) : await policy.select({ host: run.host, ...chosenProfile(run.definition.developmentProfile) });
  if (agent === null) return null;
  await policy.checkRoot(run.worktreeState === 'not_created' ? run.homePath : run.worktreePath, {
    host: run.host, intent: run.definition.adaptive?.intent ?? 'deliver', launchCommand: agent.launchCommand,
  });
  return attributedAgent(agent, 'override', null);
}

/** An adaptive run keeps the intent it was started with and is never handed to the paired builders. */
async function singleMember(run, policy) {
  if (typeof policy.selectAdaptive !== 'function') throw new TypeError('developmentPolicy.selectAdaptive must be a function for an adaptive run');
  // Throws with status 409 when the saved profile no longer fits one member.
  const chosen = await policy.selectAdaptive({ host: run.host, intent: run.definition.adaptive.intent, ...chosenProfile(run.definition.developmentProfile) });
  if (!chosen?.agent) throw new TypeError('developmentPolicy.selectAdaptive must return an agent');
  return chosen.agent;
}

/** A completed pass keeps its recorded agent. A different command needs its own terminal. */
export function replaceRemainingAgent(run, index, progress, replacement) {
  const step = run.definition.steps[index];
  if (index < run.currentStepIndex) return { ...step, nextAgent: replacement };
  progress[index] = progressForAgent(progress[index], step.agent, replacement);
  const { nextAgent, ...previous } = step;
  return { ...previous, agent: replacement };
}

export function applyDevelopmentAssignment(run, replacement) {
  const first = firstReassignableStep(run.definition.steps, run.currentStepIndex);
  const progress = [...run.steps];
  const steps = run.definition.steps.map((step, index) => {
    if (index < first || !developmentNode(step)) return step;
    const assigned = index < run.currentStepIndex ? step.nextAgent ?? step.agent : step.agent;
    if ((index < run.currentStepIndex || !step.nextAgent) && assigned.id === replacement.id
      && assigned.launchCommand === replacement.launchCommand && assigned.assignment?.source === 'override') return step;
    return replaceRemainingAgent(run, index, progress, replacement);
  });
  if (steps.every((step, index) => step === run.definition.steps[index])) return null;
  const team = run.definition.team ? { ...run.definition.team, changed: true } : null;
  return { definition: { ...run.definition, team, steps }, steps: progress };
}
