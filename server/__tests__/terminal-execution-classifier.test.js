import { describe, expect, it } from 'vitest';
import {
  TERMINAL_EXECUTION_DEAD,
  TERMINAL_EXECUTION_IDLE,
  TERMINAL_EXECUTION_RUNNING,
  TERMINAL_EXECUTION_UNKNOWN,
  classifyTerminalExecution,
} from '../terminal-execution-classifier.js';

describe('terminal execution classifier', () => {
  it('reports dead panes before inspecting snapshot content', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: 'node',
      paneDead: '1',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: '• Working (34s • esc to interrupt)',
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_DEAD,
      foregroundCommand: null,
      executionReason: 'pane_dead',
      executionConfidence: 'high',
    });
  });

  it('reports unknown when tmux does not expose a foreground command', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: '',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: 'some terminal text',
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_UNKNOWN,
      foregroundCommand: null,
      executionReason: 'missing_foreground_command',
      executionConfidence: 'low',
    });
  });

  it('treats a visible shell prompt as idle (both macOS/zsh and Linux user@host:path$ bash prompts)', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: 'zsh',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        'Deployment to production completed successfully',
        '',
        'Completed at: 2026-04-25 15:17:38',
        'Total duration: 0m 59s',
        'dev@host frontend.v3 %',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_IDLE,
      foregroundCommand: 'zsh',
      executionReason: 'shell_prompt',
      executionConfidence: 'high',
    });

    expect(classifyTerminalExecution({
      paneCurrentCommand: 'bash',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: 'dev@media-server:~/git/acme/worktrees/sample-task-e8b74aed/backend$\n',
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_IDLE,
      foregroundCommand: 'bash',
      executionReason: 'shell_prompt',
      executionConfidence: 'high',
    });
  });

  it('keeps an interactive shell pane running when deployment output has not returned to a prompt', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: 'bash',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        'Starting deployment process...',
        'Deploying to production...',
        'Waiting for rollout to complete...',
        'Waiting for deployment "backend-deploy" rollout to finish: 1 old replicas are pending termination...',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_RUNNING,
      foregroundCommand: 'bash',
      executionReason: 'shell_without_prompt',
      executionConfidence: 'medium',
    });
  });

  it('does not treat an old shell prompt above fresh deployment output as idle', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: 'zsh',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        'dev@host frontend.v3 %',
        'Starting deployment process...',
        'Deploying to production...',
        'Building and pushing Docker image registry.example.com/alpha/frontend.v3:25.apr.15.33...',
        '=> exporting layers 1.2s',
        '=> exporting manifest sha256:2650ee 0.0s',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_RUNNING,
      foregroundCommand: 'zsh',
      executionReason: 'shell_without_prompt',
      executionConfidence: 'medium',
    });
  });

  it('keeps ordinary silent foreground commands running', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: 'npm',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: 'running tests without output',
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_RUNNING,
      foregroundCommand: 'npm',
      executionReason: 'foreground_command',
      executionConfidence: 'medium',
    });
  });

  it('treats an idle agy prompt with only a stale task footer as idle (no live running row)', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: 'agy',
      paneDead: '0',
      subagentPanes: [],
      quietSeconds: 45,
      snapshotText: [
        '  Fixed the cancelGate helper in PanicControllerTest.kt.',
        '',
        '────────────────────────────────────────────────────────────────────────────────',
        '>',
        '────────────────────────────────────────────────────────────────────────────────',
        '? for shortcuts                                                                                              Gemini 4 Hydrogen · medium · 1 task(s) · /tasks',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_IDLE,
      foregroundCommand: 'agy',
      executionReason: 'agent_prompt_idle',
      backgroundShells: 0,
    });
  });

  it('keeps agy running while a live ● … running row sits below the prompt', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: 'agy',
      paneDead: '0',
      subagentPanes: [],
      quietSeconds: 45,
      snapshotText: [
        '  Waiting for the background check to complete.',
        '',
        '────────────────────────────────────────────────────────────────────────────────',
        '>',
        '────────────────────────────────────────────────────────────────────────────────',
        '  ● [19:46:02] cd /home/example/app && ./gradlew :core:jvmTest --tests ... running',
        '────────────────────────────────────────────────────────────────────────────────',
        '? for shortcuts                                                                                              Gemini 4 Hydrogen · medium · 1 task(s) · /tasks',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_RUNNING,
      foregroundCommand: 'agy',
      executionReason: 'agent_background_shells',
      backgroundShells: 1,
    });
  });

  it('keeps an agy foreground turn running when the spinner and busy footer are visible', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: 'agy',
      paneDead: '0',
      subagentPanes: [],
      quietSeconds: 0,
      snapshotText: [
        '────────────────────────────────────────────────────────────',
        '> Run the shell command `sleep 15; echo done` in the foreground.',
        '⣻  Generating...',
        '────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
        '>',
        '────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
        'esc to cancel                                                                                  Gemini 3.8 Flash · medium',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_RUNNING,
      foregroundCommand: 'agy',
      executionReason: 'agent_working',
    });
  });

  it('keeps active Codex turns running when a Working marker is visible', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: 'node',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        '• Working (34s • esc to interrupt)',
        '',
        '› Summarize recent commits',
        '',
        '  gpt-5.5 medium · ~/git/mace/backend',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_RUNNING,
      foregroundCommand: 'node',
      executionReason: 'agent_working',
      executionConfidence: 'high',
    });
  });

  it('keeps Codex running while it waits on a background terminal despite an input prompt', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: 'node',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        '• Full verification is still running. The earlier targeted suites passed.',
        '',
        '• Waiting for background terminal (15m 02s • esc to interrupt) · 1 background terminal running',
        '  └ ./mvnw verify',
        '',
        '› Summarize recent commits',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_RUNNING,
      foregroundCommand: 'node',
      executionReason: 'agent_working',
      executionConfidence: 'high',
    });
  });

  it('treats an idle Codex input prompt as idle', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: 'node',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        'Remaining risk: I did not run a live browser/API smoke',
        '',
        '› Summarize recent commits',
        '',
        '  gpt-5.5 medium · ~/git/alpha/backend',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_IDLE,
      foregroundCommand: 'node',
      executionReason: 'agent_prompt_idle',
      executionConfidence: 'high',
    });
  });

  it('treats a completed Claude-style prompt as idle', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: '2.1.114',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        'Want me to also verify there are not other blocks?',
        '',
        '───────────────────────────────────────────────────────────',
        '❯',
        '───────────────────────────────────────────────────────────',
        '  dev ~/git/alpha/backend Opus 4.7',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_IDLE,
      foregroundCommand: '2.1.114',
      executionReason: 'agent_prompt_idle',
      executionConfidence: 'high',
    });
  });

  it('keeps a streaming Claude Code pane running even when the input chevron is visible', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: '2.1.114',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        '✢ Smooshing… (1s · ↓ 1 tokens)',
        '',
        '──────────────────────────────────────────────────────────',
        '❯',
        '──────────────────────────────────────────────────────────',
        '  dev ~/git/alpha/frontend.v3 Sonnet 4.6 | ctx: 100% used',
        '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_RUNNING,
      foregroundCommand: '2.1.114',
      executionReason: 'agent_working',
      executionConfidence: 'high',
    });
  });

  it('keeps a long-running Claude Code turn running when the spinner reports tokens without esc-to-interrupt', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: '2.1.114',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        '⏺ Calling bash-server, kube-mcp 11 times… (ctrl+o to expand)',
        '',
        '· Orchestrating… (3m 30s · ↑ 1.5k tokens)',
        '',
        '──────────────────────────────────────────────────────────',
        '❯',
        '──────────────────────────────────────────────────────────',
        '  dev ~/git/alpha/frontend.v3 Opus 4.7 (1M context) | ctx: 8% used',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_RUNNING,
      foregroundCommand: '2.1.114',
      executionReason: 'agent_working',
      executionConfidence: 'high',
    });
  });

  it('still classifies a completed Claude turn as idle when only past-tense markers are visible', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: '2.1.114',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        '⏺ Done — backend now distinguishes 404 from 500.',
        '',
        '✻ Crunched for 37s',
        '',
        '──────────────────────────────────────────────────────────',
        '❯',
        '──────────────────────────────────────────────────────────',
        '  dev ~/git/alpha/backend Opus 4.7',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_IDLE,
      foregroundCommand: '2.1.114',
      executionReason: 'agent_prompt_idle',
      executionConfidence: 'high',
    });
  });

  it('does not let stale tool-call summary lines with mid-line ellipsis stick a finished pane in running', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: '2.1.114',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        '⏺ Calling bash-server, kube-mcp 11 times… (ctrl+o to expand)',
        '⏺ Read 3 files (ctrl+o to expand)',
        '',
        '✻ Worked for 7m 21s',
        '',
        '──────────────────────────────────────────────────────────',
        '❯',
        '──────────────────────────────────────────────────────────',
        '  dev ~/git/alpha/frontend.v3 Opus 4.7 (1M context) | ctx: 9% used',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_IDLE,
      foregroundCommand: '2.1.114',
      executionReason: 'agent_prompt_idle',
      executionConfidence: 'high',
    });
  });

  it.each([
    '- Portfolio table: names were cut off ("Securi…") and the "Open now" column was clipped.',
    '• Portfolio table: names were cut off ("Securi…") and the "Open now" column was clipped.',
    '│ Portfolio table: names were cut off ("Securi…") and the "Open now" column was clipped.',
    '※ recap: Names were cut off ("Securi…"). All tests pass.',
  ])('keeps a completed turn idle with an ellipsis in transcript content: %s', line => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: '2.1.304',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        '⏺ Phones can now switch workspaces.',
        line,
        '✻ Crunched for 6m 10s · done 8:59',
        '──────────────────────────────────────────────────────────',
        '❯',
        '──────────────────────────────────────────────────────────',
        '  dev ~/git/alpha/backend Opus 5.5 | ctx: 14% used',
        '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_IDLE,
      executionReason: 'agent_prompt_idle',
      executionConfidence: 'high',
    });
  });

  it.each(['·', '✢', '✳', '✶', '✻', '✽', '✼', '✱', '*'])('keeps a real %s spinner running beside an input prompt', spinner => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: '2.1.304',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: `${spinner} Thinking… (3m 30s · ↑ 1.5k tokens)\n❯`,
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_RUNNING,
      executionReason: 'agent_working',
      executionConfidence: 'high',
    });
  });

  it('matches Claude Code spinners that put multi-token text between the verb and the ellipsis', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: '2.1.114',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        '⏺ Write(server/tests/services/devPromptService.test.js)',
        '  ⎿  Wrote 117 lines to server/tests/services/devPromptService.test.js',
        '',
        '✽ Phase 3.10: Tests… (7m 54s · ↓ 17.3k tokens · thought for 3s)',
        '  ⎿  ✔ Phase 3.1: Add executionMode + pendingStepReview persistence',
        '     ◼ Phase 3.10: Tests',
        '',
        '──────────────────────────────────────────────────────────',
        '❯',
        '──────────────────────────────────────────────────────────',
        '  dev ~/git/tool-runner Opus 4.7 (1M context) | ctx: 15% used',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_RUNNING,
      foregroundCommand: '2.1.114',
      executionReason: 'agent_working',
      executionConfidence: 'high',
    });
  });

  it('treats a chevron line carrying typed-in ellipsis as idle, not streaming', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: '2.1.114',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        '✻ Worked for 1m 12s',
        '',
        '──────────────────────────────────────────────────────────',
        '❯ Tell me more about that…',
        '──────────────────────────────────────────────────────────',
        '  dev ~/git/foo Opus 4.7',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_IDLE,
      foregroundCommand: '2.1.114',
      executionReason: 'agent_prompt_idle',
      executionConfidence: 'high',
    });
  });

  it('does not let Codex transcript-truncation markers like "… +48 lines (ctrl + t to view transcript)" pin an idle pane to running', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: 'node',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        '• Ran git diff --stat && git diff --name-only --diff-filter=U',
        '  └  .workflow/integration-parity-alignment.md         |   7 +',
        '     CLAUDE.md                                          |   2 +',
        '    … +48 lines (ctrl + t to view transcript)',
        '     src/manifest.webmanifest                           |   6 +-',
        '',
        '• Done. The frontend working tree is now committed on local main.',
        '',
        '› Explain this codebase',
        '',
        '  gpt-5.5 medium · ~/git/alpha/backend',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_IDLE,
      foregroundCommand: 'node',
      executionReason: 'agent_prompt_idle',
      executionConfidence: 'high',
    });
  });

  it('does not let Codex pipe-continuation truncation markers like "│ … +16 lines" pin an idle pane to running', () => {
    expect(classifyTerminalExecution({
      paneCurrentCommand: 'node',
      paneDead: '0',
      subagentPanes: [], quietSeconds: 0,
      snapshotText: [
        '• Ran git commit -m "Refactor module exports across packages" -m "This consolidates the',
        '  │ public exports of the affected packages and updates the entry point so downstream',
        '  │ consumers import from a single re-export rather than reaching into internals',
        '  │ … +16 lines',
        '  └ [main 6101665] Refactor module exports across packages',
        '',
        '› Explain this codebase',
        '',
        '  gpt-5.5 medium · ~/git/alpha/backend',
      ].join('\n'),
    })).toMatchObject({
      executionStatus: TERMINAL_EXECUTION_IDLE,
      foregroundCommand: 'node',
      executionReason: 'agent_prompt_idle',
      executionConfidence: 'high',
    });
  });

  // Claude Code 2.1.355, which tmux reports as `claude`. The prompt is back, yet work the agent
  // started is still running: the count after the mode, and the line that ends the turn, say so.
  describe('Claude Code at its prompt with work still in the background', () => {
    const rule = '────────────────────────────────────────────────────────────────────────';
    const claudeScreen = ({ transcript, footer }) => [
      ...transcript,
      '',
      rule,
      '❯ ',
      rule,
      '  dev ~/work/demo Opus 5.6 | ctx: 12% used',
      `  ${footer}`,
      '',
      '  ● main',
      '  ○ helper  Reading the parser module                                   4m 10s · ↓ 12.5k tokens',
    ].join('\n');
    const classify = (screen, quietSeconds = 45) => classifyTerminalExecution({
      paneCurrentCommand: 'claude', paneDead: '0', subagentPanes: [], quietSeconds, snapshotText: claudeScreen(screen),
    });

    it('keeps running while it waits for a background agent, however long the pane has been quiet', () => {
      expect(classify({
        transcript: ['⏺ The check is still running.', '', '✻ Waiting for 1 background agent to finish'],
        footer: '⏵⏵ bypass permissions on · 3 background tasks · ← 2 agents · ↓ to manage',
      }, 600)).toMatchObject({
        executionStatus: TERMINAL_EXECUTION_RUNNING,
        executionReason: 'agent_delegated',
        agentCli: 'claude',
        backgroundAgents: 1,
        backgroundShells: 3,
        needsInput: false,
      });
    });

    it('reads the waiting line whatever glyph it opens with', () => {
      expect(classify({
        transcript: ['※ Waiting for 1 background agent to finish'],
        footer: '⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents',
      })).toMatchObject({ executionStatus: TERMINAL_EXECUTION_RUNNING, executionReason: 'agent_delegated', backgroundAgents: 1 });
    });

    it('counts every agent the waiting line names', () => {
      expect(classify({
        transcript: ['✻ Waiting for 2 background agents to finish'],
        footer: '⏵⏵ bypass permissions on · 2 background tasks · ← 3 agents · ↓ to manage',
      })).toMatchObject({ executionStatus: TERMINAL_EXECUTION_RUNNING, executionReason: 'agent_delegated', backgroundAgents: 2 });
    });

    it('keeps running on the waiting line alone when a narrow pane cuts the footer short', () => {
      expect(classify({
        transcript: ['✻ Waiting for 1 background agent to finish'],
        footer: '⏵⏵ bypass permissions on (shift+tab to cy…',
      })).toMatchObject({
        executionStatus: TERMINAL_EXECUTION_RUNNING,
        executionReason: 'agent_delegated',
        backgroundAgents: 1,
        backgroundShells: 0,
      });
    });

    it('keeps running on the footer count of background tasks alone', () => {
      expect(classify({
        transcript: ['✻ Baked for 24s · done 22:05'],
        footer: '⏵⏵ bypass permissions on · 3 background tasks · ← 2 agents · ↓ to manage',
      })).toMatchObject({
        executionStatus: TERMINAL_EXECUTION_RUNNING,
        executionReason: 'agent_background_shells',
        backgroundAgents: 0,
        backgroundShells: 3,
      });
      expect(classify({
        transcript: ['✻ Baked for 24s · done 22:05'],
        footer: '⏵⏵ bypass permissions on · 1 background task · ↓ to manage',
      })).toMatchObject({ executionReason: 'agent_background_shells', backgroundShells: 1 });
    });

    it('is idle once a later turn has ended below an old waiting line', () => {
      expect(classify({
        transcript: ['✻ Waiting for 1 background agent to finish', '', '⏺ The check passed.', '', '✻ Baked for 24s · done 22:05'],
        footer: '⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents',
      })).toMatchObject({
        executionStatus: TERMINAL_EXECUTION_IDLE,
        executionReason: 'agent_prompt_idle',
        backgroundAgents: 0,
        backgroundShells: 0,
      });
    });

    it('is idle when the footer only offers the agent list', () => {
      expect(classify({
        transcript: ['∷ Compacted while idle, before the prompt cache expired'],
        footer: '⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents',
      })).toMatchObject({ executionStatus: TERMINAL_EXECUTION_IDLE, executionReason: 'agent_prompt_idle' });
    });

    it('does not take a reply that quotes the waiting line for the line itself', () => {
      expect(classify({
        transcript: ['⏺ It printed "Waiting for 1 background agent to finish" and stopped.'],
        footer: '⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents',
      })).toMatchObject({ executionStatus: TERMINAL_EXECUTION_IDLE, executionReason: 'agent_prompt_idle' });
    });
  });
});
