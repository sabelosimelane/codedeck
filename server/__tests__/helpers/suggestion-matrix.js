// One table of what next prompt suggestions must do, read by the server and the client test of the same
// name, so that both sides are held to the same providers, reasons, identities and words. Plain data
// without imports: it loads in Node and in jsdom. Everything in it is invented.
//
// What is recorded is written out, never computed from the code under test.

export const MATRIX_ID = '11111111-1111-4111-8111-111111111111';
export const MATRIX_RULES = 'Reproduce a defect before fixing it.\n';
export const MATRIX_TURNS = [
  ['Find the leak.', 'It is the timer.'],
  ['Do not push anything', 'Understood.'],
  ['Fix it', 'Fixed the timer.'],
];
/** The packet every provider has to give for those turns: the same whatever the CLI wrote. */
export const MATRIX_PACKET = {
  objective: 'Find the leak.',
  exchanges: [
    { user: 'Find the leak.', assistant: 'It is the timer.' },
    { user: 'Do not push anything', assistant: 'Understood.' },
  ],
  currentRequest: 'Fix it',
  latestReply: 'Fixed the timer.',
  instructions: [{ path: 'AGENTS.md', text: 'Reproduce a defect before fixing it.\n' }],
};

const without = (row, change) => {
  const copy = structuredClone(row);
  change(copy);
  return copy;
};
const dropOne = found => rows => rows.filter((row, index) => index !== rows.findIndex(found));

/**
 * Per provider:
 * - `conversationId`: as recorded; `{cwd}` stands for the folder of the test.
 * - `latest`: identity and place of the last turn, as the CLI's own record numbers them. `earlier`: the
 *   same with only the first two turns.
 * - `missing`: the one field or record taken out of the complete fixture, by `rows` of the JSONL log,
 *   `sidecar` (the JSON beside it), `sql` or `text`, and the `reason` it is withheld for.
 * - `suggestion`: what the invented advisor says for it.
 */
export const PROVIDER_MATRIX = {
  claude: {
    conversationId: MATRIX_ID,
    latest: { turnId: 'row-8', ordinal: 42 },
    earlier: { turnId: 'row-5', ordinal: 30 },
    missing: {
      field: 'text of the last reply',
      rows: rows => rows.map(row => (row.message?.id === 'final-2' ? without(row, copy => { copy.message.content = []; }) : row)),
      reason: 'missing_reply',
    },
    suggestion: 'Run the leak test ten times.',
  },
  codex: {
    conversationId: MATRIX_ID,
    latest: { turnId: 'turn-2', ordinal: 14 },
    earlier: { turnId: 'turn-1', ordinal: 9 },
    missing: {
      field: 'text of the first request',
      rows: rows => rows.map(row => (row.payload.turn_id === 'turn-0' && row.payload.item?.type === 'UserMessage'
        ? without(row, copy => { copy.payload.item.content = []; }) : row)),
      reason: 'missing_objective',
    },
    suggestion: 'Show the failing timer on the base branch.',
  },
  cursor: {
    conversationId: MATRIX_ID,
    latest: { turnId: `${MATRIX_ID}:9`, ordinal: 14 },
    earlier: { turnId: `${MATRIX_ID}:5`, ordinal: 9 },
    missing: { field: 'first record, with the original request', rows: rows => rows.slice(1), reason: 'missing_objective' },
    suggestion: 'Add a test that fails without the fix.',
  },
  agy: {
    conversationId: MATRIX_ID,
    latest: { turnId: `${MATRIX_ID}:6`, ordinal: 26 },
    earlier: { turnId: `${MATRIX_ID}:3`, ordinal: 17 },
    missing: { field: 'step 0, with the original request', rows: rows => rows.filter(row => row.step_index !== 0), reason: 'missing_objective' },
    suggestion: 'Explain why the timer was never cleared.',
  },
  opencode: {
    conversationId: 'ses_11111111',
    latest: { turnId: 'msg_11111111n2', ordinal: 8 },
    earlier: { turnId: 'msg_11111111n1', ordinal: 5 },
    missing: { field: 'text part of the last reply', sql: "DELETE FROM part WHERE id = 'prt_msg_11111111n2b'", reason: 'missing_reply' },
    suggestion: 'List the other timers of this module.',
  },
  muse: {
    conversationId: MATRIX_ID,
    latest: { turnId: 'run-2', ordinal: 8 },
    earlier: { turnId: 'run-1', ordinal: 5 },
    missing: {
      field: 'record that links the second request to its run',
      rows: dropOne(row => row.payload_type === 'runtime.user_intent.materialized' && row.payload.intent_id === 'intent-1'),
      reason: 'incomplete_history',
    },
    suggestion: 'Compare the memory before and after the fix.',
  },
  kiro: {
    conversationId: MATRIX_ID,
    latest: { turnId: `${MATRIX_ID}:p2`, ordinal: 50 },
    earlier: { turnId: `${MATRIX_ID}:p1`, ordinal: 34 },
    missing: {
      field: 'message id of the second reply in the end of its turn',
      sidecar: sidecar => without(sidecar, copy => { copy.session_state.conversation_metadata.user_turn_metadatas[1].message_ids.pop(); }),
      reason: 'incomplete_history',
    },
    suggestion: 'Check whether the timer leaks on reconnect.',
  },
  aider: {
    conversationId: '{cwd}/.aider.11111111-1111-4111-8111-111111111111.md#2026-01-02 03:04:01',
    latest: { turnId: '{cwd}/.aider.11111111-1111-4111-8111-111111111111.md#2026-01-02 03:04:01:16', ordinal: 90 },
    earlier: { turnId: '{cwd}/.aider.11111111-1111-4111-8111-111111111111.md#2026-01-02 03:04:01:10', ordinal: 66 },
    missing: { field: 'last reply', text: text => text.replace('\nFixed the timer.\n\n', ''), reason: 'missing_reply' },
    suggestion: 'Undo the fix once and see the test fail.',
  },
};

/** Every reason, the state it belongs to and what the owner reads. */
export const REASON_MATRIX = {
  unbound_session: { state: 'withheld', words: 'Conversation of this terminal not identified' },
  missing_objective: { state: 'withheld', words: 'Original request missing' },
  incomplete_history: { state: 'withheld', words: 'Conversation history incomplete' },
  missing_reply: { state: 'withheld', words: 'Latest reply missing' },
  instructions_unavailable: { state: 'withheld', words: 'Project instructions could not be read' },
  unsafe_context: { state: 'withheld', words: 'Conversation may contain a secret' },
  context_too_large: { state: 'withheld', words: 'Conversation too long to send' },
  setup_required: { state: 'failed', words: 'The advisor needs setup in Settings → Agents' },
  agent_unavailable: { state: 'failed', words: 'The advisor is not available' },
  invalid_data: { state: 'failed', words: 'Stored data could not be used' },
  timeout: { state: 'failed', words: 'The advisor took too long' },
  execution_failed: { state: 'failed', words: 'The advisor failed' },
  invalid_reply: { state: 'failed', words: 'The advisor gave an unusable answer' },
};

/** Every state: whether there is a bar, and whether its buttons can be used. */
export const STATE_MATRIX = {
  inactive: { bar: false, buttons: false },
  waiting: { bar: false, buttons: false },
  withheld: { bar: true, buttons: false },
  pending: { bar: true, buttons: false },
  visible: { bar: true, buttons: true },
  finished: { bar: false, buttons: false },
  failed: { bar: true, buttons: false },
};

/** Suggested texts at the edge of what is allowed, and those neither side may take. */
export const ACCEPTED_TEXTS = {
  'one character': 'x',
  '500 characters of two UTF-16 units': '🐈'.repeat(500),
  'markup, which is only text': 'Remove <b>it</b> & "quote" it.',
};
export const REFUSED_TEXTS = {
  empty: '',
  blank: '   ',
  'space around it': ' Run the test.',
  'a line feed': 'Run the test.\nThen push.',
  'a carriage return': 'Run the test.\rThen push.',
  'an escape sequence': 'Run \u001b[31mthe test.',
  'a C1 control': 'Run \u009bthe test.',
  'a line separator': 'Run the test.\u2028Then push.',
  'a paragraph separator': 'Run the test.\u2029Then push.',
  'a bidi override': 'Run \u202ethe test.',
  'a bidi isolate': 'Run \u2066the test.',
  'half a character': 'Run \ud83d the test.',
  '501 characters': 'x'.repeat(501),
  'something that is no text': 7,
};
