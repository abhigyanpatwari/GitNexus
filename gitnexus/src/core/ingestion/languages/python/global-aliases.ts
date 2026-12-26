import type { SyntaxNode } from 'tree-sitter';
import { pythonStringLiteral } from './string-literal.js';

interface Store {
  readonly name: string;
  readonly node: SyntaxNode;
  readonly env: { node: SyntaxNode; directives: ReadonlyMap<string, string> };
  readonly annotationOnly?: boolean;
}

// A redirected binding can become visible after a direct module-level call to its
// installer. Conditional, decorated, deferred and multiply bound installers do
// not establish the order or identity of the write.
function aliasStatement(node: SyntaxNode): SyntaxNode | undefined {
  const assignment = node.type === 'identifier' ? node.parent : node;
  if (!assignment || (assignment.type !== 'assignment' && assignment.type !== 'named_expression'))
    return undefined;
  const left = assignment.childForFieldName('left') ?? assignment.childForFieldName('name');
  if (left?.type !== 'identifier') return undefined;
  const rhs = assignment.childForFieldName('right') ?? assignment.childForFieldName('value');
  if (rhs?.type !== 'identifier') return undefined;
  let expression = assignment;
  while (expression.parent?.type === 'parenthesized_expression') expression = expression.parent;
  const statement = expression.parent;
  if (statement?.type === 'expression_statement' || statement?.type === 'return_statement') {
    return statement;
  }
  if (
    statement?.type === 'if_statement' &&
    statement.childForFieldName('condition')?.id === expression.id
  ) {
    return statement;
  }
  return undefined;
}

const beforeStore = new Set([
  'global_statement',
  'expression_statement',
  'comment',
  'pass_statement',
]);

// A nested function, lambda or class body has its own frame, so a yield or a binding inside it
// does not belong to the installer. Defaults, decorators, base classes and a comprehension's
// first iterable are evaluated by the installer itself and stay in view.
const separateFrames = new Set(['function_definition', 'lambda', 'class_definition']);

function someInOwnFrame(root: SyntaxNode, matches: (node: SyntaxNode) => boolean): boolean {
  const pending = [root];
  let node = pending.pop();
  while (node) {
    if (matches(node)) return true;
    const ownBody = separateFrames.has(node.type) ? node.childForFieldName('body') : null;
    for (const child of node.namedChildren) {
      if (child.id !== ownBody?.id) pending.push(child);
    }
    node = pending.pop();
  }
  return false;
}

const targetLists = new Set([
  'pattern_list',
  'tuple_pattern',
  'list_pattern',
  'list_splat_pattern',
]);

/** CPython compares identifiers after Unicode compatibility normalization. */
function sameIdentifier(spelling: string | undefined, name: string): boolean {
  return spelling?.normalize('NFKC') === name.normalize('NFKC');
}

function targetBinds(target: SyntaxNode | null, name: string): boolean {
  if (!target) return false;
  if (target.type === 'identifier') return sameIdentifier(target.text, name);
  return targetLists.has(target.type) && target.namedChildren.some((c) => targetBinds(c, name));
}

// An assignment without a value only annotates the name.
function bindsName(node: SyntaxNode, name: string): boolean {
  switch (node.type) {
    case 'named_expression':
      return sameIdentifier(node.childForFieldName('name')?.text, name);
    case 'assignment':
      return (
        node.childForFieldName('right') !== null &&
        targetBinds(node.childForFieldName('left'), name)
      );
    case 'augmented_assignment':
      return targetBinds(node.childForFieldName('left'), name);
    default:
      return false;
  }
}

function yieldsInOwnFrame(body: SyntaxNode): boolean {
  return someInOwnFrame(body, (node) => node.type === 'yield');
}

function aliasSource(node: SyntaxNode): SyntaxNode | undefined {
  const assignment = node.type === 'identifier' ? node.parent : node;
  const rhs = assignment?.childForFieldName('right') ?? assignment?.childForFieldName('value');
  return rhs?.type === 'identifier' ? rhs : undefined;
}

function isParameter(fn: SyntaxNode, name: string): boolean {
  const parameters = fn.childForFieldName('parameters')?.namedChildren ?? [];
  return parameters.some((parameter) => sameIdentifier(parameterName(parameter), name));
}

function globalInstaller(store: Store): SyntaxNode | undefined {
  const fn = store.env.node;
  if (
    fn.type !== 'function_definition' ||
    fn.parent?.type !== 'module' ||
    fn.firstChild?.type === 'async'
  )
    return undefined;
  const body = fn.childForFieldName('body');
  const statement = aliasStatement(store.node);
  if (!body || statement?.parent?.id !== body.id) return undefined;
  if (yieldsInOwnFrame(body)) return undefined;
  // The annotation describes the parameter's value only while nothing rebinds the parameter.
  const source = aliasSource(store.node)?.text;
  const rebinds = (statement: SyntaxNode) =>
    source !== undefined &&
    isParameter(fn, source) &&
    someInOwnFrame(statement, (node) => bindsName(node, source));
  for (const preceding of body.namedChildren) {
    if (preceding.id === statement.id) return fn;
    if (!beforeStore.has(preceding.type) || rebinds(preceding)) break;
  }
  return undefined;
}

function directCalls(root: SyntaxNode): Map<string, SyntaxNode[]> {
  const calls = new Map<string, SyntaxNode[]>();
  for (const statement of root.namedChildren) {
    if (statement.type !== 'expression_statement') continue;
    const call = statement.firstNamedChild;
    if (call?.type !== 'call') continue;
    const target = call.childForFieldName('function');
    if (target?.type !== 'identifier') continue;
    const name = target.text.normalize('NFKC');
    const prior = calls.get(name) ?? [];
    prior.push(call);
    calls.set(name, prior);
  }
  return calls;
}

const namespaceBuiltins = new Set(['globals', 'locals', 'vars']);

function removePossibleName(calls: Map<string, SyntaxNode[]>, name: string | undefined): void {
  if (name === undefined) calls.clear();
  else calls.delete(name);
}

function removeNamespaceRead(expression: SyntaxNode, calls: Map<string, SyntaxNode[]>): void {
  const parent = expression.parent;
  const item =
    parent?.type === 'subscript' && parent.childForFieldName('value')?.id === expression.id
      ? parent.childForFieldName('subscript')
      : null;
  removePossibleName(calls, item ? pythonStringLiteral(item) : undefined);
}

function removeDescriptorRead(attribute: SyntaxNode, calls: Map<string, SyntaxNode[]>): void {
  const call = attribute.parent;
  if (call?.type !== 'call' || call.childForFieldName('function')?.id !== attribute.id) {
    // Saving the reader lets later calls look up an arbitrary installer.
    calls.clear();
    return;
  }
  const args = call
    .childForFieldName('arguments')
    ?.namedChildren.filter((arg) => arg.type !== 'comment');
  // Binding the descriptor supplies the receiver. Both forms take the name last.
  const key = args?.at(-1);
  removePossibleName(calls, key && pythonStringLiteral(key));
}

function removeNamespaceReference(identifier: SyntaxNode, calls: Map<string, SyntaxNode[]>): void {
  const name = identifier.text.normalize('NFKC');
  const parent = identifier.parent;
  if (!parent) return;
  const attribute =
    parent.type === 'attribute' && parent.childForFieldName('attribute')?.id === identifier.id;
  if (attribute && name === '__dict__') {
    removeNamespaceRead(parent, calls);
    return;
  }
  if (attribute && name === '__getattribute__') {
    removeDescriptorRead(parent, calls);
    return;
  }
  if (!namespaceBuiltins.has(name)) return;
  const callee = attribute ? parent : identifier;
  const call = callee.parent;
  if (call?.type === 'call' && call.childForFieldName('function')?.id === callee.id) {
    removeNamespaceRead(call, calls);
  } else {
    // A saved namespace builtin may be called through another name later.
    calls.clear();
  }
}

function removeGetattrCall(call: SyntaxNode, calls: Map<string, SyntaxNode[]>): void {
  const target = call.childForFieldName('function');
  const name = target?.type === 'attribute' ? target.childForFieldName('attribute') : target;
  if (name?.type !== 'identifier' || name.text.normalize('NFKC') !== 'getattr') return;
  const args = call
    .childForFieldName('arguments')
    ?.namedChildren.filter((arg) => arg.type !== 'comment');
  removePossibleName(calls, args?.[1] && pythonStringLiteral(args[1]));
}

/** Reflective reads can reach an installer through a namespace or an attribute.
 * A literal key narrows the uncertainty to that exact runtime name. */
function removeReflectiveCalls(root: SyntaxNode, calls: Map<string, SyntaxNode[]>): void {
  for (const identifier of root.descendantsOfType('identifier')) {
    if (calls.size === 0) return;
    removeNamespaceReference(identifier, calls);
  }
  for (const call of root.descendantsOfType('call')) {
    if (calls.size === 0) return;
    removeGetattrCall(call, calls);
  }
}

function unescapedModuleCalls(root: SyntaxNode): Map<string, SyntaxNode[]> {
  const calls = directCalls(root);
  if (calls.size === 0) return calls;
  removeReflectiveCalls(root, calls);
  const knownUses = new Set<number>();
  for (const sites of calls.values()) {
    for (const site of sites) {
      const target = site.childForFieldName('function');
      if (target) knownUses.add(target.id);
    }
  }
  for (const identifier of root.descendantsOfType('identifier')) {
    const name = identifier.text.normalize('NFKC');
    if (!calls.has(name) || knownUses.has(identifier.id)) continue;
    const owner = identifier.parent;
    if (
      owner?.type !== 'function_definition' ||
      owner.childForFieldName('name')?.id !== identifier.id
    ) {
      // An indirect reference can call the installer with another value.
      calls.delete(name);
    }
  }
  return calls;
}

const fixedParameters = new Set([
  'identifier',
  'typed_parameter',
  'default_parameter',
  'typed_default_parameter',
]);

function parameterName(node: SyntaxNode): string | undefined {
  const name =
    node.type === 'identifier' ? node : (node.childForFieldName('name') ?? node.firstNamedChild);
  return name?.text.normalize('NFKC');
}

/** Bind the simple fixed signature before using any argument as type evidence.
 * Python rejects the entire call if any slot is supplied twice or is missing. */
function bindInstallerArguments(
  call: SyntaxNode,
  parameters: readonly SyntaxNode[],
): ReadonlyMap<string, SyntaxNode> | undefined {
  const values = new Map<string, SyntaxNode>();
  const names = parameters.map(parameterName);
  const argumentsNode = call.childForFieldName('arguments');
  if (!argumentsNode || argumentsNode.hasError) return undefined;
  let position = 0;
  for (const arg of argumentsNode.namedChildren) {
    if (arg.type === 'comment') continue;
    if (arg.type === 'list_splat' || arg.type === 'dictionary_splat') return undefined;
    const named = arg.type === 'keyword_argument';
    const name = named ? arg.childForFieldName('name')?.text.normalize('NFKC') : names[position++];
    const value = named ? arg.childForFieldName('value') : arg;
    if (!name || !value || !names.includes(name) || values.has(name)) return undefined;
    values.set(name, value);
  }
  return applyInstallerDefaults(parameters, names, values);
}

function applyInstallerDefaults(
  parameters: readonly SyntaxNode[],
  names: readonly (string | undefined)[],
  values: Map<string, SyntaxNode>,
): ReadonlyMap<string, SyntaxNode> | undefined {
  for (const [index, parameter] of parameters.entries()) {
    const name = names[index];
    if (!name) return undefined;
    if (values.has(name)) continue;
    const fallback = parameter.childForFieldName('value');
    if (!fallback) return undefined;
    values.set(name, fallback);
  }
  return values;
}

/** A local constructor name must lead to a visible, undecorated class declaration. */
function resolvesToClass(name: string, bindings: ReadonlyMap<string, Store | undefined>): boolean {
  const seen = new Set<string>();
  while (!seen.has(name)) {
    seen.add(name);
    const binding = bindings.get(name)?.node;
    if (binding?.type === 'class_definition')
      return binding.parent?.type !== 'decorated_definition';
    const value = binding?.type === 'assignment' ? binding.childForFieldName('right') : null;
    if (value?.type !== 'identifier') return false;
    name = value.text.normalize('NFKC');
  }
  return false;
}

/** Prove the value read from a local or module name at the redirected assignment. */
function constructedAliasSource(
  name: string,
  store: Store,
  locals: readonly Store[],
  moduleBindings: ReadonlyMap<string, Store | undefined>,
  calls: readonly SyntaxNode[],
): boolean {
  const local = locals.filter((event) => sameIdentifier(event.name, name) && !event.annotationOnly);
  const available = local.filter((event) => event.node.startIndex < store.node.startIndex);
  const source = local.length ? available.length === 1 && available[0] : moduleBindings.get(name);
  if (!source) return false;
  const assignment = source.node;
  const target = assignment.childForFieldName('left');
  if (
    assignment.type !== 'assignment' ||
    target?.type !== 'identifier' ||
    !sameIdentifier(target.text, name)
  )
    return false;
  const statement = assignment.parent;
  const frame = local.length ? store.env.node.childForFieldName('body') : source.env.node;
  if (statement?.type !== 'expression_statement' || statement.parent?.id !== frame?.id)
    return false;
  if (!local.length && calls.some((call) => call.startIndex < assignment.endIndex)) return false;
  const value = assignment.childForFieldName('right');
  const callee = value?.type === 'call' ? value.childForFieldName('function') : null;
  if (callee?.type !== 'identifier') return false;
  const definition = moduleBindings.get(callee.text.normalize('NFKC'))?.node;
  return (
    definition?.type === 'class_definition' &&
    definition.parent?.type !== 'decorated_definition' &&
    !(local.length && locals.some((event) => sameIdentifier(event.name, callee.text)))
  );
}

/** An annotation does not check the supplied value. Only a visibly matching
 * construction can transfer an annotated parameter's type to a new global. */
function argumentsSupportAlias(
  store: Store,
  fn: SyntaxNode,
  calls: readonly SyntaxNode[],
  moduleBindings: ReadonlyMap<string, Store | undefined>,
  locals: readonly Store[],
): boolean {
  const rhs = aliasSource(store.node);
  if (!rhs) return false;
  const parameters =
    fn.childForFieldName('parameters')?.namedChildren.filter((param) => param.type !== 'comment') ??
    [];
  if (!parameters.every((param) => fixedParameters.has(param.type))) return false;
  const bindings = calls.map((call) => bindInstallerArguments(call, parameters));
  if (bindings.some((bound) => !bound)) return false;
  const sourceName = rhs.text.normalize('NFKC');
  const parameter = parameters.find((param) => parameterName(param) === sourceName);
  if (!parameter) return constructedAliasSource(sourceName, store, locals, moduleBindings, calls);
  const annotation = parameter.childForFieldName('type')?.text.normalize('NFKC');
  if (!annotation) return false;
  // The same spelling can denote a different constructor by the time the installer runs.
  const constructor = moduleBindings.get(annotation);
  if (!constructor || !resolvesToClass(annotation, moduleBindings)) return false;
  return bindings.every((bound) => {
    const argument = bound?.get(sourceName);
    return (
      argument?.type === 'call' &&
      sameIdentifier(argument.childForFieldName('function')?.text, annotation) &&
      constructor.node.endIndex <= argument.startIndex
    );
  });
}

function indexAliasStores<T extends Store>(
  events: readonly T[],
  writesModule: (store: T) => boolean,
) {
  const unique = new Map<string, T | undefined>();
  const locals = new Map<number, Store[]>();
  for (const event of events) {
    if (event.annotationOnly) continue;
    if (writesModule(event)) {
      const name = event.name.normalize('NFKC');
      unique.set(name, unique.has(name) ? undefined : event);
    } else if (event.env.node.type === 'function_definition') {
      const id = event.env.node.id;
      const frame = locals.get(id);
      if (frame) frame.push(event);
      else locals.set(id, [event]);
    }
  }
  return { unique, locals };
}

export function globalAliasActivations<T extends Store>(
  root: SyntaxNode,
  events: readonly T[],
  writesModule: (store: T) => boolean,
): Map<string, SyntaxNode> {
  const result = new Map<string, SyntaxNode>();
  if (!events.some((event) => event.env.directives.get(event.name) === 'module')) return result;
  const { unique, locals } = indexAliasStores(events, writesModule);
  const calls = unescapedModuleCalls(root);
  for (const store of unique.values()) {
    if (store?.env.directives.get(store.name) !== 'module') continue;
    const fn = globalInstaller(store);
    const name = fn?.childForFieldName('name')?.text.normalize('NFKC');
    if (!fn || !name || unique.get(name)?.node.id !== fn.id) continue;
    const installations = (calls.get(name) ?? []).filter((site) => site.startIndex > fn.endIndex);
    const [first] = installations;
    if (first && argumentsSupportAlias(store, fn, installations, unique, locals.get(fn.id) ?? [])) {
      result.set(store.name, first);
    }
  }
  return result;
}
