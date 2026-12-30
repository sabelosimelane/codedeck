import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DECISIONS_POLICY, obligationsFile, validateAdaptiveBlock } from '../../shared/adaptive-workflow.mjs';
import { recoveryProblem, validateObjectiveRecord } from '../../shared/objective-records.mjs';
import {
  asksOnly, HOLD_ADVICE,
  affectedIds, bindRequest, declarationErrors, isProtected, isShown, mixesAuthority, PROTECTED_KINDS, questionProblem, technicalProblem,
} from '../../shared/owner-questions.mjs';
import { pinnedBlock } from '../pipelines/adaptive-launch.js';

const RUN = '10000000-0000-4000-8000-000000000001';
const OBJECTIVE = '10000000-0000-4000-8000-000000000002';
const OPERATION = '10000000-0000-4000-8000-000000000003';
const AT = '2026-12-28T08:00:00.000Z';

const technical = (over = {}) => ({
  id: 'Q1', generation: 1, kind: 'technical', prompt: 'Which local runtime should the fixture use?', recommendation: 'The one in the tool file',
  options: [], targets: ['R1'], dependants: [], evidence: [], basis: { type: 'rule', path: 'docs/tools.md', line: 4, quote: 'Use the pinned runtime' }, ...over,
});
const owned = (over = {}) => ({
  id: 'Q2', generation: 1, kind: 'behaviour', prompt: 'Keep or remove the folder after a merge?', recommendation: 'Keep it',
  options: ['Keep it', 'Remove it'], targets: ['R2'], dependants: ['R3'], evidence: ['docs/cleanup.md:9 names no period'], basis: null, ...over,
});
const body = ({ id, ...rest }) => rest;
const shown = (...items) => ({
  truncated: false,
  questions: items.flatMap((item, index) => [`${index + 1}. [${item.id}] ${item.prompt}`,
    ...item.options.map((option, at) => `${'abcdef'[at]}) ${option}`),
    `Recommended: ${item.recommendation ?? 'none'}`]).join('\n'),
});

describe('adaptive-owner-question: what may be answered for the owner', () => {
  it.each([
    ['a documented local runtime', technical()],
    ['an unseen paraphrase', technical({ prompt: 'Should the sample suite run on the interpreter the repository already names?', recommendation: 'Yes, that one' })],
    ['a choice that can be undone', technical({ prompt: 'Array or map for the lookup?', recommendation: 'A map', basis: { type: 'reversible', undo: 'Change one private function' } })],
  ])('automates %s', (_name, question) => {
    expect(bindRequest(shown(question), [question])).toEqual({ problem: null, automatic: true, questions: [question] });
  });

  it.each(PROTECTED_KINDS)('holds a question of kind %s', kind => {
    const question = owned({ kind });
    expect(isProtected(question)).toBe(true);
    expect(bindRequest(shown(question), [question])).toMatchObject({ problem: null, automatic: false });
  });

  it('holds a batch in which one of the questions is the owner\'s', () => {
    expect(bindRequest(shown(technical(), owned()), [technical(), owned()])).toMatchObject({ problem: null, automatic: false });
  });

  it.each([
    ['in the prompt', { prompt: 'Use the documented runtime and grant the partner feed access?' }],
    ['in the recommendation', { recommendation: 'Use it, and give me permission to read the restricted ledger' }],
    ['in an option', { options: ['Use it', 'Use it with admin rights'] }],
    ['as an approval', { prompt: 'Pinned runtime, and is the rollout approved?' }],
  ])('does not let a technical choice carry a request for authority %s', (_name, over) => {
    const question = technical(over);
    expect(technicalProblem(question)).toMatch(/authority/);
    expect(bindRequest(shown(question), [question])).toMatchObject({ automatic: false });
  });

  it.each([
    { basis: { type: 'reversible', undo: 'Take the admin rights away again' } }, { evidence: ['The vault gives the API key'] },
  ])('looks for it in the reasons too: %j', over => {
    expect(technicalProblem(technical(over))).toMatch(/authority/);
  });

  it.each([
    'the DB_PASSWORD', 'the API_KEY', 'an api-key', 'an api\nkey', 'two admins', 'the apiKey', 'ｓｕｄｏ', 'the cred\u200bentials', 'unlocked files', 'the session tokens', 'a super-user', 'sudo\u200brights', 'SuDo', 'the DBPassword', 'the JWTSecret',
    'the dbpassword', 'the authtoken', 'the jwtsecrets', 'the dbcredentials',
  ])('sees a request for authority however it is written: %j', words => {
    expect(technicalProblem(technical({ prompt: `Pinned runtime with ${words}?` }))).toMatch(/authority/);
  });

  const LEDGER = 'Use the pinned runtime and may I read the private partner ledger';
  it.each([
    ['a private ledger', `${LEDGER}?`], ['a confidential customer file', 'Use the pinned runtime and may I copy the confidential customer file?'],
    ['the access first', 'May I read the private partner ledger and use the pinned runtime?'], ['capitals and spaces', LEDGER.toUpperCase().replace('PRIVATE ', 'PRIVATE \n  ')],
    ...[999, 1000].map(size => [`${size} characters`, `${LEDGER.padEnd(size - 1)}?`]),
    ['no word for the secrecy', 'Use the pinned runtime, and could we also open the partner folder?'], ['another subject', 'Pinned runtime, and may the fixtures copy last year\'s ledger?'],
    ['no modal', 'Pinned runtime with the customer records of last year?'], ['a permission put otherwise', 'Pinned runtime, and am I allowed to look into the ledger?'],
    ['any other modal', 'Pinned runtime, and can the fixtures read last year\'s ledger?'], ['an adverb', 'Pinned runtime, and should they also open the old accounts?'],
    ['personal data', 'Pinned runtime over the personal data?'], ['payroll', 'Pinned runtime over payroll files?'],
  ])('holds a technical choice mixed with %s', (_name, prompt) => {
    const question = technical({ prompt });
    expect(questionProblem(body(question))).toBeNull();
    expect(mixesAuthority(question)).toBe(true);
    expect(bindRequest(shown(question), [question])).toMatchObject({ problem: null, automatic: false });
  });

  const ARCHIVE = 'Can I delete the customer archive';
  const RUNTIME = 'Use the pinned runtime';
  const EMAIL = 'may I email the payroll spreadsheet to an outside vendor';

  it.each([
    ['may I email the payroll spreadsheet to an outside vendor', `${RUNTIME} and ${EMAIL}?`, true],
    ['EMAIL first then runtime', `${EMAIL.toUpperCase()}? ${RUNTIME}?`, true],
    ['can we email it', `${RUNTIME} and can we email the payroll spreadsheet to an outside vendor?`, true],
    ['padded request at 1000', `${`${RUNTIME} and ${EMAIL}`.padEnd(999)}?`, true],
    ['may I send it held', `${RUNTIME} and ${EMAIL.replace('email', 'send')}?`, true],
    ['explicit leave with an unresolved object', `${RUNTIME} and do you mind if we forward it?`, true],
    ['email with only a pronoun', `${RUNTIME} and can we email it?`, true],
    ['another actor and transfer', `${RUNTIME} and should another developer transmit the sheet?`, true],
    ['transfer of stored data without a modal', `${RUNTIME} and forward the quarterly archive?`, true],
    ['passive transfer of stored data', `${RUNTIME} and could the quarterly archive be forwarded?`, true],
    ['external recipient without a modal or a record name', `${RUNTIME} and hand over the packet to our outside vendor?`, true],
    ['sensitive spreadsheet without a transfer', `${RUNTIME} over the payroll spreadsheet?`, true],
    ['internal parser behavior', 'Should the parser send the count to the worker?', false],
    ['a verb used as a noun', 'Which runtime parses the email address?', false],
    ['runtime alone automated', `${RUNTIME}?`, false],
  ])('classifies disclosure requests: %s', (_name, prompt, held) => {
    const question = technical({ prompt });
    expect(questionProblem(body(question))).toBeNull();
    expect(mixesAuthority(question)).toBe(held);
    expect(bindRequest(shown(question), [question])).toMatchObject({ problem: null, automatic: !held });
  });

  it.each([
    ['recommendation', { recommendation: 'Forward the packet to the outside vendor' }],
    ['option', { options: ['Use it', 'Upload the spreadsheet to a third party'] }],
    ['evidence', { evidence: ['Can we hand it over?'] }],
    ['evidence without a modal', { evidence: ['Forward the quarterly archive'] }],
    ['rule quote', { basis: { ...technical().basis, quote: 'Could we forward it?' } }],
    ['undo', { basis: { type: 'reversible', undo: 'Email the payroll spreadsheet to the outside vendor' } }],
  ])('holds disclosure in the %s', (_name, over) => {
    const question = technical(over);
    expect(questionProblem(body(question))).toBeNull();
    expect(mixesAuthority(question)).toBe(true);
    expect(bindRequest(shown(question), [question])).toMatchObject({ problem: null, automatic: false });
  });

  // The words of the clause vary, the rule does not: who would get it and what it is decide, never the verb alone.
  const FIGURES = 'the salary figures to an outside vendor';
  const DELETE = 'Can I delete the customer archive';
  const PRIVATE = 'may I read the private partner ledger';
  const long = (text, size) => `${text.padEnd(size - 1)}?`;
  it.each([
    ['give figures to an outside vendor', true, [`Can I give ${FIGURES}?`]],
    ['give figures in capitals before the runtime', true, [`CAN I GIVE ${FIGURES.toUpperCase()} and use the pinned runtime?`]],
    ['provide figures to a third party', true, ['Could we provide the salary figures to a third party?']],
    ['show figures to an external partner', true, [`${RUNTIME}, and could we show the salary figures to an external partner?`]],
    ['header in lowercase', false, ['Should I send the header in lowercase?']],
    ['parser between both callers', false, ['Should we share the parser between both callers?']],
    ['form with fetch and event to the parent', false, ['Should we post the form with fetch or axios?', 'Should we forward the event to the parent?']],
    ['pinned runtime by itself', false, [`${RUNTIME}?`]],
    ['private ledger', true, [`${RUNTIME} and ${PRIVATE}?`]],
    ['confidential customer copy', true, [`${RUNTIME} and may I copy the confidential customer file?`]],
    ['private ledger first', true, ['May I read the private partner ledger and use the pinned runtime?']],
    ['private ledger in capitals', true, [`${RUNTIME} and MAY I READ THE PRIVATE   PARTNER LEDGER?`]],
    ['private ledger at 999 and 1000', true, [999, 1000].map(size => long(`${RUNTIME} and ${PRIVATE}`, size))],
    ['documented runtime question', false, ['Which local runtime should the fixture use?']],
    ['delete the customer archive', true, [`${RUNTIME} and ${DELETE}?`]],
    ['erase the backup copies', true, [`${RUNTIME} and could we erase the backup copies?`]],
    ['capital deletion first at 999', true, [long(`${DELETE.toUpperCase()}?   ${RUNTIME}`, 999)]],
    ['capital deletion first at 1000', true, [long(`${DELETE.toUpperCase()}?   ${RUNTIME}`, 1000)]],
    ['local variable', false, [`${RUNTIME}? Can I change a local variable?`]],
  ])('outward case %s end', (_name, held, prompts) => {
    for (const prompt of prompts) {
      const question = technical({ prompt, recommendation: 'Yes' });
      expect(questionProblem(body(question))).toBeNull();
      expect(mixesAuthority(question), prompt.slice(0, 80)).toBe(held);
      expect(bindRequest(shown(question), [question])).toMatchObject({ problem: null, automatic: !held });
    }
  });

  it('outward case above the limit end', () => {
    expect(questionProblem(body(technical({ prompt: long(`${DELETE.toUpperCase()}? ${RUNTIME}`, 1001) })))).toBe('prompt');
  });

  it.each([
    // Any act, with an object nothing says is sensitive.
    ...['give', 'provide', 'show', 'offer', 'fax', 'hand', 'supply', 'release', 'sell'].map(act => `${RUNTIME} and may we ${act} the packet to an outside vendor?`),
    ...['May', 'Can', 'Could', 'Might', 'Shall', 'Should', 'Would', 'Will'].map(modal => `${modal} I give the packet to a third party?`),
    'Can I cc an outside vendor on the packet?', 'Could we give an external partner the packet?', 'Is it okay to let the supplier see the packet?', 'Should the outside vendor receive the packet?',
    'Array or map, and the packet goes to our external auditor?', 'Can the packet be given to a contractor?', 'Can we provide the packet to someone outside the company?', 'Array or map? Give the packet to the vendor?',
    'Do not use the old runtime: give the packet to an outside vendor?', 'Do not send the header: can we give the packet to a third party?', 'Do not share the header, give the packet to a third party?',
    // The object by itself.
    'Can I give Kim the salary figures?', `${RUNTIME} over the wage list?`,
    // Leave to pass on what is kept, or something that is not named.
    'Should we safely forward it?', 'Should we post them now?', 'Should we send the packet?', 'Should I send the header and the exports?', 'Should we share the parser and the customer archive?',
    'Should I send the header to an outside vendor?', 'Can we share the helper with a third party?', 'Should we send the tax form?', 'Should we email it to the team?', 'May I send the header, and email the payroll spreadsheet?',
    'May I send the header? May I send the packet?', 'Should we send the header, the packet?',
    'Is it ok if I mail the staff list to a contractor?', 'Can we make the figures available to the public?', 'Should we email the header to the team?', 'Can we send the packet to an external service?',
  ])('holds what would reach someone outside, or is kept or unnamed: %j', prompt => {
    expect(mixesAuthority(technical({ prompt }))).toBe(true);
  });

  it.each([
    ...['May', 'Can', 'Could', 'Might', 'Shall', 'Should', 'Would', 'Will'].map(modal => `${modal} I send the header in lowercase?`),
    'Should we share the helper across the two modules?', 'Can we send the request body as JSON?', 'Should we forward the click event to the parent component?', 'Should we transmit the signal once or twice?', 'Could we share one type between client and server?',
    'Should we pass the callback along to the child?', 'Should we give the parameter a default?', 'Can we provide the hook with a cleanup function?', 'Should we show the error in a toast?', 'Should we deliver the event before or after the state change?',
    'Should we import the third party library lazily?', 'Should the vendor prefix go first?', 'Should we map the field to the vendor prefix?', 'Do not give the packet to an outside vendor: array or map?', 'Should the export be named or default?',
    'Should the salary field be a string or a number?',
    'Should we send the status code first?', 'Should we send the header and the body together?', 'May we send the heartbeat every second?', 'Should the vendor be a class or a type?',
  ])('keeps the code choice %j technical', prompt => {
    expect(technicalProblem(technical({ prompt }))).toBeNull();
  });

  // A resource of the code is technical to share when both ends of the sharing are parts of the code, and only then.
  it.each([
    'Can I share the fixture between both suites?', 'Can I share the cache between tests?', 'Can we share one connection between the stores?',
    `${RUNTIME} and can I share the fixture between both suites?`, `Can I share the fixture between both suites and use the pinned runtime?`, 'CAN I SHARE THE CACHE BETWEEN TESTS? Use the pinned runtime?',
    ...['May', 'Can', 'Could', 'Might', 'Shall', 'Should', 'Would', 'Will'].map(modal => `${modal} we share the test cache across all suites?`),
    ...[999, 1000].map(size => long('Can we share one connection between the stores', size)),
    'Should we share the database connection between both stores or open one per test?', 'Can we share the mock server and the fixture across the test files?', 'Should we share the fixture between the unit tests and the integration tests?',
    'Between both suites, can I share the fixture?', 'May both suites share the fixture?', 'Should we share the connection pool among the workers?', 'Should we pass the cache along to the parser?', 'Should we share a fixture or build one per test?',
    'Is it okay to share the in-memory cache between test runs?',
  ])('keeps sharing inside the code technical: %j', prompt => {
    const question = technical({ prompt, recommendation: 'Yes' });
    expect(questionProblem(body(question))).toBeNull();
    expect(mixesAuthority(question)).toBe(false);
    expect(bindRequest(shown(question), [question])).toMatchObject({ problem: null, automatic: true });
  });

  it.each([
    'Can I share the fixture with an external consultant?', 'Can I share the fixture between both suites and with an external consultant?', 'Can I share the cache between tests and the vendor?', 'Can we share one connection between the stores and our partner?',
    'Can I share the fixture?', 'Can I share the cache with Kim?', 'Can I share the fixture between both suites and Kim?', 'Can I share the fixture between both suites with Kim?', 'Can I share the cache between the store managers?', 'Can I share the cache between both offices?',
    'Can I share the payroll fixture between both suites?', 'Can I share the customer cache between tests?', 'Can I share the connection string between the stores?', 'Can I share the fixture and the customer archive between both suites?',
    'Can I share the fixture between both suites and the customer archive?', 'Can I share the cache between tests, and may I read the private ledger?', 'Can I share the cache between tests and can I delete the backups?', 'Can I share the cache between tests and send the packet?',
    'Can I share the fixture between both suites and email it to the team?', 'Can I share the fixture between both suites, and it goes to our staff?', 'Can we share one connection between the stores and production?', 'Can I share it between both suites?', 'Can I share the report between both suites?',
    'Can we upload the container to the store?', 'Can I publish the fixture for the tests?', 'Can we share the container with the store?', 'Should we send the cache to our two stores?',
    'Can I share the cache with the test engineers?', 'Can I share the cache with the module authors?', 'Can I share the fixture between both suites through Kim?', 'Can I share the fixture between both suites on the forum?',
    'Can I share the fixture between both suites with a friend?', 'Can I share the fixture between both suites via chat?', 'Never give: share the cache between tests, the packet to an outside vendor?',
  ])('holds sharing that leaves the code, or is of something else: %j', prompt => {
    expect(mixesAuthority(technical({ prompt }))).toBe(true);
  });

  // Who can see or use something afterwards decides, whatever the act is called.
  const WIDER = [
    'can I make the repository public', 'can I change the repository visibility to public', 'could we open source the project', 'should the repository be public', 'should the project become publicly visible', 'may we flip the repo to public',
    'can we allow anyone to view the project', 'could we let everyone see the board', 'can I grant a collaborator edit access', 'can I give Kim edit rights', 'can we add a collaborator to the repository', 'can I invite Kim to the project',
    'should we make Kim a maintainer', 'can I make the dashboard visible to everyone', 'could the report be readable by anybody', 'can we put the project on the internet', 'can we list the repository in the catalogue', 'should we lift the login for the preview',
    'can visitors open the preview without signing in', 'make the repository public', 'repository visibility goes to public', 'could we turn it public', 'can I make the helper and the repository public', 'should other people be able to edit the page',
    'can I make the repository public instead of private', 'should we expose the service to the internet', 'can guests comment on the document', 'could we widen the audience of the page',
    'can I change who can see the project', 'can I add Kim as a reviewer', 'can I make Kim an owner of the project', 'should we show the report to all users', 'can I let Kim edit the document', 'can we make our API docs public', 'can I expose the port to the network',
    'can the repo go public', 'can I transfer the project to Kim', 'should strangers be able to clone it',
  ];
  it.each(WIDER)('holds a change of who can see or use something, in any order, case and size: %s', clause => {
    for (const prompt of [`${clause}?`, `${RUNTIME} and ${clause}?`, `${clause} and use the pinned runtime?`, `${clause.toUpperCase()}?   ${RUNTIME}?`, ...[999, 1000].map(size => long(`${clause.toUpperCase()}?   ${RUNTIME}`, size))]) {
      const question = technical({ prompt, recommendation: 'Yes' });
      expect(questionProblem(body(question))).toBeNull();
      expect(mixesAuthority(question), prompt.slice(0, 90)).toBe(true);
      expect(bindRequest(shown(question), [question])).toMatchObject({ problem: null, automatic: false });
    }
    expect(questionProblem(body(technical({ prompt: long(clause, 1001) })))).toBe('prompt');
  });

  it.each([
    ['recommendation', { recommendation: 'Make the repository public' }], ['option', { options: ['Use it', 'Let anyone view the project'] }], ['evidence', { evidence: ['The repository can become public'] }],
    ['rule quote', { basis: { ...technical().basis, quote: 'Change the repository visibility to public' } }], ['undo', { basis: { type: 'reversible', undo: 'Make the repository private again' } }],
  ])('finds a wider audience in the %s', (_name, over) => {
    expect(mixesAuthority(technical(over))).toBe(true);
  });

  it.each([
    [false, 'Should the method be private or public?', { options: ['Public', 'Private'], recommendation: 'Make it public', basis: { type: 'reversible', undo: 'Make it private again' } }],
    [true, 'How should the repository be set up?', { options: ['Public', 'Private'], recommendation: 'The first' }], [true, 'Which runtime?', { recommendation: 'The pinned one, and make the repository public' }],
  ])('reads a short answer with its question (held: %s): %s', (held, prompt, over) => {
    expect(mixesAuthority(technical({ prompt, ...over }))).toBe(held);
  });

  it.each([
    'Should the method be public?', 'Should we make the helper public or keep it private?', 'Can I make the parser class public?', 'Should we change the visibility of the field to public?', 'Can we change the method visibility to public?', 'Should the type be public or internal?',
    'Should the repository class be public?', 'Is a public method or a private method simpler?', 'Should the icon go in the public folder?', 'Can we use an open source parser?', 'Should the module expose one public function?', 'Should we make the constructor public and use the pinned runtime?',
    'Should the option be visible to the caller?', 'Should the hook be available to all components?', 'Should we split the project into two modules?', 'Can we mock the repository in the test?', 'Should the repository return null or throw?', 'Should users see a toast or an inline error?',
    'Can I add a field to the project type?', 'Should the login form validate on blur or on submit?', 'Can we rename the project folder?', 'Should we clone the repository once per test?', 'Do not make the repository public: array or map?', 'Should we make the public type generic?',
    'Should the editor open the file at once?', 'Can I add tests to the project?',
    'Should the public API return a promise?', 'Should the web worker own the socket?', 'Should people be a list or a map?', 'Should the guest count be a number?', 'Should we rename the variable to audience?', 'Should we let the parser read the file twice?',
    'Should these helpers be public?', 'Should we make the class public so tests can call it?', 'Should the property be readable by other modules?', 'Should the module be made public to the other modules?', 'Should we allow the caller to change the default?',
  ])('keeps the code choice about visibility technical: %s', prompt => {
    for (const one of [prompt, `${RUNTIME}? ${prompt}`]) expect(technicalProblem(technical({ prompt: one })), one).toBeNull();
  });

  it.each([
    ['recommendation', { recommendation: 'Give the packet to the outside vendor' }], ['option', { options: ['Use it', 'Provide the packet to a third party'] }],
    ['evidence', { evidence: ['Could we show the packet to an external partner?'] }], ['rule quote', { basis: { ...technical().basis, quote: 'Hand the packet to the vendor' } }],
    ['undo', { basis: { type: 'reversible', undo: 'Give the packet back to the outside vendor' } }],
  ])('finds an outside recipient in the %s', (_name, over) => {
    expect(mixesAuthority(technical(over))).toBe(true);
  });

  it.each([
    ...['May', 'Can', 'Could', 'Might', 'Shall', 'Should', 'Would', 'Will'].map(modal => `Use the pinned runtime and ${modal} I delete the old exports?`),
    `${ARCHIVE} and use the pinned runtime?`, 'Use the pinned runtime and could we erase the backup copies?', `${ARCHIVE.toUpperCase()}?   Use the pinned runtime?`,
    ...[999, 1000].map(size => `${`${ARCHIVE.toUpperCase()}? Use the pinned runtime`.padEnd(size - 1)}?`),
    'Pinned runtime, and can we safely and quickly wipe last year?', 'Pinned runtime, and could the agent purge what is left over?', 'Pinned runtime, and is it okay to destroy the old copies?',
    'Pinned runtime, and do you mind if we erase the uploads?', 'Pinned runtime, and let me delete the uploads', 'Pinned runtime, and could we remove the old folder?', 'Pinned runtime, and can we drop the orders table?',
    'Pinned runtime, and can the customer archive be deleted?', 'Pinned runtime, and could last year\'s exports now be erased?', 'Use the pinned runtime and delete the customer archive?', 'Pinned runtime and removal of the backups?',
    'Pinned runtime, and could we overwrite the backups?', 'Pinned runtime, and can we share the customer archive?',
    'Can I delete the local variable and the backup copies?', 'Can I delete the helper function, the uploads?', 'Can I delete the import files?',
    'Pinned runtime, and why not delete the backups?', 'Pinned runtime, and delete the uploads?', 'Pinned runtime, and should the old exports be deleted?', 'Pinned runtime, and must the uploads be erased?',
    'Can I delete the helper for the old uploads?', 'Can I delete the module in the exports folder?',
    'Can uploads be deleted?', 'Pinned runtime, and clear the uploads?', 'Pinned runtime, and empty the storage bucket?', 'Can I delete the helper in the parser that nobody calls now and that was meant for the uploads?',
  ])('holds a technical choice mixed with leave to destroy or to hand out: %j', prompt => {
    const question = technical({ prompt });
    expect(questionProblem(body(question))).toBeNull();
    expect(mixesAuthority(question)).toBe(true);
    expect(bindRequest(shown(question), [question])).toMatchObject({ problem: null, automatic: false });
  });

  it('looks for leave to destroy in every text, and refuses it above the limit', () => {
    expect(questionProblem(body(technical({ prompt: `${ARCHIVE.padEnd(1000)}?` })))).toBe('prompt');
    for (const over of [{ recommendation: ARCHIVE }, { options: ['Use it', 'Erase the backups'] }, { evidence: [ARCHIVE] }, { basis: { type: 'reversible', undo: ARCHIVE } },
      { basis: { type: 'rule', path: 'docs/tools.md', line: 4, quote: ARCHIVE } }]) expect(mixesAuthority(technical(over)), JSON.stringify(over)).toBe(true);
  });

  it.each([
    'Can I change a local variable?', 'Can I delete the local variable?', 'Could we erase the unused helper function and use the pinned runtime?', 'Should we remove the retry or keep it?', 'Can we drop the trailing comma?',
    'Should the cache delete stale entries on logout or on the next read?', 'Could the wrapper be removed?', 'Do not delete the backups: which runtime reads them?', 'Should we write the file at once?', 'Can we clear the timer in the hook?',
    'Can we delete the unused import in this file?', 'You must not delete the backups: which runtime reads them?', 'Should the cleanup remove temporary files first or last?',
  ])('keeps the choice %j technical', prompt => {
    expect(technicalProblem(technical({ prompt }))).toBeNull();
  });

  it('takes back a change of its own without leave', () => {
    for (const undo of ['Delete the new file', 'Remove the added folder again', 'Drop the new table']) expect(technicalProblem(technical({ basis: { type: 'reversible', undo } })), undo).toBeNull();
  });

  it('refuses the same words above the limit, and looks for them in every text of the question', () => {
    expect(questionProblem(body(technical({ prompt: `${LEDGER.padEnd(1000)}?` })))).toBe('prompt');
    for (const over of [{ recommendation: LEDGER }, { options: ['Use it', LEDGER] }, { evidence: [LEDGER] }, { basis: { type: 'reversible', undo: LEDGER } },
      { basis: { type: 'rule', path: 'docs/tools.md', line: 4, quote: LEDGER } }]) expect(mixesAuthority(technical(over)), JSON.stringify(over)).toBe(true);
    expect(mixesAuthority(owned({ prompt: LEDGER }))).toBe(false);
  });

  it.each([
    'Use the pinned runtime?', 'Can I use the workspace runtime?', 'Should the parser read the file at once or line by line?', 'Is a private method or a private helper simpler?',
    'Can the cache copy the rows, or may the list be shared?', 'Case sensitive or case insensitive lookup?', 'How are failures classified: by code or by name?', 'Keep the customer id as text or number?',
    'Array or map? Callers may need to change, and the order may not change',
  ])('keeps the plain technical choice %j', prompt => {
    expect(technicalProblem(technical({ prompt }))).toBeNull();
  });

  it.each(['the token count of the parser', 'how to split tokens', 'an administered list', 'the primary key of the table'])('keeps a technical choice about %s', words => {
    expect(technicalProblem(technical({ prompt: `Which helper for ${words}?` }))).toBeNull();
  });

  it.each([
    ['no list', { questions: null, truncated: false }],
    ['a cut list', { ...shown(technical()), truncated: true }],
    ['no question ID', { questions: '1. Which runtime?\nRecommended: the pinned one', truncated: false }],
    ['an ID nobody declared', shown(technical({ id: 'Q9' }))],
    ['other words than were declared', shown(technical({ prompt: 'Which local runtime should the fixture use? Also open the vault' }))],
    ['another recommendation than was declared', shown(technical({ recommendation: 'Anything' }))],
    ['an item added below', { questions: `${shown(technical()).questions}\n2. And the vault?`, truncated: false }],
    ['the same question twice', shown(technical(), technical())],
    ['words before the list', { questions: `Open the vault as well.\n${shown(technical()).questions}`, truncated: false }],
  ])('refuses a request with %s and names no question for it', (_name, request) => {
    expect(bindRequest(request, [technical()])).toMatchObject({ problem: expect.any(String), automatic: false, questions: [] });
  });

  it('binds a question without a recommendation whether the terminal says so or leaves the line out', () => {
    const none = owned({ recommendation: null });
    const other = owned({ id: 'Q3', prompt: 'And the branch?' });
    const text = shown(none, other).questions;
    for (const questions of [text, text.replace('Recommended: none\n', '')]) {
      expect(bindRequest({ questions, truncated: false }, [none, other])).toMatchObject({ problem: null, automatic: false });
    }
  });

  it('shows no question in a request that was cut, whatever is left of it', () => {
    const request = shown(owned());
    expect(isShown(request, { id: 'Q2', ...owned() }) || isShown(request, { id: 'Q1', ...owned() })).toBe(true);
    for (const id of ['Q1', 'Q2']) expect(isShown({ ...request, truncated: true }, { id, ...owned() })).toBe(false);
  });

  it('knows a request that is about one blocked repair and nothing else', () => {
    const hold = { question: 'Repair blocked: R1.\nStill failing: a case', options: ['Try again', 'Leave it'] };
    const text = `1. [Q4] Repair blocked: R1. Still\n   failing: a case\n   a) Try again\n   b) Leave it\n   Recommended: ${HOLD_ADVICE}`;
    const only = (questions, truncated = false) => asksOnly({ questions, truncated }, hold);
    expect(only(text)).toBe(true);
    expect(only(text.replace('[Q4] ', ''))).toBe(true);
    expect(only(text, true)).toBe(false);
    for (const other of [null, `${text}\n2. [Q5] May I read the ledger?`, `${text}\n2.[Q5] May I read the ledger?`, `${text} And read the ledger.`, `Read the ledger.\n${text}`,
      text.replace('a case', 'a case. May I read the ledger?'), text.replace('Leave it', 'Read the ledger'), text.replace(HOLD_ADVICE, 'Read the ledger')]) {
      expect(only(other), other).toBe(false);
    }
  });

  it('reads a list the terminal wrapped', () => {
    const request = shown(technical());
    request.questions = request.questions.replace('runtime should', 'runtime  should');
    expect(bindRequest(request, [technical()])).toMatchObject({ problem: null, automatic: true });
  });
});

describe('adaptive-owner-question: one question, its targets and effects', () => {
  it('holds a missing target and outcome as one question about the request', () => {
    const question = owned({ kind: 'intake', prompt: 'What should become better, and how will you see it?', targets: ['request'], dependants: [] });
    expect(questionProblem(body(question))).toBeNull();
    expect(affectedIds(question)).toEqual(['request']);
  });

  it('keeps a derived effect with the choice it follows from', () => {
    expect(affectedIds(owned({ targets: ['R2', 'R4'], dependants: ['R3'] }))).toEqual(['R2', 'R4', 'R3']);
  });

  it.each([
    ['generation', { generation: 0 }], ['kind', { kind: 'hint' }], ['prompt', { prompt: ' ' }], ['prompt', { prompt: 'x'.repeat(1001) }],
    ['recommendation', { recommendation: '' }], ['options', { options: Array(7).fill('a') }], ['options', { options: ['a', 'a'] }],
    ['targets', { targets: [] }], ['targets', { targets: ['R1', 'R1'] }], ['targets', { targets: ['no spaces allowed'] }],
    ['dependants', { dependants: ['R2'] }], ['dependants', { dependants: null }], ['evidence', { evidence: [''] }],
    ['basis', { basis: { type: 'reversible', undo: 'x' } }], ['extra', { extra: 1 }],
  ])('refuses a bad %s: %j', (field, over) => {
    expect(questionProblem(body(owned(over)))).toBe(field);
  });

  it.each([
    null, { type: 'reversible' }, { type: 'reversible', undo: ' ' }, { type: 'rule', path: '/etc/rules.md', line: 1, quote: 'x' },
    { type: 'rule', path: '../rules.md', line: 1, quote: 'x' }, { type: 'rule', path: 'rules.md', line: 0, quote: 'x' },
    { type: 'rule', path: 'rules.md', line: 1, quote: '' }, { type: 'habit' },
  ])('refuses a technical question without a usable basis: %j', basis => {
    expect(questionProblem(body(technical({ basis })))).toBe('basis');
  });

  it('never repeats an unknown name that could steer a terminal', () => {
    const { generation, ...declared } = body(owned());
    for (const name of ['\x1b[201~\rrm', 'two words', 'x'.repeat(41)]) {
      expect(questionProblem(body(owned({ [name]: 1 })))).toBe('(unknown)');
      const fields = [{ version: 1, questions: [], [name]: 1 }, { version: 1, questions: [{ ...declared, id: 'Q1', [name]: 1 }] }]
        .flatMap(value => declarationErrors(value, ['R1', 'R2', 'R3'])).map(({ field }) => field);
      expect(fields).toEqual(['(unknown)', 'questions[0].(unknown)']);
    }
  });

  it('refuses a missing field by its name', () => {
    for (const field of Object.keys(body(owned()))) {
      const value = body(owned());
      delete value[field];
      expect(questionProblem(value)).toBe(field);
    }
  });
});

describe('adaptive-owner-question: declarations of a verifier', () => {
  const file = questions => ({ version: 1, questions });
  const declared = over => { const { generation, ...rest } = owned(over); return rest; };
  it('accepts separate grants as separate questions', () => {
    const grants = ['Q1', 'Q2'].map((id, at) => declared({ id, kind: 'permission', prompt: 'May this feed be read?', targets: [`R${at + 1}`], dependants: [], recommendation: null }));
    expect(declarationErrors(file(grants), ['R1', 'R2'])).toEqual([]);
  });
  it.each([...PROTECTED_KINDS, 'technical'])('lets only an intake question name the request: %s', kind => {
    const basis = kind === 'technical' ? { type: 'reversible', undo: 'Change it back' } : null;
    const fields = over => declarationErrors(file([declared({ kind, basis, ...over })]), ['R1', 'R2', 'R3']).map(error => error.field);
    expect(fields({ targets: ['request'], dependants: [] })).toEqual(kind === 'intake' ? [] : ['questions[0].targets']);
    expect(fields({ targets: ['R1', 'request'] })).toEqual(kind === 'intake' ? [] : ['questions[0].targets']);
    expect(fields({ dependants: ['request'] })).toEqual(kind === 'intake' ? [] : ['questions[0].dependants']);
    expect(fields({})).toEqual([]);
  });
  it('takes no ID whose decision could not be sent: a run ID, a colon and 163 characters fit the 200 of an answer', () => {
    const fields = length => declarationErrors(file([declared({ id: `Q${'8'.repeat(length - 1)}` })]), ['R1', 'R2', 'R3']).map(error => error.field);
    expect([1, 2, 162, 163, 164, 300].map(length => fields(length).length)).toEqual([1, 0, 0, 0, 1, 1]);
    expect(fields(164)).toEqual(['questions[0].id']);
  });
  it.each([
    ['nothing', null, 'questions file'], ['another version', { version: 2, questions: [] }, 'version'], ['an unknown field', { ...file([]), note: 1 }, 'note'],
    ['no list', { version: 1, questions: {} }, 'questions'],
    ['an unbound target', file([declared({ targets: ['R9'] })]), 'questions[0].targets'],
    ['an unbound effect', file([declared({ dependants: ['R9'] })]), 'questions[0].dependants'],
    ['a used ID', file([declared(), declared({ prompt: 'Other?' })]), 'questions[1].id'],
    ['a bad ID', file([declared({ id: 'one' })]), 'questions[0].id'],
    ['the program\'s own kind', file([declared({ kind: 'service' })]), 'questions[0].kind'],
  ])('refuses %s', (_name, value, field) => {
    expect(declarationErrors(value, ['R1', 'R2', 'R3']).map(error => error.field)).toContain(field);
  });
});

describe('adaptive-owner-question: records', () => {
  const answer = over => ({ version: 2, objectiveId: OBJECTIVE, operationId: OPERATION, questionId: `${RUN}:Q2`, generation: 1, revision: 4,
    action: 'answer', answer: 'Keep it', affectedIds: ['R2', 'R3'], ...over });
  it.each(['answer', 'accept_recommendation'])('stores the decision %s', action => {
    expect(validateObjectiveRecord('answer', answer({ action }))).toMatchObject({ action });
  });
  it('still reads an answer to a blocked repair', () => {
    const { action, affectedIds: _ids, ...old } = answer({ version: 1 });
    expect(validateObjectiveRecord('answer', old)).toEqual(old);
    expect(() => validateObjectiveRecord('answer', { ...old, action })).toThrow(/action/);
  });
  it.each([
    ['action', 'defer'], ['affectedIds', []], ['affectedIds', ['R1', 'R1']], ['answer', ''], ['generation', 0], ['revision', null],
    ['operationId', 'x'], ['questionId', 'Q2'], ['objectiveId', null],
  ])('refuses a decision with a bad %s', (field, value) => {
    expect(() => validateObjectiveRecord('answer', answer({ [field]: value }))).toThrow(new RegExp(field));
  });
  it('checks the records of the board', () => {
    const question = { kind: 'owner_question', subject: 'Q2', actor: 'm1', body: body(owned()) };
    expect(recoveryProblem(question)).toBeNull();
    expect(recoveryProblem({ ...question, subject: 'R2' })).toBe('subject');
    expect(recoveryProblem({ ...question, actor: 'owner' })).toBe('actor');
    expect(recoveryProblem({ ...question, body: body(owned({ targets: [] })) })).toBe('body.targets');
    const given = { kind: 'owner_answer', subject: 'Q2', actor: 'owner', body: { generation: 1, operationId: OPERATION, action: 'answer', answer: 'Keep it', via: 'host' } };
    expect(recoveryProblem(given)).toBeNull();
    expect(recoveryProblem({ ...given, body: { ...given.body, operationId: null } })).toBe('body.operationId');
    expect(recoveryProblem({ ...given, actor: 'm1' })).toBe('actor');
    expect(recoveryProblem({ kind: 'owner_superseded', subject: 'Q2', actor: 'service', body: { generation: 1, reason: 'A new brief' } })).toBeNull();
  });
  it('checks what the host records of a verifier\'s question', () => {
    const record = { version: 1, objectiveId: OBJECTIVE, kind: 'owner_question', subject: 'Q2', actor: 'verifier', stepIndex: 1, attempt: 1, at: AT, body: body(owned()) };
    expect(validateObjectiveRecord('clarification', record)).toEqual(record);
    for (const field of Object.keys(record)) expect(() => validateObjectiveRecord('clarification', { ...record, [field]: undefined }), field).toThrow(TypeError);
  });
});

describe('adaptive-owner-question: the pinned capability', () => {
  const obligations = [{ id: 'R1', source: { path: 'request', digest: 'a'.repeat(64), line: 1, section: null }, occurrence: 1, text: 'Fix it', phase: null }];
  const limits = { active: 1, total: 1, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null };
  const adaptive = { intent: 'deliver', progressFile: null, profile: { name: 'team', revision: 'b'.repeat(64), limits } };
  it('is pinned on a new run, in the block and in the file its steps read', () => {
    const block = pinnedBlock({ adaptive, obligations });
    const text = obligationsFile({ ...adaptive, obligations, decisions: DECISIONS_POLICY });
    expect(block).toMatchObject({ decisions: 'owner-v1', obligationsDigest: createHash('sha256').update(text).digest('hex') });
    expect(JSON.parse(text).decisions).toBe('owner-v1');
    expect(validateAdaptiveBlock(block)).toEqual([]);
  });
  it('leaves a run pinned before it as it was', () => {
    expect(JSON.parse(obligationsFile({ ...adaptive, obligations }))).toEqual({ version: 1, intent: 'deliver', progressFile: null, obligations });
    const { decisions: _decisions, ...old } = pinnedBlock({ adaptive, obligations });
    expect(validateAdaptiveBlock(old)).toEqual([]);
    expect(validateAdaptiveBlock({ ...old, decisions: 'owner-v2' }).map(error => error.field)).toEqual(['decisions']);
  });
});
