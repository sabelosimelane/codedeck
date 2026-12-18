// The same projection is shown by Run workflow and persisted by the server. It
// uses the saved assignment role and loop topology, never the translated label.
export function canMapVerification(node) {
  return node.repeat.mode !== 'loop_back' && !['reviewer','committer','tester'].includes(node.role.trim().toLowerCase());
}

export function workflowCapabilities(nodes, verificationRoles = {}, definitionNodes = nodes) {
  const mapped = node => Object.hasOwn(verificationRoles, node.name) ? verificationRoles[node.name] : null;
  const role = node => node.kind === 'setup' ? '' : node.role?.trim().toLowerCase();
  const featureSuite = definitionNodes.some(n => role(n) === 'reviewer')
    && definitionNodes.some(n => role(n) === 'ux reviewer');
  // An earlier custom assignment (Plan or Develop in old launches) must never
  // move the independent checkpoint ahead of a dedicated review step.
  const dedicated = nodes.findIndex(node => role(node) === 'reviewer');
  const reviewer = dedicated >= 0 ? dedicated : nodes.findIndex(node => mapped(node) === 'review-v1');
  const steps = nodes.map((node, index) => {
    const result = {};
    if (index === reviewer) result.reviewCapability = 'independent';
    if (node.repeat?.mode === 'loop_back') {
      result.testCapability = 'test-v1';
      if (featureSuite) result.suiteCapability = 'changed-repositories-v1';
      if (reviewer < 0 && !nodes.slice(0,index).some(n => role(n) === 'tester')) result.reviewCapability = 'combined';
    }
    if (role(node) === 'committer' || mapped(node) === 'commit-v1') result.commitCapability = 'commit-v1';
    return result;
  });
  if (steps.some(step => step.testCapability)) return {steps, closureCapability:'delivery-v1'};
  if (reviewer >= 0 && nodes.every(n => n.readOnly)) return {steps, closureCapability:'report-v1'};
  if (nodes.some(node => role(node) === 'thinking partner') && nodes.some(node => role(node) === 'planner'))
    return {steps, closureCapability:'planning-v1'};
  return {steps};
}

export function missingVerification(nodes, active) {
  return nodes.some(n => n.enabled !== false && n.repeat.mode === 'loop_back')
    && !active.some(n => n.repeat.mode === 'loop_back');
}
