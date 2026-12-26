import { createAdvisorResolver } from './advisor-resolver.js';
import { createSuggestionAdvisor } from './advisor.js';
import { buildAdvisoryInput } from './advisory.js';
import { isolateInvocation } from './isolation.js';
import { createAdvisorRunner } from './process-runner.js';
import { readAdvisoryReply } from './reply.js';

export function createAdvisorService({
  agentStore, settingsStore, environment = process.env, platform = process.platform,
  home, blockedPorts, logger, limits, breaker,
}) {
  if (!Array.isArray(blockedPorts)) throw new TypeError('advisor service: blockedPorts must be an array');

  const resolver = createAdvisorResolver({ agentStore, settingsStore, environment });
  const runner = createAdvisorRunner({ isolate: isolateInvocation, environment, platform, home, blockedPorts, limits });
  const advisor = createSuggestionAdvisor({
    resolver, runner, buildInput: buildAdvisoryInput, readReply: readAdvisoryReply, logger, breaker,
  });
  return {
    suggest: advisor.suggest,
    close() {
      advisor.close();
      return runner.close();
    },
  };
}
