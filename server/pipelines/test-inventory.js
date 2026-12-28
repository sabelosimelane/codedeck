/**
 * Which tests a test file declares, and on what each of them depends to run (§8.2). A correction may change
 * what a test expects or is given, and may add tests. It may not take a test away, or make one run less often
 * than before. So this compares the declared tests of two texts, not the words that switch a test off: a form
 * it does not know makes a test disappear or gives it a new condition, and both are refused.
 * Pure: text in, one reason or null out.
 *
 * A test is `{ id, label, text, conditions, tables }`. A condition is `{ key, off }`: `off` says that it can keep
 * the test from running, which no new test may have; any other one is refused only where a test did not have it.
 * A table is `{ rows, labels, text }`: `rows` is null where the number of rows cannot be read.
 *
 * A test also has `sites`, every assertion that runs in it, its hooks and the helpers it calls, in order:
 * `{ shape, conditions, text }`. A shape is the matcher and what it is applied to, without literals. Each site
 * of the old text needs one of its own in the new text, with the same shape and no new condition.
 */
import { parse } from '@babel/parser';

const squeeze = text => text.replace(/\s+/g, ' ').trim();
const off = key => ({ key: squeeze(key), off: true });
const changed = key => ({ key: squeeze(key), off: false });

/* ---------------------------------------------------------------- JavaScript and TypeScript */

const KINDS = { it: 'test', test: 'test', specify: 'test', describe: 'suite', suite: 'suite', context: 'suite',
  xit: 'test', xtest: 'test', xspecify: 'test', fit: 'test', xdescribe: 'suite', xcontext: 'suite', fdescribe: 'suite' };
const HOOKS = new Set(['beforeEach', 'beforeAll', 'afterEach', 'afterAll', 'before', 'after']);
const RUNNERS = new Set(['vitest', 'node:test', '@jest/globals', 'mocha', 'bun:test', '@playwright/test']);
const WEAK = new Set(['skip', 'todo', 'only', 'fails', 'failing', 'fail', 'fixme', 'skipIf', 'runIf', 'expectFailure']);
const CONTEXT_WEAK = new Set(['skip', 'todo', 'only', 'fixme', 'skipIf', 'runIf']);
const PLAIN = new Set(['concurrent', 'sequential', 'serial', 'parallel', 'shuffle', 'default']);
const DECORATORS = new Set(['each', 'for', 'skipIf', 'runIf', 'extend', 'override', 'scoped']);
const HARMLESS_OPTIONS = new Set(['timeout', 'retry', 'repeats', 'concurrent', 'concurrency', 'sequential', 'plan', 'tags', 'meta', 'name']);
const EACH_ROW = new Set(['forEach', 'map', 'flatMap']);
const ASSERT_MODULES = new Set(['assert', 'assert/strict', 'node:assert', 'node:assert/strict']);
// Calls that run the function they are given. A function handed to any other call may not run.
const RUNS_GIVEN = new Set([...EACH_ROW, 'then', 'waitFor', 'waitUntil', 'poll', 'step', 'act']);
const ASSERTION = /^(?:expect|assert|should)/i;

const isCall = node => node?.type === 'CallExpression' || node?.type === 'OptionalCallExpression';
const isMember = node => node?.type === 'MemberExpression' || node?.type === 'OptionalMemberExpression';
const isFunction = node => node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression' || node?.type === 'FunctionDeclaration';
const isMethod = node => node.type === 'ObjectMethod' || node.type === 'ClassMethod' || node.type === 'ClassPrivateMethod';
const CHANGES_LIST = new Set(['push', 'unshift', 'splice', 'pop', 'shift', 'length']);
const TYPED = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion']);
const bare = node => { while (TYPED.has(node?.type)) node = node.expression; return node; };
const keyOf = node => {
  const key = node.property ?? node.key;
  if (!node.computed && key.type === 'Identifier') return key.name;
  return key.type === 'StringLiteral' ? key.value : null;
};
function children(node) {
  const found = [];
  for (const [name, value] of Object.entries(node)) {
    if (name.endsWith('Comments')) continue;
    for (const child of Array.isArray(value) ? value : [value]) if (typeof child?.type === 'string') found.push(child);
  }
  return found;
}
function some(node, test) {
  return test(node) || children(node).some(child => some(child, test));
}
/** The names a call is made through, such as `expect`, `toBe`. */
function segments(node) {
  if (node.type === 'Identifier') return [node.name];
  if (isMember(node)) return [...segments(node.object), keyOf(node) ?? ''];
  if (isCall(node)) return segments(node.callee);
  return [];
}
const asserts = node => some(node, one => isCall(one) && segments(one).some(name => ASSERTION.test(name)));
/** A catch can assert successfully and swallow the failure. Only a definite throw propagates it. */
function propagatesFailure({ handler, finalizer }) {
  const canLeave = node => some(node, one => ['ReturnStatement', 'BreakStatement', 'ContinueStatement'].includes(one.type));
  if (finalizer && canLeave(finalizer)) return false;
  if (!handler) return true;
  if (handler.generator || handler.body.type !== 'BlockStatement') return false;
  for (const statement of handler.body.body) {
    if (statement.type === 'ThrowStatement') return true;
    if (canLeave(statement)) return false;
  }
  return false;
}
const never = node => node?.type === 'BooleanLiteral' ? !node.value : node?.type === 'NullLiteral' || (node?.type === 'Identifier' && node.name === 'undefined')
  || (node?.type === 'NumericLiteral' && node.value === 0);
const always = node => node?.type === 'BooleanLiteral' && node.value;

function scriptTests(text, path) {
  const plugins = /\.[cm]?tsx?$/.test(path) ? ['typescript'] : [];
  if (!/\.[cm]?ts$/.test(path)) plugins.push('jsx');
  let program;
  try {
    program = parse(text, { sourceType: 'unambiguous', plugins }).program;
  } catch {
    return null; // Not readable: the caller refuses the change.
  }

  const source = node => squeeze(text.slice(node.start, node.end));
  const bindings = new Map(); // name -> its one initial value, or null where it has several
  const aliases = new Map(); // name -> what it stands for among the test functions, or null for something else
  const locals = new Set(); // names that a function of the file declares or takes, so they need not be the runner's
  const used = new Set(); // names that are called, or given to a call
  const filled = new Map(); // list -> the statements that change it after it was declared
  const definers = new Map(); // function that declares tests -> how often its name is used
  const fileConditions = [];
  const tests = [];
  const asserting = new Set(); // names imported from an assert module
  const imports = new Map(); // imported name -> what it is and where it comes from

  const bind = (name, value) => bindings.set(name, bindings.has(name) ? null : value);
  const valueOf = node => {
    node = bare(node);
    return node?.type === 'Identifier' ? bare(bindings.get(node.name)) ?? null : node;
  };
  const root = (kind, conditions = []) => ({ kind, conditions, tables: [], pending: null });
  const named = name => HOOKS.has(name) ? root('hook') : Object.hasOwn(KINDS, name)
    ? root(KINDS[name], /^[xf]/.test(name) ? [off(name)] : []) : null;

  /** What an expression stands for among the test functions and contexts, or null. */
  function resolve(node, contexts) {
    node = bare(node);
    if (!node) return null;
    if (node.type === 'Identifier') {
      if (contexts?.has(node.name) || (contexts && node.name === 'arguments')) return root('context');
      if (contexts?.switches.has(node.name)) return root('switch', [off('body ' + node.name)]);
      if (contexts && locals.has(node.name)) return null;
      return aliases.has(node.name) ? aliases.get(node.name) : named(node.name);
    }
    if (node.type === 'ThisExpression') return contexts ? root('context') : null;
    if (node.type === 'ConditionalExpression' || node.type === 'LogicalExpression') {
      const found = (node.type === 'LogicalExpression' ? [node.left, node.right] : [node.consequent, node.alternate])
        .map(one => resolve(one, contexts)).find(Boolean);
      return found ? { ...found, conditions: [...found.conditions, off(source(node))] } : null;
    }
    if (isMember(node)) {
      const base = resolve(node.object, contexts);
      return base && member(base, keyOf(node), node);
    }
    if (isCall(node) || node.type === 'TaggedTemplateExpression') {
      if (node.callee?.type === 'Identifier' && node.callee.name === 'require' && RUNNERS.has(node.arguments[0]?.value)) return root('runner');
      const base = resolve(node.callee ?? node.tag, contexts);
      if (!base?.pending) return null;
      const next = { ...base, pending: null };
      if (base.pending === 'each' || base.pending === 'for') {
        return { ...next, tables: [...base.tables, node.quasi ? taggedTable(node.quasi) : tableOf(node.arguments[0])], row: base.pending };
      }
      if (base.pending !== 'skipIf' && base.pending !== 'runIf') return next;
      const [condition] = node.arguments;
      const harmless = base.pending === 'skipIf' ? never(condition) : always(condition);
      return harmless ? next : { ...next, conditions: [...base.conditions, off(base.pending + ' ' + node.arguments.map(source).join(', '))] };
    }
    return null;
  }
  function member(base, name, node) {
    if (name === null) return base.kind === 'context' ? root('switch', [off(source(node))]) : { ...base, conditions: [...base.conditions, off(source(node))] };
    if (HOOKS.has(name)) return root('hook');
    if (base.kind === 'context' && CONTEXT_WEAK.has(name)) return root('switch', [off('body ' + name)]);
    if (Object.hasOwn(KINDS, name)) return { ...base, kind: KINDS[name] };
    if (base.kind === 'context' || base.kind === 'hook' || base.kind === 'other') return root('other');
    if (DECORATORS.has(name)) return { ...base, pending: name };
    if (WEAK.has(name)) return { ...base, conditions: [...base.conditions, off(name)] };
    return PLAIN.has(name) ? base : root('other');
  }

  function tableOf(node) {
    const changes = filled.get(bare(node)?.name);
    if (changes) return { rows: null, items: [], text: [valueOf(node) ?? node].map(source).concat(changes).join('; ') };
    let list = valueOf(node) ?? node;
    if (isCall(list) && list.arguments.length === 1 && /^Object\.(?:freeze|entries|keys|values)$/.test(segments(list).join('.'))) list = valueOf(list.arguments[0]) ?? list;
    const items = list?.type === 'ArrayExpression' ? list.elements : list?.type === 'ObjectExpression' ? list.properties : null;
    if (!items || items.some(item => item?.type === 'SpreadElement')) return { rows: null, items: [], text: list ? source(list) : '' };
    return { rows: items.length, items, text: '' };
  }
  function taggedTable(quasi) {
    const columns = quasi.quasis[0].value.raw.split('|').length;
    return { rows: Math.floor(quasi.expressions.length / columns), items: [], text: '' };
  }
  /** The names of the rows as the title shows them. A number in a title is an input, which may be corrected. */
  function rowLabels(items, title) {
    const words = title.type === 'StringLiteral' ? title.value : null;
    const literal = node => node?.type === 'StringLiteral' ? node.value : null;
    return items.flatMap(item => {
      const row = bare(item);
      const cells = row?.type === 'ArrayExpression' ? row.elements : [row];
      const field = name => row?.type === 'ObjectExpression' ? literal(row.properties.find(one => one.key && keyOf(one) === name)?.value) : null;
      if (words === null) return [literal(cells[0]) ?? field('name') ?? field('title')];
      const tokens = [...words.matchAll(/%([sdifjoOc])|\$(\w+)/g)];
      let column = 0;
      return tokens.map(([, plain, name]) => plain ? literal(cells[column++]) : field(name));
    }).filter(label => label !== null);
  }

  // What the names of the file stand for. A test function that is defined here or comes from elsewhere is not the runner's.
  for (const node of program.body) {
    if (node.type !== 'ImportDeclaration') continue;
    const known = RUNNERS.has(node.source.value);
    for (const one of node.specifiers) imports.set(one.local.name, `${one.imported?.name ?? one.local.name} of ${node.source.value}`);
    if (ASSERT_MODULES.has(node.source.value)) for (const one of node.specifiers) asserting.add(one.local.name);
    for (const specifier of node.specifiers) {
      const imported = specifier.imported?.name ?? specifier.imported?.value ?? null;
      const local = specifier.local.name;
      if (known) aliases.set(local, imported ? named(imported) : root(specifier.type === 'ImportNamespaceSpecifier' ? 'runner' : 'test'));
      else if (named(imported ?? local) ?? named(local)) {
        const base = named(imported ?? local) ?? named(local);
        aliases.set(local, { ...base, conditions: [...base.conditions, changed(`${local} of ${node.source.value}`)] });
      }
    }
  }
  const declared = [];
  const fills = [];
  const assigned = [];
  const assertionCalls = [];
  const globalObject = /^(?:globalThis|global|window|self)$/;
  const localPath = names => globalObject.test(names[0]) ? names.slice(1) : names;
  some(program, node => {
    if (node.type === 'FunctionDeclaration' && node.id) bind(node.id.name, node);
    if (node.type === 'VariableDeclarator') {
      if (node.id.type === 'Identifier') { if (node.init) bind(node.id.name, node.init); }
      declared.push(node);
    }
    if (isFunction(node) || isMethod(node)) for (const one of node.params) if (one.type === 'Identifier') locals.add(one.name);
    if (isMember(node) && node.object.type === 'Identifier' && CHANGES_LIST.has(keyOf(node))) fills.push(node);
    if (isCall(node)) {
      const names = localPath(segments(node));
      if (names.some(name => ASSERTION.test(name)) || asserting.has(names[0])) assertionCalls.push(names);
      const given = one => one.type === 'Identifier' ? used.add(one.name)
        : ['ObjectExpression', 'ArrayExpression', 'SpreadElement', 'ObjectProperty', 'MemberExpression'].includes(one.type) && children(one).forEach(given);
      [node.callee, ...node.arguments].forEach(given);
    }
    if (node.type === 'AssignmentExpression') {
      assigned.push(node);
      if (node.left.type === 'Identifier' && bindings.has(node.left.name)) bindings.set(node.left.name, null);
      if (isMember(node.left) && WEAK.has(keyOf(node.left)) && !never(node.right)) fileConditions.push(changed(source(node)));
    }
    if (isCall(node) && segments(node).join('.') === 'process.exit') fileConditions.push(off(source(node)));
    return false;
  });
  // A list that is filled in a loop depends on the whole statement.
  for (const one of program.body) for (const fill of fills) {
    if (fill.start < one.start || fill.end > one.end || !bindings.has(fill.object.name)) continue;
    if (one.type === 'ExpressionStatement' && ['test', 'suite'].includes(named(segments(one.expression)[0] ?? '')?.kind)) continue;
    filled.set(fill.object.name, [...new Set([...filled.get(fill.object.name) ?? [], source(one)])]);
  }
  const topLevel = new Set(program.body.flatMap(one => (one.declaration ?? one).declarations ?? []));
  for (const one of declared) if (!topLevel.has(one) && one.id.type === 'Identifier') locals.add(one.id.name);
  for (const node of program.body) if (node.type === 'FunctionDeclaration' && node.id && named(node.id.name)) aliases.set(node.id.name, null);
  /** What an assignment gives a value to, also inside a pattern. */
  const targets = node => {
    if (node?.type === 'Identifier') return [node];
    if (isMember(node)) {
      let first = node;
      while (isMember(first)) first = first.object;
      return first.type === 'Identifier' ? [node] : [];
    }
    if (node?.type === 'ObjectPattern') return node.properties.flatMap(one => targets(one.value ?? one.argument));
    if (node?.type === 'ArrayPattern') return node.elements.flatMap(targets);
    return node?.type === 'AssignmentPattern' ? targets(node.left) : node?.type === 'RestElement' ? targets(node.argument) : [];
  };
  // The runner's own function under another meaning. A variable of the file with such a name is not the runner's.
  const own = new Set([...locals, ...declared.map(one => one.id.name), ...bindings.keys()]);
  for (const node of assigned) {
    for (const target of targets(node.left)) {
      const names = segments(target);
      const [first, second] = names;
      const isGlobal = globalObject.test(first);
      if (isGlobal ? named(second ?? '') : aliases.get(first) ?? (named(first) && !own.has(first))) fileConditions.push(off(source(node)));
      // Changing a method (or its parent) changes every check that calls it, including from a hook.
      const path = localPath(names);
      if (isMember(target) && assertionCalls.some(call => path.every((key, i) => call[i] === key))) fileConditions.push(off(source(node)));
    }
  }
  for (const declaration of declared) {
    const { id, init } = declaration;
    if (id.type === 'Identifier') {
      const found = init && !isFunction(init) ? resolve(init) : null;
      if (found && found.kind !== 'other') aliases.set(id.name, found);
      else if (named(id.name) && topLevel.has(declaration)) aliases.set(id.name, null);
    } else if (id.type === 'ObjectPattern' && init) {
      const from = resolve(init);
      for (const property of id.properties) {
        const key = property.type === 'ObjectProperty' ? keyOf(property) : null;
        const local = property.value?.left?.name ?? property.value?.name;
        if (!key || !local) continue;
        const found = from && from.kind !== 'other' ? member(from, key, property) : named(key);
        if (found) aliases.set(local, from ? found : { ...found, conditions: [...found.conditions, changed(`${local} of ${source(init)}`)] });
      }
    }
  }
  const declares = node => some(node, one => isCall(one) && (['test', 'suite'].includes(resolve(one.callee)?.kind)
    || (one.callee.type === 'Identifier' && definers.has(one.callee.name))));
  for (let size = -1; size !== definers.size;) {
    size = definers.size;
    for (const [name, value] of bindings) if (isFunction(value) && !definers.has(name) && declares(value.body)) definers.set(name, 0);
  }
  some(program, node => {
    if (isCall(node)) for (const one of [node.callee, ...node.arguments]) if (one.type === 'Identifier' && definers.has(one.name)) definers.set(one.name, definers.get(one.name) + 1);
    return false;
  });

  /**
   * `path`: the suites around a node. `frames`: lists of conditions of those suites, filled while they are read.
   * `guards`: conditions around the node itself. `entry`: the test whose body this is. `nested`: inside a function of its own.
   */
  const inside = (state, more) => ({ ...state, ...more });
  const guarded = (state, condition) => condition ? inside(state, { guards: [...state.guards, condition] }) : state;
  const looped = (state, table) => inside(guarded(state, table.rows === 0 ? off('no rows') : null), { tables: [...state.tables, { ...table, loop: true }] });
  // The same switch under another condition is another one.
  const switchedOff = (state, conditions) => (state.entry?.conditions ?? state.frames.at(-1)).push(...conditions
    .map(one => ({ ...one, key: [one.key, ...state.guards.map(guard => guard.key)].join(' ') })));

  function contextOf(fn, resolved) {
    const contexts = new Set();
    const parameter = resolved.row === 'each' ? null : fn.params[resolved.row === 'for' ? 1 : 0];
    return { contexts, parameter: parameter?.type === 'AssignmentPattern' ? parameter.left : parameter };
  }
  /** A name or pattern that takes the context: its own names, and the switches it takes out of it. */
  function takeContext(pattern, state) {
    if (pattern?.type === 'Identifier') state.contexts.add(pattern.name);
    if (pattern?.type === 'RestElement') takeContext(pattern.argument, state);
    if (pattern?.type !== 'ObjectPattern') return;
    for (const property of pattern.properties) {
      if (property.type === 'RestElement') takeContext(property.argument, state);
      else if (keyOf(property) === null || CONTEXT_WEAK.has(keyOf(property))) {
        switchedOff(state, [off('body ' + (keyOf(property) ?? source(property)))]);
        const local = property.value?.left?.name ?? property.value?.name;
        if (local) state.contexts.switches.add(local);
      }
    }
  }
  function enter(fn, resolved, state) {
    const { contexts, parameter } = contextOf(fn, resolved);
    const next = inside(state, { contexts: Object.assign(new Set([...state.contexts ?? [], ...contexts]),
      { switches: new Set(state.contexts?.switches) }), nested: resolved.kind === 'hook', exits: [] });
    takeContext(parameter, next);
    visit(fn.body, next);
  }

  function optionConditions(node, afterCallback) {
    const value = valueOf(node);
    if (value?.type === 'NumericLiteral' || isFunction(value)) return [];
    if (value?.type !== 'ObjectExpression') return [afterCallback ? changed('option ' + source(node)) : off('option ' + source(node))];
    return value.properties.flatMap(property => {
      if (property.type === 'SpreadElement') {
        const spread = valueOf(property.argument);
        return spread?.type === 'ObjectExpression' ? optionConditions(spread) : [off(source(property))];
      }
      const key = keyOf(property);
      if (key === null) return [off('option ' + source(property))];
      if (HARMLESS_OPTIONS.has(key) || (WEAK.has(key) && never(property.value))) return [];
      return [WEAK.has(key) ? off(`option ${source(property)}`) : changed('option ' + key)];
    });
  }

  function declare(node, resolved, state) {
    const args = [...node.arguments];
    const suite = resolved.kind === 'suite';
    let title = { type: 'StringLiteral', value: '' };
    const first = valueOf(args[0]);
    if (first?.type === 'ObjectExpression') title = first.properties.find(one => one.key && keyOf(one) === 'name')?.value ?? title;
    else if (isFunction(first) && args.length === 1) title = { type: 'StringLiteral', value: first.id?.name ?? '' };
    else if (args.length) {
      args.shift();
      title = first?.type === 'StringLiteral' ? first : node.arguments[0];
      if (first?.type === 'TemplateLiteral' && !first.expressions.length) title = { type: 'StringLiteral', value: first.quasis[0].value.cooked };
    }
    const words = title.type === 'StringLiteral' ? title.value : '`' + source(title);
    const step = resolved.kind === 'call' ? `${source(node.callee)}(${title.type === 'StringLiteral' && title.value ? words : node.arguments.map(source).join(', ')})` : words;
    const path = [...state.path, step];
    const conditions = [...resolved.conditions];

    let callback = null;
    const functionOf = one => isFunction(valueOf(one)) ? valueOf(one) : null;
    const wrapped = one => isCall(one) ? one.arguments.map(functionOf).find(Boolean) ?? null : null;
    const direct = args.findIndex(functionOf);
    const position = direct >= 0 ? direct : args.findIndex(wrapped);
    if (position >= 0) {
      callback = functionOf(args[position]) ?? wrapped(args[position]);
      if (direct < 0) conditions.push(changed('wrapped by ' + source(args[position].callee)));
    }
    const elsewhere = position < 0 && args.length && valueOf(args[0])?.type !== 'ObjectExpression' ? 0 : -1;
    if (elsewhere === 0) conditions.push(changed('callback ' + source(args[0])));
    if (position < 0 && elsewhere < 0 && resolved.kind !== 'call') conditions.push(off('no callback'));
    args.forEach((one, index) => {
      if (index !== position && index !== elsewhere && resolved.kind !== 'call') conditions.push(...optionConditions(one, position >= 0 && index > position));
    });

    const tables = [...state.tables, ...resolved.tables.map(table => ({ ...table, labels: rowLabels(table.items, title) }))];
    if (resolved.tables.some(table => table.rows === 0)) conditions.push(off('no rows'));
    conditions.push(...state.guards, ...state.frames.flatMap(frame => frame.tail ?? []));
    if (suite) {
      const frame = Object.assign([...conditions], { tail: [], hooks: [] });
      const next = { path, frames: [...state.frames, frame], guards: [], tables, entry: null, nested: false, exits: [], contexts: state.contexts };
      if (callback) enter(callback, resolved, next);
      return;
    }
    const entry = { id: JSON.stringify(path), label: path.filter(Boolean).join(' > '), text: source(node), conditions, tables,
      frames: state.frames, title, dynamic: path.some(one => one.startsWith('`')), checks: [], returns: [],
      fn: resolved.kind === 'call' ? null : callback };
    tests.push(entry);
    if (!callback) return;
    enter(callback, resolved, { ...state, path, guards: [], tables: [], entry });
    if (resolved.kind !== 'call') bodyConditions(entry);
  }

  function bodyConditions({ checks, returns, conditions }) {
    const after = (one, exit) => one.at > exit.at && one.at < exit.until;
    const live = checks.filter(one => !one.guards.some(guard => guard.never) && !returns.some(exit => !exit.guards.length && after(one, exit)));
    if (!live.length) conditions.push(changed('no assertion that runs'));
    else if (live.every(one => one.guards.length)) {
      conditions.push(changed('asserts only when ' + [...new Set(live.flatMap(one => one.guards.map(guard => guard.key)))].sort().join(', ')));
    }
    for (const { guards, ...exit } of returns) {
      if (checks.some(one => after(one, exit))) conditions.push({ key: 'returns early ' + guards.map(guard => guard.key).join(', '), off: !guards.length });
    }
  }

  /** A function that the file never calls or hands on does not run, nor does what it asserts. */
  const uncalled = (name, state) => used.has(name) ? state : guarded(state, { ...off(name + ' is called'), never: true });
  /** What a return, break or continue leaves out: everything after it, up to where it goes. */
  function leave(node, state, until) {
    if (state.entry) state.entry.returns.push({ at: node.start, until, guards: state.guards });
    else state.frames.at(-1)?.tail.push(off('after a return ' + state.guards.map(guard => guard.key).join(', ')));
  }
  const exit = (node, state, more = {}) => inside(state, { exits: [...state.exits, { until: node.end, ...more }] });

  const when = (test, negated) => {
    if (negated ? never(test) : always(test)) return null;
    return { ...off(`${negated ? 'not ' : ''}when ${source(test)}`), never: negated ? always(test) : never(test) };
  };

  function visit(node, state) {
    if (!node) return;
    const each = (nodes, next = state) => { for (const one of nodes) visit(one, next); };
    if (isFunction(node)) {
      const name = node.id?.name;
      if (node.type === 'FunctionDeclaration' && definers.has(name) && !state.entry) return define(name, node, state);
      return visit(node.body, inside(node.type === 'FunctionDeclaration' && state.entry ? uncalled(name, state) : state, { nested: true, exits: [] }));
    }
    if (isMethod(node)) return visit(node.body, inside(state, { nested: true }));
    if (isCall(node)) return visitCall(node, state, each);
    switch (node.type) {
      case 'IfStatement':
      case 'ConditionalExpression':
        visit(node.test, state);
        visit(node.consequent, guarded(state, when(node.test, false)));
        return visit(node.alternate, guarded(state, when(node.test, true)));
      case 'LogicalExpression':
        visit(node.left, state);
        return visit(node.right, guarded(state, when(node.left, node.operator !== '&&')));
      case 'BreakStatement':
      case 'ContinueStatement': {
        const target = state.exits.findLast(one => node.label ? one.label === node.label.name : !one.label && (node.type === 'BreakStatement' || !one.choice));
        if (target && (state.entry || !state.nested)) leave(node, state, target.until);
        return;
      }
      case 'LabeledStatement':
        return visit(node.body, exit(node, state, { label: node.label.name }));
      case 'SwitchStatement':
        visit(node.discriminant, state);
        // A break ends its own case. The other cases have conditions of their own.
        return node.cases.forEach(one => visit(one, exit(one, state, { choice: true })));
      case 'SwitchCase':
        visit(node.test, state);
        return each(node.consequent, guarded(state, off('case ' + (node.test ? source(node.test) : 'default'))));
      case 'TryStatement': {
        visit(node.block, guarded(state, propagatesFailure(node) ? null : off('its failure is caught')));
        visit(node.handler?.body, guarded(state, off('it throws')));
        return visit(node.finalizer, state);
      }
      case 'ForOfStatement':
      case 'ForInStatement':
        return visit(node.body, exit(node, looped(state, tableOf(node.right))));
      case 'ForStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
        return visit(node.body, exit(node, looped(guarded(state, never(node.test) ? when(node.test, false) : null),
          { rows: null, items: [], text: [node.init, node.test].filter(Boolean).map(source).join('; ') })));
      case 'ReturnStatement':
        if (!state.nested && !(node.argument && (asserts(node.argument) || (!state.entry && declares(node.argument))))) {
          leave(node, state, Infinity);
        }
        return visit(node.argument, state);
      case 'VariableDeclarator':
        if (isFunction(node.init) && node.id.type === 'Identifier' && definers.has(node.id.name) && !state.entry) return define(node.id.name, node.init, state);
        if (resolve(node.init, state.contexts)?.kind === 'context') takeContext(node.id, state);
        if (resolve(node.init, state.contexts)?.kind === 'switch' && node.id.type === 'Identifier') state.contexts.switches.add(node.id.name);
        if (isFunction(node.init) && state.entry && node.id.type === 'Identifier') return visit(node.init, uncalled(node.id.name, state));
        return visit(node.init, state);
      case 'AssignmentExpression':
        if (resolve(node.right, state.contexts)?.kind === 'context') takeContext(node.left, state);
        return each([node.left, node.right]);
      default:
        if (isMember(node)) {
          const found = resolve(node, state.contexts);
          if (found?.kind === 'switch') switchedOff(state, found.conditions);
        }
        each(children(node));
    }
  }

  /** A function of the file that declares tests: they run as often as it is called, so each call is one of its tests. */
  function define(name, fn, state) {
    const frame = Object.assign(definers.get(name) ? [] : [off(name + ' is never called')], { tail: [], hooks: [] });
    visit(fn.body, { ...state, path: [...state.path, name + '()'], frames: [...state.frames, frame], nested: false });
  }

  function visitCall(node, state, each) {
    const resolved = resolve(node.callee, state.contexts);
    const fn = node.arguments.map(valueOf).find(isFunction);
    if (resolved?.pending) return each(node.arguments);
    if (resolved?.kind === 'switch') {
      switchedOff(state, [off(`body ${source(node)}`)]);
      return each(node.arguments);
    }
    if (resolved?.kind === 'test' || resolved?.kind === 'suite') {
      // `test.skip()` and `test.skip(condition, reason)` switch off what is around them, and declare nothing.
      const weak = resolved.conditions.some(one => one.off) && !fn;
      if (weak && (state.entry || valueOf(node.arguments[0])?.type !== 'StringLiteral')) return switchedOff(state, [off(source(node))]);
      return declare(node, resolved, state);
    }
    if (resolved?.kind === 'hook') {
      if (fn) {
        state.frames.at(-1)?.hooks?.push({ fn, late: /^after/.test(segments(node.callee).at(-1)) });
        enter(fn, resolved, inside(state, { entry: null, guards: [], tables: [] }));
      }
      return;
    }
    if (segments(node).some(name => ASSERTION.test(name))) state.entry?.checks.push({ at: node.start, guards: state.guards });
    if (state.contexts && resolved?.kind !== 'other') {
      const given = one => one?.type === 'Identifier' ? state.contexts.has(one.name)
        : ['ObjectExpression', 'ArrayExpression', 'SpreadElement', 'ObjectProperty'].includes(one?.type) && children(one).some(given);
      if (node.arguments.some(given)) switchedOff(state, [changed('context given to ' + source(node.callee))]);
    }
    if (!state.entry && node.callee.type === 'Identifier') {
      if (definers.has(node.callee.name)) return declare(node, root('call'), state);
      if (fn && !state.nested && node.arguments[0]?.type === 'StringLiteral') return declare(node, root('test', [changed('declared by ' + node.callee.name)]), state);
    }
    if (isMember(node.callee) && EACH_ROW.has(keyOf(node.callee)) && isFunction(node.arguments[0])) {
      visit(node.callee.object, state);
      return visit(node.arguments[0].body, inside(looped(state, tableOf(node.callee.object)), { nested: Boolean(state.entry) || state.nested || !declares(node.arguments[0].body) }));
    }
    if (isFunction(node.callee)) visit(node.callee.body, inside(state, { nested: true }));
    else visit(node.callee, state);
    each(node.arguments);
  }

  /* The assertions that run, one by one. Names are looked up where they are used: a declaration of the file
     that is nearest to the use, else something from outside the file. */
  const declarations = new Map(); // name -> [{ start, end, values }]
  const assignments = [];
  (function scopes(node, scope) {
    const declare = (pattern, value, at = scope) => {
      if (!pattern) return;
      if (pattern.type === 'Identifier') {
        const list = declarations.get(pattern.name) ?? [];
        declarations.set(pattern.name, [...list, { start: at.start, end: at.end, values: value ? [value] : [] }]);
      } else if (pattern.type === 'ObjectPattern') for (const one of pattern.properties) declare(one.value ?? one.argument, value, at);
      else if (pattern.type === 'ArrayPattern') for (const one of pattern.elements) declare(one, value, at);
      else declare(pattern.left ?? pattern.argument, value, at);
    };
    if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') declare(node.id, node);
    if (node.type === 'VariableDeclarator') declare(node.id, node.init);
    if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') assignments.push(node);
    const opens = isFunction(node) || isMethod(node) || ['BlockStatement', 'CatchClause', 'ForStatement', 'ForOfStatement',
      'ForInStatement', 'SwitchStatement'].includes(node.type);
    const next = opens ? node : scope;
    for (const one of node.params ?? []) declare(one, null, node);
    if (node.type === 'CatchClause') declare(node.param, null, node);
    for (const child of children(node)) scopes(child, next);
  })(program, program);

  const lookup = (name, at) => (declarations.get(name) ?? []).filter(one => one.start <= at && at <= one.end)
    .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0] ?? null;
  for (const { left, right, start } of assignments) lookup(left.name, start)?.values.push(right);

  const literalOnly = node => /Literal$/.test(node.type) && node.type !== 'TemplateLiteral'
    || (['UnaryExpression', 'BinaryExpression', 'LogicalExpression'].includes(node.type) && children(node).every(literalOnly));

  /** The names from outside the file that a value comes from. Literals leave none. */
  function namesOf(node, seen = new Set(), found = new Set()) {
    node = bare(node);
    if (!node || node.type.startsWith('TS')) return found;
    if (node.type === 'Identifier') {
      const declared = lookup(node.name, node.start);
      if (!declared) { if (node.name !== 'undefined') found.add(node.name); return found; }
      for (const value of declared.values) if (!seen.has(value)) namesOf(value, seen.add(value), found);
      return found;
    }
    if (isMember(node)) {
      const base = namesOf(node.object, seen);
      for (const one of base) found.add(one);
      if (node.computed) namesOf(node.property, seen, found);
      else if (base.size) found.add('.' + keyOf(node));
      return found;
    }
    if (node.type === 'ObjectProperty') {
      if (node.computed) namesOf(node.key, seen, found);
      return namesOf(node.value, seen, found);
    }
    if (node.type === 'VariableDeclarator') return namesOf(node.init, seen, found);
    if (node.operator && !literalOnly(node)) found.add('operator ' + node.operator);
    for (const child of isFunction(node) || isMethod(node) ? [node.body] : children(node)) namesOf(child, seen, found);
    return found;
  }

  /** The function of the file that an expression stands for, or null. */
  function localFunction(node, seen = new Set()) {
    node = bare(node);
    if (!node || seen.has(node)) return null;
    seen.add(node);
    if (isFunction(node) || isMethod(node)) return node;
    if (node.type === 'Identifier') {
      const values = lookup(node.name, node.start)?.values;
      return values?.length === 1 ? localFunction(values[0], seen) : null;
    }
    if (!isMember(node) || node.object.type !== 'Identifier') return null;
    const values = lookup(node.object.name, node.start)?.values;
    const object = values?.length === 1 ? bare(values[0]) : null;
    if (object?.type !== 'ObjectExpression') return null;
    const property = object.properties.find(one => one.key && keyOf(one) === keyOf(node));
    return property && (isMethod(property) ? property : localFunction(property.value, seen));
  }

  /** The matcher and what it is applied to, without literals. */
  function shapeOf(node) {
    node = bare(node);
    if (isCall(node)) return `${shapeOf(node.callee)}(${node.arguments.map(one => [...namesOf(one)].sort().join(' ')).join(',')})`;
    if (isMember(node)) return `${shapeOf(node.object)}.${keyOf(node) ?? source(node.property)}`;
    if (node.type === 'Identifier' && (ASSERTION.test(node.name) || asserting.has(node.name))) {
      return `${node.name}@${lookup(node.name, node.start) ? 'file' : imports.get(node.name) ?? 'global'}`;
    }
    return `{${[...namesOf(node)].sort().join(' ')}}`;
  }

  function collectSites(functions) {
    const sites = [];
    const running = new Set();
    const waited = new Set(); // calls whose result the test waits for
    const waitFor = node => {
      for (let one = bare(node); isCall(one) || isMember(one); one = bare(isCall(one) ? one.callee : one.object)) waited.add(one);
    };
    /** Walks what runs when `node` runs. Returns the returns, breaks and continues that leave it. */
    function walk(node, conditions) {
      node = bare(node);
      if (!node || isFunction(node) || isMethod(node)) return [];
      const under = (test, negated) => {
        const condition = when(test, negated);
        return condition ? [...conditions, condition.key] : conditions;
      };
      switch (node.type) {
        case 'CallExpression':
        case 'OptionalCallExpression': return call(node, conditions);
        case 'BlockStatement': return sequence(node.body, conditions);
        case 'IfStatement':
        case 'ConditionalExpression':
          return [...walk(node.test, conditions), ...walk(node.consequent, under(node.test, false)), ...walk(node.alternate, under(node.test, true))];
        case 'LogicalExpression':
          return [...walk(node.left, conditions), ...walk(node.right, under(node.left, node.operator !== '&&'))];
        case 'AwaitExpression':
          waitFor(node.argument);
          return walk(node.argument, conditions);
        case 'ReturnStatement':
          waitFor(node.argument);
          walk(node.argument, conditions);
          return [{ kind: 'return', conditions }];
        case 'BreakStatement':
        case 'ContinueStatement':
          return [{ kind: node.type === 'BreakStatement' ? 'break' : 'continue', label: node.label?.name ?? null, conditions }];
        case 'LabeledStatement':
          return walk(node.body, conditions).filter(one => one.label !== node.label.name);
        case 'SwitchStatement':
          walk(node.discriminant, conditions);
          return node.cases.flatMap(one => sequence(one.consequent, [...conditions, 'case ' + (one.test ? source(one.test) : 'default')])
            .filter(exit => !(exit.kind === 'break' && !exit.label)));
        case 'TryStatement': {
          return [...walk(node.block, propagatesFailure(node) ? conditions : [...conditions, 'its failure is caught']),
            ...walk(node.handler?.body, [...conditions, 'it throws']), ...walk(node.finalizer, conditions)];
        }
        case 'ForOfStatement':
        case 'ForInStatement':
          walk(node.right, conditions);
          return turns(node.body, loopOf(tableOf(node.right), source(node.right), conditions));
        case 'ForStatement':
        case 'WhileStatement':
        case 'DoWhileStatement': {
          walk(node.init, conditions);
          walk(node.test, conditions);
          const bounded = never(node.test) || (node.type !== 'DoWhileStatement' && node.test && !always(node.test));
          return turns(node.body, bounded ? [...conditions, 'loop ' + [node.init, node.test].filter(Boolean).map(source).join('; ')] : conditions);
        }
        default: return children(node).flatMap(child => walk(child, conditions));
      }
    }
    const turns = (body, conditions) => walk(body, conditions).filter(one => one.kind === 'return' || one.label);
    const loopOf = (table, list, conditions) => table.rows > 0 ? conditions : [...conditions, table.rows === 0 ? 'no rows' : 'loop ' + list];
    /** What follows a statement that may leave runs only when it did not. */
    function sequence(statements, conditions) {
      const exits = [];
      for (const statement of statements) {
        exits.push(...walk(statement, [...conditions, ...exits.map(one => `after a ${one.kind} ${one.conditions.join(' ')}`)]));
      }
      return exits;
    }
    function run(fn, conditions) {
      if (running.has(fn)) return;
      running.add(fn);
      if (fn.body.type !== 'BlockStatement') waitFor(fn.body);
      walk(fn.body, conditions);
      running.delete(fn);
    }
    /** An argument of a call: a function among them is run by the call, if anything. */
    function given(node, conditions, handed) {
      const fn = localFunction(node);
      if (fn) return run(fn, handed ? [...conditions, handed] : conditions);
      if (['ObjectExpression', 'ArrayExpression', 'ObjectProperty', 'SpreadElement'].includes(node?.type)) {
        for (const child of children(node)) given(child, conditions, handed);
      } else if (isMethod(node ?? {})) run(node, handed ? [...conditions, handed] : conditions);
      else walk(node, conditions);
    }
    function call(node, conditions) {
      const { callee } = node;
      const fn = localFunction(callee);
      if (fn) {
        if (isMember(callee)) walk(callee.object, conditions);
        for (const one of node.arguments) given(one, conditions, `handed to ${source(callee)}`);
        run(fn, fn.async && !waited.has(node) ? [...conditions, 'nothing waits for it'] : conditions);
        return [];
      }
      const names = segments(node);
      const last = names.at(-1);
      // A catch or second then callback can consume earlier failures unless it definitely rethrows.
      const rejection = isMember(callee) && (last === 'catch' ? node.arguments[0] : last === 'then' ? node.arguments[1] : null);
      const handler = rejection && localFunction(rejection);
      const handled = rejection && !never(rejection) && (!handler || !propagatesFailure({ handler }));
      const receiver = handled ? [...conditions, 'its failure is caught'] : conditions;
      const late = !waited.has(node) && ['then', 'waitFor', 'waitUntil', 'poll'].includes(last) ? [...conditions, 'nothing waits for it'] : conditions;
      if (names.some(name => ASSERTION.test(name)) || asserting.has(names[0])) {
        const unwaited = !waited.has(node) && names.some(name => name === 'resolves' || name === 'rejects');
        sites.push({ shape: shapeOf(node), conditions: unwaited ? [...conditions, 'nothing waits for it'] : conditions, text: source(node) });
        // Arguments are evaluated, but a matcher may only inspect a function or expect its failure.
        for (let one = node; one; one = isMember(one) ? one.object : one.callee) {
          if (isCall(one)) for (const argument of one.arguments) given(argument, conditions, 'function passed to an assertion');
        }
        return [];
      }
      walk(callee, receiver);
      const handed = RUNS_GIVEN.has(last) ? null : `handed to ${source(callee)}`;
      let inside = handled && keyOf(callee) === 'then' ? [...late, 'its failure is caught'] : late;
      if (isMember(callee) && EACH_ROW.has(last)) inside = loopOf(tableOf(callee.object), source(callee.object), conditions);
      for (const one of node.arguments) given(one, inside, handed);
      return [];
    }
    for (const fn of functions) run(fn, []);
    return sites;
  }

  const top = Object.assign([], { tail: [], hooks: [] });
  visit(program, { path: [], frames: [top], guards: [], tables: [], entry: null, nested: false, exits: [], contexts: null });
  const sitesOf = ({ fn, frames }) => {
    if (!fn) return [];
    const hooks = frames.flatMap(frame => frame.hooks);
    return collectSites([...hooks.filter(one => !one.late).map(one => one.fn), fn, ...hooks.filter(one => one.late).map(one => one.fn)]);
  };
  return tests.map(({ id, label, text: words, conditions, tables, frames, title, dynamic, fn }) => ({
    id, label, text: words, sites: sitesOf({ fn, frames }),
    conditions: [...conditions, ...frames.flat(), ...fileConditions],
    tables: tables.map(({ rows, items, text: list, loop, labels }) => ({ rows, text: list,
      labels: labels ?? (loop && dynamic ? rowLabels(items, { ...title, type: 'Dynamic' }) : []) })),
  }));
}

/* ---------------------------------------------------------------- Python, Go, Java and Kotlin */

const LANGUAGES = {
  py: {
    comment: ['#'], quotes: ['"""', "'''", '"', "'"],
    marker: /\bsuppress\s*(?=\()|\bin\s*(?:\[\s*\]|\(\s*\))\s*:|\.\s*(?:skip\w*|xfail|importorskip|expectedFailure)\b|\b(?:skip(?:if|If|Unless|Test)?|xfail|importorskip)\s*(?=\()|\bexpectedFailure\b|\bSkipTest\b|\b__test__\b|\bif\s+(?:False|0)\b/g,
    assertion: /\bassert\b|\bassert\w*\s*\(|\.\s*(?:assert\w*|fail|raises|warns)\s*\(|\bexpect\w*\s*\(/g,
  },
  go: {
    comment: ['//'], quotes: ['"', '`', "'"],
    marker: /\.\s*Skip(?:f|Now)?\b|\bif\s+false\b|\bos\s*\.\s*Exit\b/g,
    assertion: /\.\s*(?:Errorf?|Fatalf?|Fail|FailNow|Run)\s*\(|\b(?:assert|require)\w*\b/g,
  },
  java: {
    comment: ['//'], quotes: ['"""', '"', "'"],
    marker: /@(?:\w+\s*\.\s*)*(?:Disabled|Enabled|Ignore)\w*|\b(?:assum(?:e|ing)\w*|Assumptions?|TestAbortedException|AssumptionViolatedException)\b|\bif\s*\(\s*false\s*\)|\benabled\s*=\s*false\b/g,
    assertion: /\b(?:assert|verify|expect|fail|should|andExpect)\w*\b/g,
  },
};
LANGUAGES.kt = LANGUAGES.java;

/** The text with comments and the content of strings blanked, at the same length. Null when a string does not end. */
function blank(text, language) {
  const { comment, quotes } = LANGUAGES[language];
  let result = '';
  for (let at = 0; at < text.length;) {
    const rest = open => text.startsWith(open, at);
    let end = -1;
    let quote = null;
    if (comment.some(rest)) end = text.indexOf('\n', at) < 0 ? text.length : text.indexOf('\n', at);
    else if (language !== 'py' && rest('/*')) {
      end = text.indexOf('*/', at + 2) + 2;
      if (end < 2) return null;
    } else {
      quote = quotes.find(rest);
      if (!quote) { result += text[at++]; continue; }
      end = at + quote.length;
      while (!text.startsWith(quote, end)) {
        if (end >= text.length || (quote.length === 1 && quote !== '`' && text[end] === '\n')) return null;
        end += text[end] === '\\' && quote !== '`' ? 2 : 1;
      }
      end += quote.length;
    }
    // A comment keeps its line ends. A string over several lines is one line.
    const hidden = text.slice(at, end);
    result += quote ? '"' + ' '.repeat(hidden.length - 2) + '"' : hidden.replace(/[^\n]/g, ' ');
    at = end;
  }
  return result;
}

const CLOSING = { '(': ')', '[': ']', '{': '}' };
/** Where the bracket at `open` ends, or -1. */
function closing(code, open) {
  const stack = [];
  for (let at = open; at < code.length; at += 1) {
    if (CLOSING[code[at]]) stack.push(CLOSING[code[at]]);
    else if (')]}'.includes(code[at])) {
      if (stack.pop() !== code[at]) return -1;
      if (!stack.length) return at;
    }
  }
  return -1;
}
/** The number of elements between the bracket at `open` and its end. */
function elements(code, open) {
  const end = closing(code, open);
  let [count, filled] = [0, false];
  for (let at = open + 1; at < end; at += 1) {
    if (code[at] === ',') { count += filled; filled = false; continue; }
    if (/\S/.test(code[at])) filled = true;
    if (CLOSING[code[at]]) at = closing(code, at);
  }
  return count + filled;
}
const tableAt = (code, raw, open) => '[({'.includes(code[open]) && code[open]
  ? { rows: elements(code, open), labels: [], text: '' } : null;

/** What switches tests off in a part of the text, with the condition it is given. */
function markers(code, raw, language, start, end) {
  // The same switch under another condition is another one. In Python the caller knows the lines around it.
  const around = [];
  for (const match of language === 'py' ? [] : code.slice(start, end).matchAll(/\b(?:else\s+if\b[^{;\n]*|if\b[^{;\n]*|else\s*)\{/g)) {
    const open = start + match.index + match[0].length - 1;
    const before = match[0].startsWith('else') && around.find(one => one.end >= 0 && !code.slice(one.end + 1, start + match.index).trim() && one.end < open);
    around.push({ open, end: closing(code, open), head: squeeze(raw.slice(start + match.index, open)) + (before ? ' of ' + before.head : '') });
  }
  return [...code.slice(start, end).matchAll(LANGUAGES[language].marker)].map(match => {
    const at = start + match.index;
    const next = at + match[0].length;
    const open = next + code.slice(next).search(/\S|$/);
    const until = code[open] === '(' ? closing(code, open) + 1 : next;
    return off([raw.slice(at, Math.max(until, next)), ...around.filter(one => at > one.open && at < one.end).map(one => one.head)].join(' '));
  });
}
/** Assertions that are gone, that only run under a condition, or that a return now comes before. */
function textBody(code, language, isGuarded) {
  const checks = [...code.matchAll(LANGUAGES[language].assertion)].map(match => match.index);
  if (!checks.length) return [changed('no assertion that runs')];
  const returns = [...code.matchAll(/\breturn\b/g)].filter(match => match.index < checks.at(-1));
  return [
    ...(checks.every(isGuarded) ? [changed('asserts only under a condition')] : []),
    ...returns.map((_, index) => changed(`returns before its last assertion (${index + 1})`)),
  ];
}
/** An assertion or a condition of another language without its literals, and a list of literals as one. */
const textShape = words => squeeze(words).replace(/"[^"]*"/g, '_').replace(/\b\d[\w.]*/g, '_').replace(/_(?:\s*,\s*_)+/g, '_');
/** The variables of a body and what they are given. */
function assignedValues(body) {
  const found = new Map();
  for (const [, name, value] of body.matchAll(/\b([A-Za-z_]\w*)\s*(?::=|(?<![=!<>+*/-])=(?!=))\s*([^;{\n]+)/g)) {
    found.set(name, [...found.get(name) ?? [], textShape(value)]);
  }
  return found;
}
/** The shape also says what the variables it names were given, so a value cannot quietly stop being computed. */
function textSite(words, conditions, given) {
  const used = [words, ...conditions].join(' ').match(/[A-Za-z_]\w*/g) ?? [];
  const values = [...new Set(used)].filter(name => given.has(name)).map(name => `${name} = ${given.get(name).join(' | ')}`);
  return { shape: [textShape(words), ...values].join('; '), conditions: conditions.map(textShape), text: squeeze(words) };
}

/** The assertions of `code` between `start` and `end`, each as its statement with the blocks around it. */
function braceSites(code, language, start, end) {
  const lineStart = at => Math.max(...['{', '}', '\n'].map(mark => code.lastIndexOf(mark, at - 1))) + 1;
  const statementStart = at => {
    const from = lineStart(at);
    for (let one = at - 1, depth = 0; one >= from; one -= 1) {
      if (code[one] === ')') depth += 1;
      else if (code[one] === '(') depth -= 1;
      else if (code[one] === ';' && depth === 0) return one + 1;
    }
    return from;
  };
  const given = assignedValues(code.slice(start, end));
  const blocks = [];
  for (let open = code.indexOf('{', start + 1); open >= 0 && open < end; open = code.indexOf('{', open + 1)) {
    const from = lineStart(open);
    const head = code.slice(from, open);
    const before = /^\s*else\b/.test(head) && blocks.findLast(one => !code.slice(one.end + 1, from).replace('}', '').trim());
    blocks.push({ open, end: closing(code, open), head: before ? `${head} of ${before.head}` : head });
  }
  const sites = [];
  let last = -1;
  for (const match of code.slice(start, end).matchAll(LANGUAGES[language].assertion)) {
    const at = start + match.index;
    const from = statementStart(at);
    if (from === last || /\.\s*Run\s*\($/.test(match[0])) continue;
    last = from;
    let to = at;
    for (; to < end && !';{}\n'.includes(code[to]); to += 1) if ('(['.includes(code[to])) to = Math.max(to, closing(code, to));
    const around = blocks.filter(one => at > one.open && at < one.end).map(one => squeeze(one.head));
    // A guard without braces stands on the line above what it guards.
    const above = code.slice(0, from).trimEnd();
    const guard = above.slice(above.lastIndexOf('\n') + 1).trim();
    if (/^(?:\}\s*)?(?:else\s+)?(?:if|for|while)\s*\(.*\)$|\b(?:else|do)$/.test(guard)) around.push(guard);
    sites.push(textSite(code.slice(from, to), around, given));
  }
  return sites;
}

/** A helper outside the tests asserts for any of them, so what it asserts stays with each. */
function sharedSites(code, language, bodies) {
  let rest = code;
  for (const [from, to] of bodies) rest = rest.slice(0, from) + rest.slice(from, to).replace(/[^\n]/g, ' ') + rest.slice(to);
  return braceSites(rest, language, 0, rest.length);
}
const annotationNames = head => [...head.matchAll(/@\s*([\w.:]+)/g)].map(match => changed('@' + match[1]));

function pythonTests(raw) {
  let code = blank(raw, 'py')?.replace(/\\\n/g, '  ');
  if (!code) return code === '' ? [] : null;
  // One statement is one line, also when it is written over several.
  for (let at = 0; at < code.length; at += 1) {
    if (!CLOSING[code[at]]) continue;
    const end = closing(code, at);
    if (end < 0) return null;
    code = code.slice(0, at) + code.slice(at, end + 1).replace(/\n/g, ' ') + code.slice(end + 1);
    at = end;
  }
  const file = [];
  const tests = [];
  const shared = [];
  const stack = [];
  let decorators = [];
  let offset = 0;
  for (const line of code.split('\n')) {
    const start = offset;
    offset += line.length + 1;
    if (!line.trim()) continue;
    const indent = line.search(/\S/);
    let left = null;
    while (stack.length && stack.at(-1).indent >= indent) left = stack.pop();
    const words = line.trim();
    const compound = /^(?:if|elif|else|while|except|match|case)\b/.test(words);
    const header = squeeze(raw.slice(start, start + line.length)) + (/^(?:elif|else|except)\b/.test(words) && left?.guard ? ' of ' + left.guard : '');
    const test = stack.find(one => one.test)?.test;
    const found = markers(code, raw, 'py', start, start + line.length);
    if (test) {
      const guards = [...stack.filter(one => one.inTest && one.guard).map(one => one.guard), ...(compound ? [header] : [])];
      test.conditions.push(...found.map(one => off([one.key, ...guards].join(' '))));
      const idle = stack.some(one => one.inner && code.match(new RegExp(`\\b${one.inner}\\s*\\(|[(,=]\\s*${one.inner}\\b`, 'g')).length < 2);
      const inners = stack.filter(one => one.inTest && (one.inner || one.block)).map(one => one.block ?? 'def ' + one.inner);
      if (!idle) test.lines.push({ words, guarded: guards.length > 0, first: indent, around: [...guards, ...inners] });
      const inner = /^(?:async\s+)?def\s+(\w+)/.exec(words)?.[1];
      if (inner) stack.push({ indent, inner, inTest: true });
      if (compound) stack.push({ indent, guard: header, inTest: true });
      else if (/^(?:async\s+)?(?:for|try|with)\b.*:$/.test(words)) stack.push({ indent, block: header, inTest: true });
      continue;
    }
    if (words.startsWith('@')) { decorators.push({ start, line, found }); continue; }
    const name = /^(?:async\s+)?def\s+(\w+)\s*\(/.exec(words)?.[1];
    const group = /^class\s+(\w+)/.exec(words)?.[1];
    const own = [...decorators.flatMap(one => [...one.found, ...annotationNames(one.line)])];
    const owner = stack.findLast(one => one.group)?.conditions ?? file;
    if (group) stack.push({ indent, group, conditions: [...own, changed(words)] });
    else if (name?.startsWith('test') && !stack.some(one => one.helper)) {
      const tables = decorators.filter(one => /\bparametrize\s*\(/.test(one.line)).map(one => {
        const open = one.start + one.line.indexOf('(', one.line.indexOf('parametrize'));
        let at = open + 1;
        while (at < closing(code, open) && code[at] !== ',') at = CLOSING[code[at]] ? closing(code, at) + 1 : at + 1;
        at += 1 + code.slice(at + 1).search(/\S/);
        return tableAt(code, raw, at) ?? { rows: null, labels: [], text: squeeze(raw.slice(at, closing(code, open))) };
      });
      const path = [...stack.filter(one => one.group).map(one => one.group), name];
      const entry = { id: JSON.stringify(path), label: path.join('.'), start, lines: [], tables, groups: stack.filter(one => one.group),
        conditions: [...own, ...stack.filter(one => one.guard).map(one => off('under ' + one.guard))] };
      tests.push(entry);
      stack.push({ indent, test: entry });
      const rest = line.slice(closing(line, line.indexOf('(')) + 1).replace(/^[^:]*:/, '').trim();
      if (rest) { entry.lines.push({ words: rest, guarded: false, first: indent + 1, around: [] }); entry.conditions.push(...found); }
    } else {
      if (new RegExp(LANGUAGES.py.assertion.source).test(words)) shared.push(textSite(words, [], new Map()));
      owner.push(...own.filter(one => one.off), ...found);
      // A test that is taken away or replaced after it was declared: any statement around the tests that names one.
      const names = tests.flatMap(one => JSON.parse(one.id));
      if (!name && (/^(?:setattr|delattr|globals)\s*\(/.test(words) || (words.match(/\w+/g) ?? []).some(word => names.includes(word)))) {
        file.push(off(squeeze(raw.slice(start, start + line.length))));
      }
      if (name) stack.push({ indent, helper: true });
      else if (/^(?:if|elif|else|for|while|try|except|with|match|case)\b.*:$/.test(words)) stack.push({ indent, guard: words });
      else if (/^(?:if|elif|else|for|while)\b/.test(words)) owner.push(changed(words));
    }
    decorators = [];
  }
  return tests.map(({ id, label, conditions, lines, tables, groups }) => {
    let [at, body] = [0, ''];
    const guarded = [];
    for (const line of lines) { guarded.push({ from: at, to: at + line.words.length, guarded: line.guarded }); body += line.words + '\n'; at = body.length; }
    const bare = lines.findIndex(line => line.words.startsWith('return') && line.first === lines[0].first);
    const asserted = lines.findIndex(line => new RegExp(LANGUAGES.py.assertion.source).test(line.words));
    const sites = lines.filter(line => new RegExp(LANGUAGES.py.assertion.source).test(line.words)).map(line => textSite(line.words, line.around, assignedValues(body)));
    return { id, label, text: body, tables, sites: [...sites, ...shared], conditions: [...conditions, ...groups.flatMap(one => one.conditions), ...file,
      ...(/\bexcept\b[^\n]*:\s*(?:pass|return|\.\.\.)/.test(body) ? [changed('its failure is caught')] : []),
      ...(bare >= 0 && bare < asserted ? [off('returns first')] : []),
      ...textBody(body, 'py', index => guarded.find(one => index >= one.from && index <= one.to).guarded)] };
  });
}

function goTests(raw) {
  const code = blank(raw, 'go');
  if (code === null) return null;
  const tests = [];
  const file = [...raw.matchAll(/^\/\/\s*(?:go:build|\+build)\b.*$/gm)].map(match => off(match[0]));
  let last = 0;
  const bodies = [];
  for (const match of code.matchAll(/^func\s+(?:\(([^)]*)\)\s*)?((?:Test|Fuzz|Example|Benchmark)\w*)\s*\(/gm)) {
    const open = code.indexOf('{', closing(code, match.index + match[0].length - 1));
    const end = open < 0 ? -1 : closing(code, open);
    if (end < 0) return null;
    file.push(...markers(code, raw, 'go', last, match.index));
    last = end;
    bodies.push([open, end]);
    const body = code.slice(open, end);
    const path = [...(match[1] ? [match[1].trim().split(/[\s*]+/).at(-1)] : []), match[2]];
    // The subtests: by the name they are run with, by the names in the table, and by the number of its rows.
    const labels = [...body.matchAll(/\.\s*Run\s*\(\s*|\b(?:name|desc|description|title|scenario)\s*:\s*(?=")/gi)].map(found => {
      const at = open + found.index + found[0].length;
      return code[at] === '"' ? raw.slice(at, code.indexOf('"', at + 1) + 1) : raw.slice(at).split(',')[0];
    });
    const tables = [...body.matchAll(/(?:\[\]|map\[[^\]]*\])\s*struct\s*\{/g)].map(found => {
      const rows = closing(code, open + found.index + found[0].length - 1) + 1;
      return code[rows] === '{' ? tableAt(code, raw, rows) : null;
    }).filter(Boolean);
    tests.push({ id: JSON.stringify(path), label: path.join('.'), text: raw.slice(open, end), sites: braceSites(code, 'go', open, end),
      tables: [...tables, { rows: labels.length, labels, text: '' }],
      conditions: [...markers(code, raw, 'go', open, end), ...textBody(body, 'go', () => false)] });
  }
  file.push(...markers(code, raw, 'go', last, code.length));
  const shared = sharedSites(code, 'go', bodies);
  return tests.map(test => ({ ...test, sites: [...test.sites, ...shared], conditions: [...test.conditions, ...file] }));
}

const TEST_ANNOTATION = /@\s*(?:\w+\s*\.\s*)*(?:Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate|Theory|Property)\b/g;
function jvmTests(raw, language) {
  const code = blank(raw, language);
  if (code === null) return null;
  const tests = [];
  const bodies = [];
  let readable = true;
  function members(start, end, path, conditions) {
    const own = [...conditions];
    const found = [];
    for (let at = start, from = start; at < end; at += 1) {
      if (code[at] === ';') { own.push(...markers(code, raw, language, from, at)); from = at + 1; continue; }
      if (!CLOSING[code[at]]) continue;
      const last = closing(code, at);
      if (last < 0) { readable = false; return; }
      if (code[at] === '{') { found.push({ from, open: at, last }); from = last + 1; }
      at = last;
    }
    for (const { from, open, last } of found) {
      const head = code.slice(from, open);
      let plain = head;
      for (let match; (match = /@\s*[\w.:]+\s*(\()?/.exec(plain));) {
        const stop = match[1] ? closing(plain, match.index + match[0].length - 1) + 1 : match.index + match[0].length;
        plain = plain.slice(0, match.index) + ' '.repeat(stop - match.index) + plain.slice(stop);
      }
      const group = /\b(?:class|interface|object|record|enum)\s+(\w+)/.exec(plain)?.[1];
      const annotated = head.match(TEST_ANNOTATION)?.length ?? 0;
      const name = (language === 'kt' ? /\bfun\s+(?:<[^>]*>\s*)?(\w+|`[^`]+`)\s*\(/ : /(\w+)\s*\(/).exec(plain)?.[1];
      const switches = markers(code, raw, language, from, open);
      if (group && !annotated) members(open + 1, last, [...path, group], [...own, ...switches, ...annotationNames(head)]);
      else if (annotated > 1 || (annotated && !name)) readable = false;
      else if (annotated || /^test\w*/.test(name ?? '')) {
        const body = code.slice(open, last);
        const conditional = [...body.matchAll(/\bif\s*\(/g)].map(match => {
          const next = closing(body, match.index + match[0].length - 1) + 1;
          const first = next + body.slice(next).search(/\S|$/);
          return [match.index, body[first] === '{' ? closing(body, first) : body.indexOf(';', first)];
        });
        const tables = [...head.matchAll(/@\s*\w*Source\w*\s*\(/g)].map(match => {
          const args = from + match.index + match[0].length - 1;
          const list = code.slice(args, closing(code, args)).search(/[[{]/);
          return list >= 0 ? tableAt(code, raw, args + list) : { rows: null, labels: [], text: squeeze(raw.slice(args, closing(code, args) + 1)) };
        });
        bodies.push([open, last]);
        tests.push({ id: JSON.stringify([...path, name]), label: [...path, name].join('.'), text: raw.slice(from, last), tables, owner: own,
          sites: braceSites(code, language, open, last),
          conditions: [...switches, ...annotationNames(head), ...markers(code, raw, language, open, last),
            ...textBody(body, language, index => conditional.some(([first, stop]) => index > first && index < stop))] });
      } else own.push(...switches, ...markers(code, raw, language, open, last));
    }
    own.push(...markers(code, raw, language, found.at(-1)?.last ?? start, end));
  }
  members(0, code.length, [], []);
  const shared = readable ? sharedSites(code, language, bodies) : [];
  return readable ? tests.map(({ owner, ...test }) => ({ ...test, sites: [...test.sites, ...shared], conditions: [...test.conditions, ...owner] })) : null;
}

/* ---------------------------------------------------------------- Comparison */

function testsOf(text, path) {
  if (/\.[cm]?[jt]sx?$/.test(path)) return scriptTests(text, path);
  if (path.endsWith('.py')) return pythonTests(text);
  if (path.endsWith('.go')) return goTests(text);
  const jvm = /\.(java|kt)$/.exec(path)?.[1];
  return jvm ? jvmTests(text, jvm) : null;
}

function byId(tests) {
  const groups = new Map();
  for (const test of tests) groups.set(test.id, [...groups.get(test.id) ?? [], test]);
  return groups;
}

function tableProblem(before, after) {
  if (after.length < before.length) return 'lost its table';
  for (const [index, table] of after.entries()) {
    const old = before[index];
    if (!old) {
      if (table.rows === null) return 'now depends on a list that cannot be read';
    } else if (old.rows === null || table.rows === null) {
      if (old.rows !== table.rows || old.text !== table.text) return 'has another list of cases';
    } else {
      if (table.rows < old.rows) return 'has fewer cases';
      const labels = [...table.labels];
      for (const label of old.labels) {
        if (!labels.includes(label)) return `lost its case ${label}`;
        labels.splice(labels.indexOf(label), 1);
      }
    }
  }
  return null;
}

const wholeOf = test => JSON.stringify([test.text, test.conditions.map(one => one.key).sort(), test.tables, test.sites]);

/** Whether every condition of `after` was already one of `before`. */
function noNewCondition(after, before) {
  const known = [...before];
  return after.every(condition => {
    const index = known.indexOf(condition);
    if (index >= 0) known.splice(index, 1);
    return index >= 0;
  });
}

/** The assertion of `before` that none of `after` is for certain, or null. Each needs its own, in the same order. */
function lostSite(before, after) {
  let next = 0;
  for (const site of before) {
    while (next < after.length && !(after[next].shape === site.shape && noNewCondition(after[next].conditions, site.conditions))) next += 1;
    if (next === after.length) return site;
    next += 1;
  }
  // A copy of an assertion that stays cannot stand for another one that is gone.
  const rest = after.map(site => site.text);
  const gone = before.filter(site => {
    const index = rest.indexOf(site.text);
    if (index >= 0) rest.splice(index, 1);
    return index < 0;
  });
  const old = new Set(before.map(site => site.text));
  return gone.length > rest.filter(text => !old.has(text)).length ? gone[0] : null;
}

/** Why the tests of `after` are not every active test of `before` and new ones that run, or null. `before` is null for a new file. */
export function lostCheck(before, after, path) {
  if (before === after) return null;
  const old = before === null ? [] : testsOf(before, path);
  const next = testsOf(after, path);
  if (!old || !next) return 'its tests cannot be read';
  if (!next.length) return 'it declares no test that can be read';
  const [was, is] = [byId(old), byId(next)];
  for (const [id, group] of was) {
    const now = is.get(id) ?? [];
    const { label } = group[0];
    if (!now.length) return `"${label}" is gone`;
    if (group.length > 1 || now.length > 1) {
      // Tests with one name cannot be told apart, so none of them may change.
      if (JSON.stringify(group.map(wholeOf).sort()) !== JSON.stringify(now.map(wholeOf).sort())) return `"${label}" is declared more than once and changed`;
      continue;
    }
    const known = group[0].conditions.map(one => one.key);
    const added = now[0].conditions.find(({ key }) => {
      const index = known.indexOf(key);
      if (index >= 0) known.splice(index, 1);
      return index < 0;
    });
    if (added) return `"${label}" has a new condition: ${added.key}`;
    const problem = tableProblem(group[0].tables, now[0].tables);
    if (problem) return `"${label}" ${problem}`;
    const lost = lostSite(group[0].sites, now[0].sites);
    if (lost) return `"${label}" no longer runs its assertion ${lost.text}`;
  }
  for (const [id, group] of is) {
    const switched = was.has(id) ? null : group.flatMap(test => test.conditions).find(one => one.off);
    if (switched) return `the new test "${group[0].label}" may not run: ${switched.key}`;
  }
  return null;
}
