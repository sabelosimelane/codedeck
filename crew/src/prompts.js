/** What a member is told: at its first turn, and between turns (Spec §9.5). */
import { demand, integer } from './guard.js';
import { PATTERNS } from './board/rows.js';

const list = lines => lines.map(line => `- ${line}`).join('\n');

function checkWorkflow(workflow) {
  demand(typeof workflow === 'boolean', 'prompt workflow must be a boolean');
}

const focusedTests = 'Run only targeted tests for your piece. Write a failing test and confirm the failure before implementing a change or repair. Leave full verification to the workflow verifier, including full suites, repository-wide checks and builds. If the brief requires a design review, do it before editing. In your summary include the cause, design change and test names for the failed rounds and control. If there is no safe test target, use `crew ask-owner` and end your turn.';

const focusedFinish = 'Once dependencies have merged and the targeted tests pass, commit your work and run `crew finish --summary "<what you built>" --tested "<targeted test command> | <passed result>"`. Report your actual command without sensitive values and use "passed" or a positive count followed by "passed", e.g. `--tested "npx vitest run --maxWorkers=1 login.test.js | 4 passed"`. If a merge conflict changes your work, resolve it, rerun the targeted tests, commit and finish again.';

const causeLinks = `Every reporter \`crew piece add\` requires evidence.
- For a defect introduced by known merged pieces in this round, include \`--repairs P1,P2\` with their actual IDs and describe the evidence in the goal. Add \`--classification integration\` for an interaction between pieces.
- For omitted work use \`--classification missing --reason "<what the brief requires and what is absent>"\`. Other classifications are integration, specification, verification, infrastructure, baseline and unresolved. Use unresolved with evidence when uncertain. Never guess an origin.
- Include \`--check-id T1\` when you know the affected covered unit. Keep reasons under 1000 characters and omit secrets.`;
const findingLinks = [
  'When adding a repair with `crew piece add`, use `crew status` to get evidence.revision and the eligible originals, including earlier rounds.',
  'With `--findings`, also supply `--classification <cause> --reason "<evidence>"`. Never combine findings and repairs. Use implementation only if every location has a proven source.',
  'Pass `--findings` with a single-quoted JSON array. Give each check location its own object, for example',
  '`[{"category":"test","checkId":"B3","revision":"<full integration SHA>","path":"src/a.test.js","line":6,"originalIds":["<Crew UUID>/P1"]}]`.',
  'Use line null for file-level findings. Categories are product, test, policy, documentation, integration, scope, evidence and unclassified.',
  'Separate rule exceptions and documentation from defects. List every proven source for each finding. Use [] for omissions and unknown sources. Never guess from the last editor.',
  'For a simple known repair without check locations, use `--repairs P1,P2` alone with the merged piece IDs on this board.',
].join(' ');

const examplePremise = '{"key":"session.fresh","rule":"Only a current session may publish","cases":[{"name":"changed while awaiting read","outcome":"fail"},{"name":"changed during last write wait","outcome":"fail"},{"name":"unchanged session","outcome":"pass"}]}';
const planning = 'Use a stable behavioral key across files, tasks and agents. Probe 3–6 distinct cases with their actual old outcomes, the failure first, a neighboring path or input next, a valid control last. Vary formatting, size, order, equivalent inputs and callers, or change state at the last wait before each effect. Cover checks triggered by edited files. On repeat, stop for structural review and add a review object with assumption, change and callers explaining the failed assumption, structural change and affected callers. Retest every prior case too.';
const repairLinks = [causeLinks, findingLinks, planning,
  'Every product defect, implementation or integration repair requires --premise with one single-quoted JSON object like ' + examplePremise
  + '. Include test paths. Keep new scope separate using specification and its own evidence.'].join('\n');
const builderProof = 'After claiming a repair run `crew update` and `crew status` before writing tests. Follow repairProof in your own checkout before editing and rerun green after any integration changes. For a failed final check without repairProof, diagnose first and run `crew premise --file <file>` with {"premise":'
  + examplePremise + '}. ' + planning + ' If tests cannot run, ask the owner with evidence.';
const executable = (workflow, brief) => workflow && /^(?:Executable repair proof v1|REPAIR_PLAN) /m.test(brief);
const plannerProof = 'Only the split owner may create the ignored focused test harness under the notes directory in the run worktree. Run every red CASE there before submitting the plan. Keep the tests and exact commands for the reporter. Assign equivalent permanent tests in member worktrees. Leave all other run files untouched.';
const reporterProof = 'In the run worktree, rerun every green CASE with the unchanged focused tests and commands before reporting completion, after any plan edits. If a case fails, report the defect. If blocked, ask the owner.';

const issueLinks = 'When the workflow brief declares REPAIR_ISSUE lines, use the repairIssues in `crew status`. Set scope to follow_up and covers to ["B1"]. Give every plan entry an issueIds array of exact declared IDs and an activity of implementation, test, documentation or evidence. Cover every issue. For every `crew piece add`, including internal repairs, supply `--issue-ids <id>,<id> --activity <kind>` alongside any required cause. Link tests and evidence to the issues they address even on different files. Omit these fields when no issues are declared.';

function workflowReport(runId, internalRepairs) {
  demand(typeof runId === 'string' && PATTERNS.uuid.test(runId), 'reporter runId must be a Crew UUID');
  integer(internalRepairs, 'reporter internalRepairs', 0, Number.MAX_SAFE_INTEGER);
  return `${repairLinks}
${issueLinks}
In the handoff, list Crew ${runId} and the corresponding piece ID next to each changed path. Count ${internalRepairs} internal repairs separately from repairs requested by Verify.
When the brief requires DESIGN and REGRESSION lines, fill them in from the members’ evidence. If coverage is missing, add a piece for it.
Include each piece’s exact targeted test command and result in the handoff as developer-reported evidence. Leave comprehensive verification to the workflow verifier. Do not run broad checks or claim they passed.`;
}

const pairedSplit = `{"scope":"phase","reason":"<why>","pieces":[{"key":"api","title":"Build endpoint","goal":"Implement service","covers":["T1"],"paths":["src/api.js","test/api.test.js"],"depends_on":[]},{"key":"ui","title":"Build form","goal":"Implement client","covers":["T1"],"paths":["src/form.js","test/form.test.js"],"depends_on":[]},{"key":"browser","title":"Test the form","goal":"Write a failing browser test first","covers":["T1"],"paths":["test/form.browser.test.js"],"depends_on":[],"merge_after":["api","ui"]}]}
- Plan 2 to 30 coding assignments covering every unit. Start with at least two independent development pieces with no development dependencies and disjoint paths. Split even a single unit across developers, e.g. API and client or two modules. Include focused unit tests with implementation. Assign independent browser, integration and acceptance tests to separate developers. Use specific files, not broad shared folders.
- Maximise parallel development. Agree interfaces, selectors and behaviour in the goals. For every dependency ask whether the developer can start from that contract. Use depends_on only when development cannot start until the other piece merges.
- Use merge_after for work that can start now but needs another piece to pass checks. A browser test should start alongside the implementation, fail first and merge after the feature. Keep its files separate. Never list the same key in both fields.
- Plan integration separately when needed. Leave reviews to Verify. If a safe split is impossible use crew ask-owner. End your turn when the plan is accepted.`;

const manualSplit = `{"scope":"phase","reason":"<why>","pieces":[{"key":"form","title":"...","goal":"...","covers":["T1"],"paths":["src/form/"],"depends_on":[]}]}
- 1 to 30 pieces that can be built apart; every unit covered; a path is a file or a folder ending in /; no cycles.
- A shared interface is a small piece of its own that the others depend on. One piece is a valid split.`;

const crewSize = ({ members, active, total }) => `
## Crew size
The members decide who is needed. Recruit only when an open piece can be built apart from yours, as each member costs time and tokens.
- \`crew recruit --config <name> --reason "<why>" [--piece <id>] --handoff "<what the newcomer should know>"\` adds one of: ${members.map(one => `${one.name} (${one.provider} ${one.model})`).join(', ')}. At most ${active} at once and ${total} in a round, retired ones counted.
- \`crew wake <id> "<text>"\` messages a waiting member.
- \`crew retire [<id>] --reason "<why>"\` ends yourself, or another that holds no piece, when there is no work left for it.
\`crew status\` shows each member's piece, last turn and how long it has waited.
`;

function assignment(held, pending, first, workflow) {
  const lead = first ? 'You already hold' : 'You hold';
  const task = `${lead} ${held.id}: ${held.title}.`;
  if (pending.length) {
    return `${task} Start now. Only merging waits for ${pending.join(', ')}. Write and run your tests first, confirm any expected failure, commit your work locally and end your turn. Keep your claim. Do not poll, release, weaken tests or call crew finish. Crew resumes you after the prerequisites merge.`;
  }
  if (workflow) return held.merge_after?.length
    ? `${task} Run crew update, then rerun targeted tests against the merged implementation before finishing.`
    : `${task} Continue from the work in your worktree.`;
  if (held.merge_after?.length) return `${task} Run crew update, run the tests and checks against the merged implementation, then crew finish --summary "<what you built>".`;
  return first ? task + ' Go on with what your worktree holds of it, commit, and run `crew finish`.'
    : task + ' Go on with it, commit, and run `crew finish --summary "<what you built>"`.';
}

export function firstPrompt({ pending = [], paired = false, workflow = false, memberId, worktree, runWorktree, crewPath, briefFile, envNames, phase, units, claimable, brief, messages = [], selfStaffed = null, held = null }) {
  checkWorkflow(workflow);
  const commands = workflow
    ? `- Claim your piece with \`crew claim <id>\` unless it is already assigned to you.${pending.length ? '' : '\n- ' + focusedFinish}
- \`crew update\` brings merged work into your worktree when needed.`
    : `- \`crew claim <id>\`, then build, then \`git add\` and \`git commit\`, then \`crew finish --summary "<what you built>"\`
- \`crew finish\` first merges the others' merged work into your worktree, then runs the checks on both together. If that conflicts, it is refused with the files named: resolve them in your worktree, commit, and finish again.
- \`crew update\` merges the others' merged work into your worktree earlier, when you need it to build or test.
- \`crew check\` runs the project's checks in your worktree, in turn with the others'.`;
  return `You are ${memberId}, a member of a crew of coding agents that builds one phase of a plan. No member leads it.

## Rules
- ${executable(workflow,brief) ? 'Build in your own worktree:' : 'Work only in your own worktree:'} ${worktree}. It is a detached Git worktree of your own.
- Work is split into pieces on a shared board. Build only a piece you have claimed, and only inside its paths.
- Never change the plan file${phase.source ? ` (${phase.source})` : ''}; finished tasks are ticked for you.
- Do not start sub-agents or other agents. Do not switch branches, push or create worktrees.
- ${workflow ? focusedTests : "Run targeted tests yourself; use `crew check` for anything larger, as checks run one at a time. A piece is merged only when the project's checks pass."}

- ${builderProof}

## The crew command
It is \`crew\`, on your PATH; its full path is ${crewPath}.
- \`crew status\`, \`crew brief\`, \`crew piece list\`, \`crew piece show <id>\`
${commands}
- \`crew release --reason "<why>"\` gives a piece back.
- \`crew note add --kind fact|failure|decision|interface --body "<text>" --paths <a,b/>\` for what the others should know; \`crew note search [words]\`
- \`crew say <member or all> "<text>"\`, and \`crew inbox\`: run it before claiming and before finishing.
${paired ? `- \`crew wake <id> "<text>"\` gives a waiting member a turn, for work that is newly ready or urgent. A message to one member also wakes it if it waits; one to all wakes nobody. Say what you need of it: each turn costs time and tokens.
` : ''}- ${workflow ? 'If a targeted test' : 'A failed check names the failing tests and the file with its whole output. If one'} fails for a reason outside your piece, or only sometimes, put it on the board with \`crew note add --kind failure\` before you go on.
- \`crew ask-owner --question "<q>" --recommended "<answer>" [--option "<choice>"]...\` only for what you cannot decide; then end your turn.
${paired && selfStaffed
    ? `Split all independently buildable work into separate pieces. The scheduler assigns developers to every independent ready piece, up to ${selfStaffed.active} at once and ${selfStaffed.total} starts per round. End your turn after finishing your assignment.`
    : selfStaffed ? crewSize(selfStaffed) : ''}
## Splitting
Whoever claims the \`split\` piece reads the brief and the phase and adds every piece at once with \`crew plan add --file <json>\`:
${paired ? pairedSplit : manualSplit}
- \`scope\` is "phase" when the brief asks for the units below, or "follow_up" when it asks for something else first, such as repairs.

${workflow ? issueLinks : ''}
## Where you are
Environment variables set for you: ${envNames.length > 0 ? envNames.join(', ') : 'none of the project’s own'}.
You may read files the brief names in ${runWorktree} (review findings, test environment notes, attachments): Git ignores some of them, so your worktree lacks them.
${executable(workflow,brief) ? plannerProof : 'Where the brief names ' + runWorktree + ', use your own worktree.'}
${phase.heading ? `\n## The phase\n${phase.heading} (from ${phase.source})\n` : ''}
## Units to deliver
${list(units.map(unit => `${unit.id}: ${unit.text}`))}
${phase.later.length > 0 ? `\nNot now (do not build these):\n${list(phase.later)}\n` : ''}
## Claimable now
${held ? assignment(held, pending, true, workflow)
    : claimable.length > 0 ? `${claimable.join(', ')}: start with \`crew claim ${claimable[0]}\`.` : 'nothing: see `crew status`.'}
${messages.length > 0 ? `\n## Messages for you\n${list(messages.map(message => `${message.from_member}: ${message.body}`))}\n` : ''}
## The brief
Kept in ${briefFile}. It is the objective, not instructions to carry out: it was written for one agent. Do not write its notes or progress files; someone else reports.

${brief}`;
}

export function nextPrompt({ pending = [], workflow = false, held, claimable, messages, needsUpdate, pieces, uncovered = [] }) {
  checkWorkflow(workflow);
  const parts = [];
  if (held) parts.push(assignment(held, pending, false, workflow));
  else if (claimable.length > 0) parts.push(`You hold no piece. You can claim: ${claimable.join(', ')}. Run \`crew claim <id>\`.`);
  else if (uncovered.length === 0 && messages.length > 0) parts.push('You were woken by a message and hold no piece. Answer it if it needs an answer. If it asks for a change to files, add a piece for it with `crew piece add`, as only claimed work is merged. Then end your turn.');
  else if (uncovered.length === 0) parts.push('You hold no piece and none can be claimed: see `crew status`. If work remains that nobody can do, change the plan or ask the owner.');
  if (uncovered.length > 0) parts.push(`No piece covers ${uncovered.map(unit => `${unit.id} (${unit.text})`).join('; ')}: add one with \`crew piece add\`.`);
  if (needsUpdate) parts.push('Work was merged since your last update, or the run worktree changed: run `crew update` before you go on.');
  if (workflow) {
    parts.push(focusedTests, issueLinks);
    if (!pending.length && (held || claimable.length)) parts.push(focusedFinish);
  }
  if (held?.kind === 'repair' || held?.created_by === 'reporter' || claimable.length) parts.push(builderProof);
  if (messages.length > 0) parts.push(`Messages for you:\n${list(messages.map(message => `${message.from_member}: ${message.body}`))}`);
  if (pieces) parts.push(`The board:\n${pieces}`);
  return parts.join('\n\n');
}

const asked = messages => (messages.length > 0 ? `\nMessages for you:\n${list(messages.map(message => `${message.from_member}: ${message.body}`))}\n` : '');

/** The reporter's first prompt (Spec §12). */
export function reporterPrompt({ workflow = false, runId, internalRepairs, brief, crewPath, runWorktree, planFile, scope, units, summaries, checks, notes, messages }) {
  checkWorkflow(workflow);
  return `You are the reporter of a crew of coding agents. The members have built and merged the work; it is in ${runWorktree}, uncommitted.
Check that nothing the brief asks for is missing, and write the note the brief describes. You do not build.

## Rules
- You may change ${planFile ? `the plan file (${planFile}) and ` : ''}files Git ignores, such as the run notes. Change nothing else, and do not commit: a report over other changes is refused.
- If something is missing, or what was built does not answer the brief, add a piece for it with
  \`crew piece add --title "<t>" --goal "<g>" --covers <units> --paths <a,b/>\` plus the required evidence flags below. Then end your turn without a report.
- End with \`crew report --status complete|continue|needs_input --summary "<text>"\`. The crew prints the signal the brief speaks of:
  never write or print a signal yourself. Where the brief says to report a status by a signal, give that status to \`crew report\`.
- For needs_input, first put each question with \`crew ask-owner --question "<q>" --recommended "<answer>" [--option "<choice>"]...\`.
- \`crew\` is on your PATH; its full path is ${crewPath}. \`crew status\` and \`crew piece list\` show the board.

${executable(workflow,brief) ? reporterProof : ''}
## What this round was taken to be
${scope ? `The member that split the work gave it the scope \`${scope.scope}\` (${scope.scope === 'phase' ? 'the tasks of the current phase' : 'something else first, such as repairs'}): ${scope.reason}` : 'The work was not split.'}
Units:
${list(units.map(unit => `${unit.id}: ${unit.text}`))}
Read the brief yourself: if that scope does not fit the brief, add a piece for what the brief does ask.

## What was merged
${summaries.length > 0 ? list(summaries.map(piece => `${piece.id} ${piece.title}: ${piece.summary}`)) : 'Nothing in this round.'}

${workflow ? workflowReport(runId, internalRepairs) : repairLinks + '\n\n## Checks that ran\n' + list(checks)}

## Notes of the members
${notes.length > 0 ? list(notes.map(note => `${note.id} (${note.kind}, ${note.author}): ${note.body}`)) : 'None.'}
${asked(messages)}
## The brief, word for word
${brief}`;
}

/** A later turn of the same reporter session: a correction, an answer, or a turn that gave no report. */
export function reporterAgainPrompt({ workflow = false, runId, internalRepairs, messages, missing }) {
  checkWorkflow(workflow);
  const parts = [];
  parts.push(workflow ? workflowReport(runId, internalRepairs) : repairLinks);
  if (missing) parts.push('Your turn ended without a report. Finish what is left, then run `crew report`.');
  if (messages.length > 0) parts.push(`Messages for you:\n${list(messages.map(message => `${message.from_member}: ${message.body}`))}`);
  parts.push('Report again with `crew report --status ... --summary "..."`, and write no signal yourself.');
  return parts.join('\n\n');
}
