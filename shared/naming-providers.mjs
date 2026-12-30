// Fixed headless commands. The agent supplies only provider and model; its interactive
// launch command is never run for naming.
export const defaultNamingProviders = [
  { id: 'claude', command: 'claude', args: ['--print', '--output-format', 'text', '--model', '{model}', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands', '--no-session-persistence', '--setting-sources', '', '--settings', '{"disableAllHooks":true}'], effortArgs: ['--effort', '{effort}'], input: 'stdin', output: 'json' },
  { id: 'codex', command: 'codex', args: ['exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--json', '--model', '{model}', '-c', 'features.shell_tool=false', '-c', 'web_search="disabled"', '-'], effortArgs: ['-c', 'model_reasoning_effort="{effort}"'], input: 'stdin', output: 'codex-jsonl' },
  { id: 'cursor', command: 'agent', args: ['--print', '--output-format', 'json', '--mode', 'ask', '--sandbox', 'enabled', '--trust', '--model', '{model}'], effortArgs: ['--effort', '{effort}'], input: 'stdin', output: 'json-result' },
  { id: 'agy', command: 'agy', args: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'plan', '--sandbox', '--json-schema', '{"type":"object","properties":{"title":{"type":["string","null"]}},"required":["title"],"additionalProperties":false}', '--model', '{model}'], effortArgs: ['--effort', '{effort}'], input: 'stream-json', output: 'agy-stream-json' },
  { id: 'muse', command: 'muse', args: ['exec', '--disable-shell', '--disable-write', '--disable-web-tools', '--disable-request-user-input', '--no-foreign-personal-context', '--no-session-log', '--approval-mode', 'never', '--max-model-steps', '1', '--model', '{model}', '--prompt-file', '{promptFile}'], effortArgs: ['--reasoning-effort', '{effort}'], input: 'file', output: 'json' },
];

// The environment a decision child gets: enough to run, reach the network and use the sign-in it
// already has. Nothing else of the backend's environment is passed on.
const DECISION_RUNTIME_ENV = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
];
// `--ignore-user-config` drops the owner's settings, but Codex's own defaults still offer these.
// Codex ignores a feature name it does not know, so the list also suits an older or newer CLI.
const CODEX_ISOLATION_ARGS = [
  ...['apps', 'plugins', 'hooks', 'memories', 'image_generation', 'goals', 'unified_exec', 'browser_use', 'computer_use', 'tool_suggest', 'multi_agent']
    .flatMap(feature => ['-c', `features.${feature}=false`]),
  '-c', 'skills.include_instructions=false',
];
const namingProfile = id => defaultNamingProviders.find(profile => profile.id === id);

/** The two profiles that may decide for the terminal driver: the naming commands with less around them. */
export const decisionProviders = [
  {
    ...namingProfile('claude'),
    args: namingProfile('claude').args.map(arg => (arg === 'text' ? 'json' : arg)),
    output: 'json-result',
    env: [...DECISION_RUNTIME_ENV, 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN'],
  },
  {
    ...namingProfile('codex'),
    args: [...namingProfile('codex').args, ...CODEX_ISOLATION_ARGS],
    env: [...DECISION_RUNTIME_ENV, 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'CODEX_HOME'],
  },
];
