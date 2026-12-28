/**
 * What an adaptive run needs before anything is dispatched. Pure: the caller reads the workflow,
 * the agents and the checkout. `disabledSteps` is the effective list of steps the run leaves out.
 * Every problem is returned at once, each with the field the owner can change.
 */
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim() !== '';
const key = text => text.trim().toLowerCase();
const INTENTS = ['deliver', 'diagnose'];

function guard(condition, field) {
  if (!condition) throw new Error(`adaptive capability: ${field} does not meet its contract`);
}

const isNode = node => isObject(node) && (node.kind !== 'node'
  || (isText(node.name) && typeof node.role === 'string' && isObject(node.repeat) && isText(node.repeat.mode)));
const isAgent = agent => isObject(agent) && isText(agent.id) && isText(agent.launchCommand);

export function capabilityProblems(input) {
  guard(isObject(input), 'input');
  const { host, repositories, nodes, disabledSteps, developmentOptOut, developer, verifier, owns, intent, dirty } = input;
  guard(isText(host), 'host');
  guard(Array.isArray(repositories) && repositories.length > 0 && repositories.every(isText), 'repositories');
  guard(Array.isArray(nodes) && nodes.every(isNode), 'nodes');
  guard(Array.isArray(disabledSteps) && disabledSteps.every(isText), 'disabledSteps');
  guard(typeof developmentOptOut === 'boolean', 'developmentOptOut');
  guard(isAgent(developer), 'developer');
  guard(verifier === null || isAgent(verifier), 'verifier');
  guard(typeof owns === 'function', 'owns');
  guard(INTENTS.includes(intent), 'intent');
  guard(typeof dirty === 'boolean', 'dirty');

  const problems = [];
  const bad = (field, message) => problems.push({ field, message });

  if (host !== 'local') bad('host', `Adaptive runs work on this machine only, not on ${host}. Choose a local checkout.`);
  if (repositories.length > 1) {
    bad('repositories', `Adaptive runs work in one repository. This run also includes: ${repositories.slice(1).join(', ')}.`);
  }

  const off = new Set(disabledSteps.map(key));
  const enabled = nodes.filter(node => node.kind === 'node' && !off.has(key(node.name)));
  const develop = enabled.find(node => key(node.name) === 'develop');
  const verify = develop && enabled.some(node => key(node.role) === 'tester'
    && node.repeat.mode === 'loop_back' && node.repeat.to === develop.name);
  if (!develop) bad('disabledSteps', 'Keep the Develop step in this run.');
  else if (!verify) bad('disabledSteps', `Keep an independent Verify step that loops back to ${develop.name} in this run.`);

  if (verifier === null) bad('verifier', 'Choose a saved agent for Verify.');
  else if (verifier.id === developer.id) bad('verifier', 'Verify needs an independent agent, different from the developer.');
  else if (owns(verifier.launchCommand)) bad('verifier', 'Verify needs a single saved agent, not the one that starts members.');

  if (developmentOptOut) bad('developmentOptOut', 'An adaptive run cannot opt out of its Develop agent.');
  if (intent === 'diagnose' && dirty) {
    bad('workspace', 'A diagnosis needs a checkout without uncommitted changes. Commit them or use a new task.');
  }
  return problems;
}
