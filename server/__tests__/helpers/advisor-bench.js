import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { vi } from 'vitest';
import { SUGGESTION_PROVIDERS } from '../../../shared/prompt-suggestions.mjs';
import { createAgentStore } from '../../pipelines/agent-store.js';
import { createAdvisorService } from '../../prompt-suggestions/advisor-service.js';
import { createSuggestionSettingsStore } from '../../prompt-suggestions/settings-store.js';

export function createAdvisorBench() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'suggestion-advisor-')));
  const project = join(root, 'project');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const records = join(root, 'records');
  for (const directory of [project, home, bin, records]) mkdirSync(directory);
  writeFileSync(join(project, 'original.txt'), 'Original project content.\n');

  const db = new Database(join(root, 'settings.db'));
  db.exec('CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const agents = createAgentStore(db);
  const settings = createSuggestionSettingsStore(db, { agentStore: agents });
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const services = new Set();
  const context = {
    objective: 'Investigate the flaky test locally.',
    exchanges: [],
    currentRequest: 'Check the isolated test. Stay local.',
    latestReply: 'The isolated test passed once.',
    instructions: [{ path: 'AGENTS.md', text: 'Reproduce a defect before fixing it.' }],
  };

  return {
    db, agents, settings, project, home, bin, records, logger, context,
    installCli(name, source) {
      const executable = join(bin, name);
      writeFileSync(executable, `#!${process.execPath}\n${source}\n`);
      chmodSync(executable, 0o755);
      return executable;
    },
    saveAgent({ name, launchCommand }) {
      return agents.create({ name, launchCommand, resetCommand: '/clear' });
    },
    selectAdvisor(agentId) {
      return settings.saveSettings({
        ...settings.settings(),
        agentId,
        enabled: Object.fromEntries(SUGGESTION_PROVIDERS.map(provider => [provider, false])),
      });
    },
    saveExplicit(agentId, executable, args) {
      return settings.saveBackground(agentId, {
        ...settings.background(agentId), mode: 'explicit', executable, args,
      });
    },
    service({ environment, ...options } = {}) {
      const service = createAdvisorService({
        agentStore: agents,
        settingsStore: settings,
        home,
        blockedPorts: [],
        logger,
        ...options,
        environment: { PATH: bin, HOME: home, LANG: 'en_US.UTF-8', ...environment },
      });
      services.add(service);
      return service;
    },
    async close() {
      try {
        await Promise.all([...services].map(service => service.close()));
      } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}
