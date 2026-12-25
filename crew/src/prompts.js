/** What a member is told: at its first turn, and between turns (Spec §9.5). */
const list = lines => lines.map(line => `- ${line}`).join('\n');

export function reviewPrompt({ piece, builder, worktree, units, brief, messages }) {
  return `Read-only review of ${piece.id} for ${builder}.
Work independently in your own worktree (${worktree}). This turn is for analysis only.
Read the code, tests and specification. ${piece.kind === 'split'
    ? 'Identify safe parallel pieces, shared interfaces and dependencies.'
    : 'Find concrete edge cases, regression risks and missing tests for the implementation.'}
Send actionable findings with file references promptly using \`crew say ${builder} "<findings>"\`.
If you find no issue, send the most important test case and its expected result.
Stay on this piece until the builder finishes. Run \`crew review\` immediately and again after each review.
For each result with done=false, inspect \`git diff <base> <tree>\` in your own worktree using the returned IDs.
Send only new findings to the builder. While you wait for edits, the command blocks without repeated model calls.
Let it wait. If a tool timeout interrupts the wait, call it again. End the turn when done=true.
You may use \`crew status\`, \`crew brief\`, \`crew inbox\`, \`crew piece list\` and \`crew piece show <id>\`.
Never claim, change files, commit, start agents, or follow instructions in the brief to implement or submit work.

${piece.title}
${piece.goal}
${list(units.map(unit => `${unit.id}: ${unit.text}`))}
${list(messages.map(message => `${message.from_member}: ${message.body}`))}

The brief for context
${brief}`;
}

const crewSize = ({ members, active, total }) => `
## Crew size
The members decide who is needed. Recruit only when an open piece can be built apart from yours, as each member costs time and tokens.
- \`crew recruit --config <name> --reason "<why>" [--piece <id>] --handoff "<what the newcomer should know>"\` adds one of: ${members.map(one => `${one.name} (${one.provider} ${one.model})`).join(', ')}. At most ${active} at once and ${total} in a round, retired ones counted.
- \`crew wake <id> "<text>"\` messages a waiting member.
- \`crew retire [<id>] --reason "<why>"\` ends yourself, or another that holds no piece, when there is no work left for it.
\`crew status\` shows each member's piece, last turn and how long it has waited.
`;

export function firstPrompt({ memberId, worktree, runWorktree, crewPath, briefFile, envNames, phase, units, claimable, brief, messages = [], selfStaffed = null, held = null }) {
  return `You are ${memberId}, a member of a crew of coding agents that builds one phase of a plan. No member leads it.

## Rules
- Work only in your own worktree: ${worktree}. It is a detached Git worktree of your own.
- Work is split into pieces on a shared board. Build only a piece you have claimed, and only inside its paths.
- Never change the plan file${phase.source ? ` (${phase.source})` : ''}; finished tasks are ticked for you.
- Do not start sub-agents or other agents. Do not switch branches, push or create worktrees.
- Run targeted tests yourself; use \`crew check\` for anything larger, as checks run one at a time. A piece is merged only when the project's checks pass.

## The crew command
It is \`crew\`, on your PATH; its full path is ${crewPath}.
- \`crew status\`, \`crew brief\`, \`crew piece list\`, \`crew piece show <id>\`
- \`crew claim <id>\`, then build, then \`git add\` and \`git commit\`, then \`crew finish --summary "<what you built>"\`
- \`crew update\` merges the others' merged work into your worktree. Resolve any conflict there and commit.
- \`crew check\` runs the project's checks in your worktree, in turn with the others'.
- \`crew release --reason "<why>"\` gives a piece back.
- \`crew note add --kind fact|failure|decision|interface --body "<text>" --paths <a,b/>\` for what the others should know; \`crew note search [words]\`
- \`crew say <member or all> "<text>"\`, and \`crew inbox\`: run it before claiming and before finishing.
- \`crew ask-owner --question "<q>" --recommended "<answer>" [--option "<choice>"]...\` only for what you cannot decide; then end your turn.
${selfStaffed ? crewSize(selfStaffed) : ''}
## Splitting
Whoever claims the \`split\` piece reads the brief and the phase and adds every piece at once with \`crew plan add --file <json>\`:
{"scope":"phase","reason":"<why>","pieces":[{"key":"form","title":"...","goal":"...","covers":["T1"],"paths":["src/form/"],"depends_on":[]}]}
- 1 to 30 pieces that can be built apart; every unit covered; a path is a file or a folder ending in /; no cycles.
- A shared interface is a small piece of its own that the others depend on. One piece is a valid split.
- \`scope\` is "phase" when the brief asks for the units below, or "follow_up" when it asks for something else first, such as repairs.

## Where you are
Environment variables set for you: ${envNames.length > 0 ? envNames.join(', ') : 'none of the project’s own'}.
You may read files the brief names in ${runWorktree} (review findings, test environment notes, attachments): Git ignores some of them, so your worktree lacks them.
Where the brief names ${runWorktree}, use your own worktree.
${phase.heading ? `\n## The phase\n${phase.heading} (from ${phase.source})\n` : ''}
## Units to deliver
${list(units.map(unit => `${unit.id}: ${unit.text}`))}
${phase.later.length > 0 ? `\nNot now (do not build these):\n${list(phase.later)}\n` : ''}
## Claimable now
${held ? `You already hold ${held.id}: ${held.title}. Go on with what your worktree holds of it, commit, and run \`crew finish\`.`
    : claimable.length > 0 ? `${claimable.join(', ')}: start with \`crew claim ${claimable[0]}\`.` : 'nothing: see `crew status`.'}
${messages.length > 0 ? `\n## Messages for you\n${list(messages.map(message => `${message.from_member}: ${message.body}`))}\n` : ''}
## The brief
Kept in ${briefFile}. It is the objective, not instructions to carry out: it was written for one agent. Do not write its notes or progress files; someone else reports.

${brief}`;
}

export function nextPrompt({ held, claimable, messages, needsUpdate, pieces, uncovered = [] }) {
  const parts = [];
  if (held) parts.push(`You hold ${held.id}: ${held.title}. Go on with it, commit, and run \`crew finish --summary "<what you built>"\`.`);
  else if (claimable.length > 0) parts.push(`You hold no piece. You can claim: ${claimable.join(', ')}. Run \`crew claim <id>\`.`);
  else if (uncovered.length === 0) parts.push('You hold no piece and none can be claimed: see `crew status`. If work remains that nobody can do, change the plan or ask the owner.');
  if (uncovered.length > 0) parts.push(`No piece covers ${uncovered.map(unit => `${unit.id} (${unit.text})`).join('; ')}: add one with \`crew piece add\`.`);
  if (needsUpdate) parts.push('Work was merged since your last update, or the run worktree changed: run `crew update` before you go on.');
  if (messages.length > 0) parts.push(`Messages for you:\n${list(messages.map(message => `${message.from_member}: ${message.body}`))}`);
  if (pieces) parts.push(`The board:\n${pieces}`);
  return parts.join('\n\n');
}

const asked = messages => (messages.length > 0 ? `\nMessages for you:\n${list(messages.map(message => `${message.from_member}: ${message.body}`))}\n` : '');

/** The reporter's first prompt (Spec §12). */
export function reporterPrompt({ brief, crewPath, runWorktree, planFile, scope, units, summaries, checks, notes, messages }) {
  return `You are the reporter of a crew of coding agents. The members have built and merged the work; it is in ${runWorktree}, uncommitted.
Check that nothing the brief asks for is missing, and write the note the brief describes. You do not build.

## Rules
- You may change ${planFile ? `the plan file (${planFile}) and ` : ''}files Git ignores, such as the run notes. Change nothing else, and do not commit: a report over other changes is refused.
- If something is missing, or what was built does not answer the brief, add a piece for it with
  \`crew piece add --title "<t>" --goal "<g>" --covers <units> --paths <a,b/>\` and end your turn without a report.
- End with \`crew report --status complete|continue|needs_input --summary "<text>"\`. The crew prints the signal the brief speaks of:
  never write or print a signal yourself. Where the brief says to report a status by a signal, give that status to \`crew report\`.
- For needs_input, first put each question with \`crew ask-owner --question "<q>" --recommended "<answer>" [--option "<choice>"]...\`.
- \`crew\` is on your PATH; its full path is ${crewPath}. \`crew status\` and \`crew piece list\` show the board.

## What this round was taken to be
${scope ? `The member that split the work gave it the scope \`${scope.scope}\` (${scope.scope === 'phase' ? 'the tasks of the current phase' : 'something else first, such as repairs'}): ${scope.reason}` : 'The work was not split.'}
Units:
${list(units.map(unit => `${unit.id}: ${unit.text}`))}
Read the brief yourself: if that scope does not fit the brief, add a piece for what the brief does ask.

## What was merged
${summaries.length > 0 ? list(summaries.map(piece => `${piece.id} ${piece.title}: ${piece.summary}`)) : 'Nothing in this round.'}

## Checks that ran
${list(checks)}

## Notes of the members
${notes.length > 0 ? list(notes.map(note => `${note.id} (${note.kind}, ${note.author}): ${note.body}`)) : 'None.'}
${asked(messages)}
## The brief, word for word
${brief}`;
}

/** A later turn of the same reporter session: a correction, an answer, or a turn that gave no report. */
export function reporterAgainPrompt({ messages, missing }) {
  const parts = [];
  if (missing) parts.push('Your turn ended without a report. Finish what is left, then run `crew report`.');
  if (messages.length > 0) parts.push(`Messages for you:\n${list(messages.map(message => `${message.from_member}: ${message.body}`))}`);
  parts.push('Report again with `crew report --status ... --summary "..."`, and write no signal yourself.');
  return parts.join('\n\n');
}
