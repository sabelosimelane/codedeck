import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { denial, findDirectBackendStart, splitCommands, stripHeredocBodies } from '../../scripts/backend-start-guard.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(ROOT, 'scripts/backend-start-guard.mjs');
const projectDir = '/srv/app';
const at = (command, cwd = projectDir) => findDirectBackendStart(command, { cwd, projectDir });

describe('splitCommands', () => {
  it('splits at ;, &&, ||, |, & and new lines', () => {
    expect(splitCommands('a 1; b && c || d | e & f\ng')).toEqual([['a', '1'], ['b'], ['c'], ['d'], ['e'], ['f'], ['g']]);
  });
  it('keeps quoted text as one word and removes the quotes', () => {
    expect(splitCommands(`git commit -m "one; two && three" 'four | five'`)).toEqual([['git', 'commit', '-m', 'one; two && three', 'four | five']]);
  });
  it('does not split at the & of a redirection', () => {
    expect(splitCommands('run 2>&1 && next &>out')).toEqual([['run', '2>&1'], ['next', '&>out']]);
  });
  it('skips a comment and joins a line continued with a backslash', () => {
    expect(splitCommands('a \\\n  b # not c\nd')).toEqual([['a', 'b'], ['d']]);
  });
  it('treats parentheses and backticks as command boundaries', () => {
    expect(splitCommands('(cd x && y); echo `z`')).toEqual([['cd', 'x'], ['y'], ['echo'], ['z']]);
  });
  it('refuses a command that is not text', () => {
    expect(() => splitCommands(undefined)).toThrow('the command must be a string');
  });
});

describe('stripHeredocBodies', () => {
  it('removes the body and the closing line of a here-document', () => {
    expect(stripHeredocBodies("cat > notes.md <<'EOF'\nnode server/index.js\nEOF\necho done")).toBe("cat > notes.md <<'EOF'\necho done");
  });
  it('allows tabs before the closing line of a <<- here-document', () => {
    expect(stripHeredocBodies('cat <<-END\n\tbody\n\tEND\nnext')).toBe('cat <<-END\nnext');
  });
  it('leaves a here-string and an unterminated marker alone', () => {
    expect(stripHeredocBodies('grep x <<< "$text"\necho a << b\nc')).toBe('grep x <<< "$text"\necho a << b\nc');
  });
});

describe('findDirectBackendStart refuses', () => {
  const inServer = path.join(projectDir, 'server');
  it.each([
    ['node server/index.js', projectDir],
    ['node ./server/index.js', projectDir],
    ['node /srv/app/server/index.js', '/srv/other'],
    ['node server', projectDir],
    ['node index.js', inServer],
    ['node --watch index.js', inServer],
    ['node --watch-path=./index.js --watch-path=./db.js index.js', inServer],
    ['node --watch-path ./index.js index.js', inServer],
    ['node -r dotenv/config server/index.js', projectDir],
    ['node --no-warnings server/index.js --port 43001', projectDir],
    ['cd server && node --watch index.js', projectDir],
    ['cd /srv/app/server; node index.js', '/srv/other'],
    ['(cd server && node index.js)', projectDir],
    ['PORT=43001 node server/index.js', projectDir],
    ['env PORT=43001 NODE_ENV=development node server/index.js', projectDir],
    ['nohup node server/index.js > logs/out.log 2>&1 &', projectDir],
    ['timeout 5 node server/index.js', projectDir],
    ['exec /usr/local/bin/node server/index.js', projectDir],
    ['echo starting; node server/index.js', projectDir],
    ['if true; then node server/index.js; fi', projectDir],
    ['bash -c "cd server && node index.js"', projectDir],
    ["sh -lc 'node server/index.js'", projectDir],
    ['echo $(node server/index.js)', projectDir],
    ['npm run dev', inServer],
    ['cd server && npm run dev', projectDir],
    ['npm --prefix server run dev', projectDir],
    ['npm run dev --prefix=./server', projectDir],
    ['npm run dev -w server', projectDir],
    ['npm run dev --workspace=codedeck-server', projectDir],
    ['npm run-script dev -- --inspect', inServer],
  ])('%s', (command, cwd) => {
    expect(at(command, cwd)).not.toBeNull();
  });

  it('names the simple command that starts the backend', () => {
    expect(at('cd server && PORT=43001 node --watch index.js')).toBe('PORT=43001 node --watch index.js');
  });
});

describe('findDirectBackendStart allows', () => {
  const inServer = path.join(projectDir, 'server');
  it.each([
    ['./server.sh start', projectDir],
    ['./server.sh restart && ./server.sh logs', projectDir],
    ['node --check server/index.js', projectDir],
    ['node -e "import(\'./server/db.js\')"', projectDir],
    ['node server/db.js', projectDir],
    ['node scripts/private-names.mjs server/index.js', projectDir],
    ['node index.js', '/srv/other'],
    ['node index.js', path.join(projectDir, 'client')],
    ['cat server/index.js', projectDir],
    ['wc -l server/index.js && git diff -- server/index.js', projectDir],
    ['echo node server/index.js', projectDir],
    ['grep -rn "node server/index.js" docs', projectDir],
    ['git commit -m "Never run node server/index.js directly"', projectDir],
    ['git commit -m "$(cat <<\'EOF\'\nStart the backend\n\nnode server/index.js\nEOF\n)"', projectDir],
    ['cat > docs/run.md <<EOF\nnode server/index.js\nEOF', projectDir],
    ['# node server/index.js\nls', projectDir],
    ['cd server && npx vitest --maxWorkers=1', projectDir],
    ['npm run dev', projectDir],
    ['npm run dev', path.join(projectDir, 'client')],
    ['cd client && npm run dev', projectDir],
    ['npm run build', inServer],
    ['npm install', inServer],
    ['npm run dev -w client', projectDir],
  ])('%s', (command, cwd) => {
    expect(at(command, cwd)).toBeNull();
  });
});

describe('findDirectBackendStart input', () => {
  it('refuses a relative working directory or project directory', () => {
    expect(() => findDirectBackendStart('ls', { cwd: 'server', projectDir })).toThrow('cwd must be an absolute path');
    expect(() => findDirectBackendStart('ls', { cwd: projectDir, projectDir: 'app' })).toThrow('projectDir must be an absolute path');
  });
  it('refuses a command that is not text', () => {
    expect(() => findDirectBackendStart(null, { cwd: projectDir, projectDir })).toThrow('command must be a string');
  });
});

describe('denial', () => {
  it('denies the tool call and says what to run instead', () => {
    const { hookSpecificOutput } = denial('node --watch index.js');
    expect(hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(hookSpecificOutput.permissionDecision).toBe('deny');
    expect(hookSpecificOutput.permissionDecisionReason).toContain('`node --watch index.js`');
    expect(hookSpecificOutput.permissionDecisionReason).toContain('./server.sh start');
  });
});

describe('the hook as Claude Code runs it', () => {
  const run = input => spawnSync(process.execPath, [SCRIPT], { input, encoding: 'utf8' });
  const bash = (command, cwd) => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });

  it('answers with a denial for a direct start in this checkout', () => {
    const result = run(bash('node --watch index.js', path.join(ROOT, 'server')));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });
  it('says nothing for a command that does not start the backend', () => {
    const result = run(bash('./server.sh start', ROOT));
    expect(result).toMatchObject({ status: 0, stdout: '', stderr: '' });
  });
  it('uses the checkout as the working directory when the hook input has none', () => {
    const result = run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cd server && npm run dev' } }));
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });
  it('ignores other tools', () => {
    const result = run(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: path.join(ROOT, 'server/index.js') } }));
    expect(result).toMatchObject({ status: 0, stdout: '' });
  });
  it('reports input it cannot read without blocking the command', () => {
    const result = run('not json');
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('backend-start-guard: could not check the command');
  });
  it('is the Bash PreToolUse hook of the project settings', () => {
    const settings = JSON.parse(readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8'));
    const commands = settings.hooks.PreToolUse.filter(entry => entry.matcher === 'Bash').flatMap(entry => entry.hooks.map(hook => hook.command));
    expect(commands).toEqual(['node "$CLAUDE_PROJECT_DIR/scripts/backend-start-guard.mjs"']);
  });
});
