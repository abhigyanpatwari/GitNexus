import type { ExtractedDecoratorRoute } from '../../workers/parse-worker.js';
import { pythonDecoratorRouteHandlerName } from '../../route-extractors/python-decorator-handler.js';
import { pythonValueBindingsInScope, pythonWrittenScope } from './builtin-descriptors.js';
import { roleOf as parameterRole } from './call-binding.js';
import { hasPythonProvenCallShape, isPythonStaticLikeMethod } from './receiver-binding.js';
import { pythonRouteStringLiteral, pythonStringLiteral } from './string-literal.js';
import { parseConstOperands, type Operand } from '../../route-extractors/python-const-resolver.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { normalizeRouteMethod } from '../../route-extractors/route-path.js';

/** Use the same grouping and literal rules for inline paths and module constants. */
export function pythonRouteOperands(node: SyntaxNode | null): Operand[] | null {
  return parseConstOperands(node, 0, pythonRouteStringLiteral, unwrapped);
}

type PythonRouteDecoratorName = 'route' | 'api_route';

function asPythonRouteDecoratorName(
  name: string | undefined,
): PythonRouteDecoratorName | undefined {
  return name === 'route' || name === 'api_route' ? name : undefined;
}

/** The decorator attribute for route methods, normalized for fullwidth spelling. */
function pythonRouteDecoratorName(
  decoratorNode: SyntaxNode,
): PythonRouteDecoratorName | undefined {
  const call = decoratorNode.namedChildren.find((child) => child.type === 'call');
  return asPythonRouteDecoratorName(
    call?.childForFieldName('function')?.childForFieldName('attribute')?.text.normalize('NFKC'),
  );
}

/** The worker already handles ASCII spellings. Only recover Python identifiers
 * whose source spelling differs from the attribute used at runtime. */
export function normalizedPythonRoutes(
  tree: SyntaxNode['tree'],
  filePath: string,
  lineOffset: number,
): ExtractedDecoratorRoute[] {
  const routes: ExtractedDecoratorRoute[] = [];
  if (!/\P{ASCII}/u.test(tree.rootNode.text)) return routes;
  for (const node of tree.rootNode.descendantsOfType('decorator')) {
    const target = node.firstNamedChild?.childForFieldName('function');
    const name = target?.childForFieldName('attribute')?.text;
    const normalized = asPythonRouteDecoratorName(name?.normalize('NFKC'));
    // The generic query handles ASCII spellings; only recover non-ASCII ones.
    if (!name || !normalized || name === normalized) continue;
    const receiver = target?.childForFieldName('object');
    if (receiver?.type !== 'identifier') continue;
    const path = pythonDecoratorRoutePath(node, undefined);
    if (!path) continue;
    const handlerName = pythonDecoratorRouteHandlerName(node);
    for (const httpMethod of pythonDecoratorRouteMethods(node) ?? []) {
      routes.push({
        filePath,
        httpMethod,
        decoratorName: normalized,
        decoratorReceiver: receiver.text,
        lineNumber: node.startPosition.row + lineOffset,
        ...(handlerName ? { handlerName } : {}),
        ...path,
      });
    }
  }
  return routes;
}

/** Keep the known positional prefix. Only literal lists and tuples establish
 * how many slots a spread supplies, including zero. */
function positionalArguments(args: SyntaxNode) {
  const values: SyntaxNode[] = [];
  for (const arg of partsOf(args)) {
    if (arg.type === 'keyword_argument' || arg.type === 'dictionary_splat') continue;
    if (arg.type !== 'list_splat') {
      values.push(arg);
      continue;
    }
    const [operand] = partsOf(arg);
    const sequence = operand && unwrapped(operand);
    if (sequence?.type !== 'tuple' && sequence?.type !== 'list') return { values, complete: false };
    for (const item of partsOf(sequence)) {
      if (item.type === 'list_splat') return { values, complete: false };
      values.push(item);
    }
  }
  return { values, complete: true };
}

/** The generic query always captures the decorator, even without a positional path. */
export function pythonDecoratorRoutePath(
  decoratorNode: SyntaxNode,
  captured: SyntaxNode | undefined,
): { routePath: string; routePathExpr?: string; routePathOperands?: Operand[] } | undefined {
  if (!captured) {
    const name = pythonRouteDecoratorName(decoratorNode);
    if (!name) return;
    const call = decoratorNode.namedChildren.find((child) => child.type === 'call');
    const args = call?.childForFieldName('arguments');
    if (!args) return;
    // Flask declares the path as `rule`; FastAPI's api_route declares it as `path`.
    // An explicit path keyword can follow a positional expansion that supplies no arguments.
    captured = optionValue(args, name === 'api_route' ? 'path' : 'rule') ?? undefined;
    if (!captured) {
      const { values, complete } = positionalArguments(args);
      if (!complete || values.length !== 1) return;
      captured = values[0];
    }
  }
  if (!captured) return;
  const path = unwrapped(captured);
  if (path.type === 'identifier' || path.type === 'binary_operator') {
    const operands = pythonRouteOperands(path);
    if (!operands) return;
    return { routePath: '', routePathExpr: path.text, routePathOperands: operands };
  }
  const routePath = pythonRouteStringLiteral(path);
  return routePath === undefined ? undefined : { routePath };
}

/**
 * HTTP methods of an `@<app>.route(path, methods=[...])` (Flask, #4873) or
 * `@<router>.api_route(path, methods=[...])` (FastAPI, #4875) decorator, or
 * `undefined` for a decorator whose name is the verb (`@app.post`).
 *
 * Without `methods` (or with `None`) the route answers GET, the framework's own
 * default. A value the file does not spell out, such as a variable or `**options`,
 * yields `*`: the route exists, but claiming a single verb for it would be a guess.
 * A list entry that is not a literal, or that the graph has no name for, such as
 * `PROPFIND`, adds `*` and keeps the methods around it.
 */
export function pythonDecoratorRouteMethods(
  decoratorNode: SyntaxNode,
): readonly string[] | undefined {
  const name = pythonRouteDecoratorName(decoratorNode);
  if (!name) return undefined;
  const call = decoratorNode.namedChildren.find((child) => child.type === 'call');
  const target = call?.childForFieldName('function');
  // Suppress a locally shadowed Flask route for both positional and keyword
  // paths. Returning undefined would invoke the worker's fallback instead.
  if (
    name === 'route' &&
    isLocalRouteDecorator(decoratorNode, target?.childForFieldName('object') ?? null)
  )
    return [];

  const args = call?.childForFieldName('arguments');
  if (!args) return ['*'];

  const value = optionValue(args, 'methods');
  if (value === undefined) return ['GET'];
  if (value === null) return ['*'];
  const expression = unwrapped(value);
  if (expression.type === 'none') return ['GET'];
  const methods = declaredMethods(expression);
  return methods.length > 0 ? [...new Set(methods)] : ['*'];
}

/** Class and instance metadata must not replace route or special attributes. */
function isLiteralField(member: SyntaxNode, receiver?: SyntaxNode): boolean {
  if (member.type !== 'expression_statement') return false;
  const field = member.firstNamedChild;
  if (field?.type !== 'assignment') return false;
  let name = field.childForFieldName('left');
  if (receiver) {
    if (name?.type !== 'attribute' || name.childForFieldName('object')?.text !== receiver.text)
      return false;
    name = name.childForFieldName('attribute');
  }
  if (
    name?.type !== 'identifier' ||
    name.text.normalize('NFKC') === 'route' ||
    name.text.startsWith('__')
  )
    return false;
  const annotation = field.childForFieldName('type');
  const right = field.childForFieldName('right');
  // A bare annotation does not assign the field, but its type may run code.
  if (!right) return !!annotation && inertAnnotation(annotation);
  if (annotation && annotation.firstNamedChild?.type !== 'identifier') return false;
  // Copying a constructor parameter to an ordinary field cannot replace route.
  const source = unwrapped(right);
  if (receiver && source.type === 'identifier') {
    const params = receiver.parent;
    const fn = params?.parent;
    const binding = fn && pythonValueBindingsInScope(fn, source.text)[0];
    return !!binding && binding.closest('parameters')?.id === params?.id;
  }
  return isLiteralMetadata(source);
}

// Check both keys and values. Calls, comprehensions and spreads can run code.
function isLiteralMetadata(source: SyntaxNode): boolean {
  const pending = [source];
  for (const item of pending) {
    const value = unwrapped(item);
    if (['dictionary', 'pair', 'list', 'tuple', 'set'].includes(value.type))
      pending.push(...partsOf(value));
    else if (!isLiteralValue(value)) return false;
  }
  return true;
}

function isLiteralValue(node: SyntaxNode): boolean {
  const value = unwrapped(node);
  if (value.type === 'unary_operator') {
    const argument = value.childForFieldName('argument');
    return argument?.type === 'integer' || argument?.type === 'float';
  }
  return (
    ['integer', 'float', 'true', 'false', 'none'].includes(value.type) ||
    pythonStringLiteral(value) !== undefined
  );
}

/** A constructor may also initialize simple metadata on its own instance. */
function isInertMethod(member: SyntaxNode): boolean {
  const body = member.childForFieldName('body');
  const receiver =
    member.childForFieldName('name')?.text === '__init__'
      ? member.childForFieldName('parameters')?.firstNamedChild
      : null;
  return (
    !!body &&
    partsOf(body).every((statement) => {
      if (statement.type === 'pass_statement') return true;
      if (receiver?.type === 'identifier' && isLiteralField(statement, receiver)) return true;
      const [value, other] = partsOf(statement);
      if (other) return false;
      if (statement.type === 'return_statement') return !value || isLiteralValue(value);
      return (
        statement.type === 'expression_statement' &&
        !!value &&
        (value.type === 'ellipsis' || isLiteralValue(value))
      );
    })
  );
}

function bodyStatements(definition: SyntaxNode): SyntaxNode[] {
  const body = definition.childForFieldName('body');
  if (!body) return [];
  const statements = partsOf(body);
  // Only a leading literal is a docstring. An f-string can run arbitrary code.
  if (statements[0]?.type === 'expression_statement') {
    const [doc, other] = partsOf(statements[0]);
    if (doc && !other && pythonStringLiteral(unwrapped(doc)) !== undefined) statements.shift();
  }
  return statements;
}

/** A null result means an empty class which can inherit its route. */
function onlyStatement(definition: SyntaxNode): SyntaxNode | null | undefined {
  let statements = bodyStatements(definition);
  if (definition.type === 'class_definition') {
    // Special methods can construct another object or change attribute lookup.
    statements = statements.filter((member) => {
      const method = member.childForFieldName('definition') ?? member;
      if (method.type !== 'function_definition') return !isLiteralField(member);
      const name = method.childForFieldName('name')?.text.normalize('NFKC');
      if (!name || name === 'route') return true;
      if (name.startsWith('__')) return method !== member || !isInertMethod(method);
      // Only plain methods and proven builtin descriptors are safe to ignore.
      return !hasPythonProvenCallShape(method);
    });
    if (statements.length === 0) return null;
  }
  if (statements.length === 1) return statements[0];
}

function returnedValue(statement: SyntaxNode | null | undefined): SyntaxNode | undefined {
  if (statement?.type !== 'return_statement') return;
  const [value] = partsOf(statement);
  return value && unwrapped(value);
}

/** A name or literal leaves the identity intact. A call can register a route. */
function inertAnnotation(type: SyntaxNode | null): boolean {
  if (!type) return true;
  const value = type.firstNamedChild;
  return !!value && (value.type === 'identifier' || isLiteralValue(value));
}

/** Accept only a returned identity lambda or its plain nested def equivalent. */
function isIdentityRoute(method: SyntaxNode): boolean {
  const [first, second, extra] = bodyStatements(method);
  if (!first || extra) return false;
  if (!second && first.type === 'pass_statement') return true;

  const fn = second ? first : returnedValue(first);
  let result: SyntaxNode | null | undefined;
  if (second) {
    if (
      first.type !== 'function_definition' ||
      first.children.some((part) => part.type === 'async') ||
      !inertAnnotation(first.childForFieldName('return_type')) ||
      first.childForFieldName('type_parameters') ||
      returnedValue(second)?.text !== first.childForFieldName('name')?.text
    )
      return false;
    result = returnedValue(onlyStatement(first));
  } else if (fn?.type === 'lambda') {
    result = fn.childForFieldName('body');
  }
  const params = fn?.childForFieldName('parameters');
  const args = params && partsOf(params);
  if (args?.length !== 1 || !result) return false;
  const [arg] = args;
  if (!inertAnnotation(arg.childForFieldName('type'))) return false;
  const name = arg.type === 'typed_parameter' ? arg.firstNamedChild : arg;
  return name?.type === 'identifier' && unwrapped(result).text === name.text;
}

function bindingBefore(scope: SyntaxNode, name: string, before: SyntaxNode) {
  if (scope.type === 'block') {
    const root = scope.tree.rootNode;
    const local = scope.closest(['function_definition', 'class_definition']);
    // Methods skip the class namespace. A local or enclosing function
    // binding, or a later module rebind, prevents a stable module lookup.
    if (before.startIndex < scope.startIndex) scope = root;
    else if (local?.type === 'class_definition' && !local.closest('function_definition')) {
      // A class body runs in order. A later class binding does not hide a
      // module name at the point where a method decorator is evaluated.
      const binding = lastBefore(pythonValueBindingsInScope(local, name), before);
      if (binding) return binding.parent;
      scope = root;
    } else if (
      local?.type === 'function_definition' &&
      !local.closest('function_definition') &&
      !pythonValueBindingsInScope(local, name).length
    ) {
      const global = pythonValueBindingsInScope(root, name).at(-1);
      return global && global.startIndex < before.startIndex ? global.parent : undefined;
    } else scope = local ?? root;
  }
  return lastBefore(pythonValueBindingsInScope(scope, name), before)?.parent;
}

// Bindings and writes are in source order. Avoid rescanning a receiver's
// history for every decorator, which may be visited in any order.
function lastBefore<T extends { startIndex: number }>(bindings: readonly T[], before: SyntaxNode) {
  return bindings[firstAtOrAfter(bindings, before) - 1];
}

function firstAtOrAfter(bindings: readonly { startIndex: number }[], before: SyntaxNode) {
  let low = 0;
  let high = bindings.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (bindings[mid].startIndex < before.startIndex) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** In a = b = value, both names share the final assignment's value.
 * Resolve that value before the first name is rebound. */
function assignmentChain(binding: SyntaxNode) {
  let statement = binding;
  while (statement.parent?.type === 'assignment') statement = statement.parent;
  let source = statement;
  while (source.type === 'assignment') {
    if (source.childForFieldName('left')?.type !== 'identifier')
      return { statement, source: binding };
    const right = source.childForFieldName('right');
    if (right?.type !== 'assignment') break;
    source = right;
  }
  return { statement, source };
}

/** Follow direct aliases at the point each name was captured. */
function localBinding(
  block: SyntaxNode,
  name: string,
  before: SyntaxNode,
  captures?: { identifier: SyntaxNode; before: SyntaxNode }[],
): SyntaxNode | undefined {
  for (let depth = 0; depth < 8; depth++) {
    const binding = bindingBefore(block, name, before);
    if (binding?.type === 'function_definition') return binding;
    if (binding?.type !== 'class_definition' && binding?.type !== 'assignment') return;
    // An enclosing suite can supply a binding. A sibling or completed
    // conditional suite does not establish a definite replacement.
    const { statement, source } = assignmentChain(binding);
    const suite = statement.type === 'assignment' ? statement.parent?.parent : statement.parent;
    if (
      !suite ||
      (suite.type !== 'module' && suite.type !== 'block') ||
      suite.endIndex < before.endIndex
    )
      return;
    if (binding.type === 'class_definition') return binding;
    captures?.push({ identifier: binding.childForFieldName('left'), before });
    const value = unwrapped(source.childForFieldName('right'));
    if (value.type !== 'identifier') return source;
    name = value.text;
    before = statement;
  }
}

/** Recognize builtins through simple imports and assignments. */
function isRouteSetter(
  callee: SyntaxNode,
  builtin: 'setattr' | 'delattr' | 'vars' = 'setattr',
): boolean {
  let expected: string = builtin;
  let before = callee;
  let value = unwrapped(callee);
  for (let depth = 0; depth < 8; depth++) {
    if (expected === builtin && value.childForFieldName('attribute')?.text === builtin) {
      value = unwrapped(value.childForFieldName('object'));
      expected = 'builtins';
    }
    if (value.type !== 'identifier') return false;
    const root = value.tree.rootNode;
    const scope = value.closest(['function_definition', 'class_definition']) ?? root;
    const binding =
      bindingBefore(scope, value.text, before) ??
      (scope.id !== root.id ? bindingBefore(root, value.text, before) : undefined);
    if (!binding) return value.text === expected;
    if (binding.type === 'assignment') {
      before = binding;
      value = unwrapped(binding.childForFieldName('right'));
      continue;
    }
    return matchesBuiltinImport(binding, expected);
  }
  return false;
}

function matchesBuiltinImport(binding: SyntaxNode, expected: string): boolean {
  const name = binding.type === 'aliased_import' ? binding.childForFieldName('name') : binding;
  const source = binding.parent;
  if (name?.text !== expected) return false;
  return expected === 'builtins'
    ? source?.type === 'import_statement'
    : source?.childForFieldName('module_name')?.text === 'builtins';
}

/** An unknown key may overwrite the class method. Only exclude a known different key. */
function mayWriteRoute(key: SyntaxNode): boolean {
  const name = pythonStringLiteral(unwrapped(key));
  return name === undefined || name === 'route';
}

function instanceDictionaryOwner(value: SyntaxNode): SyntaxNode | null {
  const dict = unwrapped(value);
  if (dict.type === 'call') {
    const callee = dict.childForFieldName('function');
    const args = dict.childForFieldName('arguments');
    if (!callee || !args || !isRouteSetter(callee, 'vars')) return null;
    const [owner, extra] = partsOf(args);
    return owner && !extra ? owner : null;
  }
  return dict.childForFieldName('attribute')?.text === '__dict__'
    ? dict.childForFieldName('object')
    : null;
}

/** Only a literal key proves deletion. A dynamic key can still write a route. */
function routeDictionaryOwner(subscript: SyntaxNode, deletion: boolean) {
  const key = subscript.childForFieldName('subscript');
  if (!key || subscript.children.some((child) => child.type === ',')) return null; // Tuple key.
  const matches = deletion ? pythonStringLiteral(unwrapped(key)) === 'route' : mayWriteRoute(key);
  return matches ? instanceDictionaryOwner(subscript.childForFieldName('value')) : null;
}

const assignmentPatterns = new Set([
  'pattern_list',
  'tuple_pattern',
  'list_pattern',
  'list_splat_pattern',
]);

/** Descend only through assignment patterns. A route used as an index or
 * as part of a longer attribute access isn't itself assigned. */
function routeWriteTargets(node: SyntaxNode, onBinding?: (name: string) => void): SyntaxNode[] {
  const pending = [node.childForFieldName('left')];
  const targets: SyntaxNode[] = [];
  for (const left of pending) {
    if (left && assignmentPatterns.has(left.type)) {
      pending.push(...partsOf(left));
      continue;
    }
    if (left?.type === 'identifier') {
      if (node.childForFieldName('right')) onBinding?.(left.text);
      continue;
    }
    const owner = routeWriteTarget(node, left);
    if (owner) targets.push(owner);
  }
  return targets;
}

function routeWriteTarget(node: SyntaxNode, left: SyntaxNode | null): SyntaxNode | null {
  if (!left) return routeCallTarget(node);
  const right = node.childForFieldName('right');
  if (!right) return null; // A bare annotation doesn't write the attribute.
  if (left.childForFieldName('attribute')?.text.normalize('NFKC') === 'route')
    return left.childForFieldName('object');
  if (left.type === 'subscript') return routeDictionaryOwner(left, false);
  const owner = instanceDictionaryOwner(left);
  return owner && optionValue(unwrapped(right), 'route') !== undefined ? owner : null;
}

function routeCallTarget(node: SyntaxNode): SyntaxNode | null {
  const callee = node.childForFieldName('function');
  const args = node.childForFieldName('arguments');
  if (!callee || !args) return null;
  if (callee.childForFieldName('attribute')?.text === 'update') {
    const owner = instanceDictionaryOwner(callee.childForFieldName('object'));
    if (!owner) return null;
    // dict.update accepts a mapping followed by keyword options.
    const [first] = partsOf(args);
    if (
      first &&
      first.type !== 'keyword_argument' &&
      first.type !== 'dictionary_splat' &&
      optionValue(unwrapped(first), 'route') !== undefined
    )
      return owner;
    return optionValue(args, 'route') !== undefined ? owner : null;
  }
  if (args.namedChildCount < 3) return null;
  const [receiver, key] = partsOf(args);
  return key && mayWriteRoute(key) && isRouteSetter(callee) ? receiver : null;
}

function instanceFactory(assignment: SyntaxNode | undefined): SyntaxNode | undefined {
  if (assignment?.type !== 'assignment') return;
  const value = unwrapped(assignment.childForFieldName('right'));
  const factory = value.type === 'call' ? value.childForFieldName('function') : null;
  return factory?.type === 'identifier' ? factory : undefined;
}

/** Both setter lookup and no-op detection follow at most one local base. */
function localClass(
  block: SyntaxNode,
  assignment: SyntaxNode | undefined,
  captures?: { identifier: SyntaxNode; before: SyntaxNode }[],
): SyntaxNode[] | undefined {
  if (!assignment) return;
  const factory = instanceFactory(assignment);
  // A class-qualified call already supplies the class. An instance sees the
  // previous binding on the RHS, even in "Docs = Docs()".
  let owner = factory
    ? localBinding(block, factory.text, assignmentChain(assignment).statement, captures)
    : assignment;
  const classes: SyntaxNode[] = [];
  while (classes.length < 2) {
    if (owner?.type !== 'class_definition') return;
    classes.push(owner);
    const base = singleLocalBase(block, owner);
    if (base === null) return;
    if (!base) return classes;
    owner = localBinding(block, base.text, owner, captures);
  }
}

// Undefined ends the chain. Null means that the base cannot be resolved.
function singleLocalBase(block: SyntaxNode, owner: SyntaxNode): SyntaxNode | null | undefined {
  const bases = owner.childForFieldName('superclasses');
  const [base, extra] = bases ? partsOf(bases) : [];
  if (extra || (base && base.type !== 'identifier')) return null;
  if (base?.text === 'object') return bindingBefore(block, 'object', owner) ? null : undefined;
  return base;
}

type SetterParameter = { part: SyntaxNode; index: number | undefined; positionalOnly: boolean };
type SetterTarget = { name: string; deletion?: boolean } & (
  | { scope: SyntaxNode; capture?: SyntaxNode; rebind?: boolean }
  | SetterParameter
);

/** Keep the receiver slot here. The call site knows whether it is implicit. */
function setterParameters(params: SyntaxNode) {
  const parameters = partsOf(params);
  const slash = parameters.findIndex((part) => part.type === 'positional_separator');
  const positions = new Map<number, SetterParameter>();
  let keywordOnly = false;
  for (const part of parameters) {
    const role = parameterRole(part);
    if (role === 'positional-separator') continue;
    if (role !== 'named') {
      // Both a bare * and a named *args end the positional slots.
      keywordOnly = true;
      continue;
    }
    const index = positions.size;
    positions.set(part.startIndex, {
      part,
      index: keywordOnly ? undefined : index,
      positionalOnly: index < slash,
    });
  }
  return positions;
}

type SetterUse = {
  name: string;
  before: SyntaxNode;
  lexical?: SyntaxNode;
  capture?: SyntaxNode;
  rebind?: boolean;
  deletion?: boolean;
};
type MethodHistory = { writes: Map<string, SyntaxNode[]>; latest?: SyntaxNode };
type SetterDispatch = {
  block: SyntaxNode;
  call: SyntaxNode;
  receivers: Map<number, { binding: SyntaxNode; classes?: SyntaxNode[] }>;
  until: number;
  straightLine: boolean;
};
type SetterBody = {
  body: SyntaxNode;
  straightLine: boolean;
  direct: SetterTarget[];
  actions: (SetterUse | SyntaxNode)[];
  parameters?: ReturnType<typeof setterParameters>;
  expanded?: { key: string; until: number; targets: SetterTarget[] };
};

// Tree-sitter can recreate JS wrappers for a definition between calls.
const setterBodies = new WeakMap<SyntaxNode['tree'], Map<number, SetterBody>>();

/** A call evaluates its arguments and an assignment evaluates its RHS before
 * changing the receiver. Defer enclosing actions until their operands finish. */
function* inWriteOrder(nodes: Iterable<SyntaxNode>) {
  const pending: SyntaxNode[] = [];
  for (const node of nodes) {
    while (pending.length) {
      const outer = pending.at(-1);
      if (outer.startIndex <= node.startIndex && node.endIndex <= outer.endIndex) break;
      pending.pop();
      yield outer;
    }
    pending.push(node);
  }
  pending.reverse();
  yield* pending;
}

function* statementActions(child: SyntaxNode) {
  if (child.type === 'delete_statement') yield child;
  const statement =
    child.type === 'expression_statement' ||
    child.type === 'return_statement' ||
    child.type === 'with_item';
  // Visit unconditional operands in evaluation order, without recursing.
  const values = [statement ? child.firstNamedChild : child.childForFieldName('condition')];
  while (values.length) {
    const value = values.pop();
    if (!value) continue;
    const action = unwrapped(value);
    if (action.type === 'assignment' || action.type === 'augmented_assignment') {
      yield action;
      values.push(action.childForFieldName('right'));
      continue;
    }
    if (action.type === 'call') yield action;
    const operands = setterExpressions(action);
    operands.reverse();
    for (const part of operands) values.push(part);
  }
}

/** A loop body may run even when the iteration count is unknown. Exclude
 * statically empty inputs, but still consider the loop's else clause. */
function loopSuites(loop: SyntaxNode) {
  const condition = loop.childForFieldName('condition');
  const iterable = loop.childForFieldName('right');
  const literal = condition && unwrapped(condition).type;
  const source = iterable && unwrapped(iterable);
  const empty =
    source && ['list', 'tuple', 'dictionary'].includes(source.type) && !partsOf(source).length;
  const skipped = literal === 'false' || literal === 'none' || empty;
  return loop.namedChildren.filter((part) =>
    part.type === 'else_clause' ? literal !== 'true' : part.type === 'block' && !skipped,
  );
}

const suiteExits = new Set(['raise_statement', 'break_statement', 'continue_statement']);

/** A guarded write can replace the identity decorator. Visit both branches,
 * stopping at exits within each suite and skipping nested definitions. */
function* setterActions(body: SyntaxNode, statements: SyntaxNode[]) {
  // Calling a generator only creates it, even when the first write precedes
  // the yield. A yield in a nested function belongs to a different frame.
  if (
    body
      .descendantsOfType('yield')
      .some((node) => node.closest(['function_definition', 'lambda'])?.id === body.parent?.id)
  )
    return;

  const pending = [statements];
  for (const suite of pending) {
    for (const child of suite) {
      if (suiteExits.has(child.type)) break;
      yield* statementActions(child);
      if (child.type === 'return_statement') break;
      if (child.type === 'for_statement' || child.type === 'while_statement') {
        pending.push(loopSuites(child));
      } else if (
        [
          'if_statement',
          'elif_clause',
          'else_clause',
          'with_statement',
          'with_clause',
          'try_statement',
          'except_clause',
          'finally_clause',
          'block',
        ].includes(child.type)
      )
        pending.push(child.namedChildren);
    }
  }
}

/** Parenthesized targets parse as tuple patterns. A left operand of a
 * Boolean or arithmetic expression and a bare annotation never write a value. */
function isSubscriptWrite(node: SyntaxNode): boolean {
  let parent = node.parent;
  while (parent && assignmentPatterns.has(parent.type)) {
    node = parent;
    parent = node.parent;
  }
  if (parent?.type === 'delete_statement') return true;
  if (!parent || parent.childForFieldName('left')?.id !== node.id) return false;
  if (parent.type === 'assignment') return !!parent.childForFieldName('right');
  return ['augmented_assignment', 'for_statement', 'for_in_clause'].includes(parent.type);
}

function isGlobalsCall(value: SyntaxNode | null): boolean {
  const call = value && unwrapped(value);
  if (call?.type !== 'call') return false;
  const callee = call.childForFieldName('function');
  const target = callee && unwrapped(callee);
  return target?.type === 'identifier' && target.text.normalize('NFKC') === 'globals';
}

function isGlobalsUpdateArgument(node: SyntaxNode): boolean {
  let args = node.parent;
  while (args?.type === 'parenthesized_expression') args = args.parent;
  if (args?.type === 'dictionary_splat') args = args.parent;
  if (args?.type !== 'argument_list') return false;
  const callee = args.parent?.childForFieldName('function');
  const method = callee && unwrapped(callee);
  return (
    method?.childForFieldName('attribute')?.text.normalize('NFKC') === 'update' &&
    isGlobalsCall(method.childForFieldName('object'))
  );
}

/** Direct globals()[key] writes and globals().update arguments bypass lexical
 * bindings. Keyword names are identifiers, whereas dictionary keys are values. */
function globalsWriteKeys(node: SyntaxNode): string[] {
  let keys: (SyntaxNode | null)[];
  if (node.type === 'subscript') {
    if (!isSubscriptWrite(node) || node.children.some((child) => child.type === ',')) return [];
    if (!isGlobalsCall(node.childForFieldName('value'))) return [];
    keys = [node.childForFieldName('subscript')];
  } else {
    if (!isGlobalsUpdateArgument(node)) return [];
    if (node.type === 'keyword_argument')
      return [node.childForFieldName('name')?.text.normalize('NFKC') ?? '*'];
    keys = partsOf(node).map((pair) => pair.childForFieldName('key'));
  }
  // Neither a tuple nor a literal "*" can name a helper. Reserve '*' for unknown keys.
  return keys.flatMap((key) => {
    const value = key && unwrapped(key);
    if (value?.type === 'tuple') return [];
    const name = value && pythonStringLiteral(value);
    return name === '*' ? [] : [name ?? '*'];
  });
}

const dynamicGlobals = new WeakMap<SyntaxNode['tree'], Set<string>>();

function recordGlobalsWrite(
  node: SyntaxNode,
  shadow: SyntaxNode | undefined,
  dynamic: Set<string>,
  shadowed: Set<string>,
) {
  const keys = globalsWriteKeys(node);
  if (!keys.length) return;
  const moduleExpression =
    shadow &&
    node.closest([
      'expression_statement',
      'delete_statement',
      'lambda',
      'list_comprehension',
      'set_comprehension',
      'dictionary_comprehension',
      'generator_expression',
    ])?.parent?.type === 'module';
  // The definition supersedes earlier module writes to globals itself.
  // A nested function can still run later, regardless of source order.
  for (const key of keys) {
    if (moduleExpression && node.startIndex > shadow.endIndex) shadowed.add(key);
    else if (!moduleExpression || key !== 'globals') dynamic.add(key);
  }
}

function dynamicGlobalNames(root: SyntaxNode): ReadonlySet<string> {
  const cached = dynamicGlobals.get(root.tree);
  if (cached) return cached;
  const dynamic = new Set<string>();
  const [binding, other] = pythonValueBindingsInScope(root, 'globals');
  const definition = binding?.parent;
  const shadow =
    !other &&
    definition?.type === 'function_definition' &&
    definition.parent?.id === root.id &&
    returnedValue(onlyStatement(definition))?.type === 'dictionary'
      ? definition
      : undefined;

  // A plain globals() returning a fresh dict masks later module writes only
  // if no other write can replace globals itself. Collect both sets once.
  const shadowed = new Set<string>();
  const types = [
    'global_statement',
    'wildcard_import',
    'subscript',
    'dictionary',
    'keyword_argument',
  ];
  for (const node of root.descendantsOfType(types)) {
    if (node.type === 'wildcard_import') dynamic.add('*');
    else if (node.type === 'global_statement') {
      for (const id of partsOf(node)) dynamic.add(id.text.normalize('NFKC'));
    } else recordGlobalsWrite(node, shadow, dynamic, shadowed);
  }
  if (dynamic.has('globals')) {
    for (const key of shadowed) dynamic.add(key);
  }
  dynamicGlobals.set(root.tree, dynamic);
  return dynamic;
}

/** A cached deletion must hold for every invocation. Only a single plain
 * module function with inert arguments can be ignored without dispatch. */
function isInertCall(fn: SyntaxNode, call: SyntaxNode): boolean {
  const root = fn.parent;
  const callee = call.childForFieldName('function');
  const args = call.childForFieldName('arguments');
  if (
    root?.type !== 'module' ||
    call.parent?.type !== 'expression_statement' ||
    callee?.type !== 'identifier' ||
    args?.type !== 'argument_list'
  )
    return false;
  const name = callee.text.normalize('NFKC');
  if (pythonValueBindingsInScope(fn, name).length) return false;
  const [binding, other] = pythonValueBindingsInScope(root, name);
  const helper = binding?.parent;
  if (
    other ||
    helper?.type !== 'function_definition' ||
    helper.parent?.id !== root.id ||
    helper.startIndex >= fn.startIndex || // Earlier calls could still reach a builtin.
    helper.firstChild?.type === 'async' ||
    name === '__init__' ||
    helper.childForFieldName('body')?.namedChildCount !== 1
  )
    return false;

  // A global write in another frame or a star import can redirect the call.
  const dynamic = dynamicGlobalNames(root);
  if (dynamic.has(name) || dynamic.has('*')) return false;

  const params = partsOf(helper.childForFieldName('parameters'));
  const values = partsOf(args);
  return (
    params.length === values.length &&
    params.every(
      (part) =>
        part.type === 'identifier' ||
        (part.type === 'typed_parameter' &&
          parameterRole(part) === 'named' &&
          inertAnnotation(part.childForFieldName('type'))),
    ) &&
    values.every((value) => unwrapped(value).type === 'identifier' || isLiteralValue(value)) &&
    isInertMethod(helper)
  );
}

// One pattern can rebind an outer name and write a route attribute.
// Only the latter affects aliases that already captured the object.
function recordSetterWrites(
  fn: SyntaxNode,
  action: SyntaxNode,
  actions: SetterBody['actions'],
  deleted: SyntaxNode | undefined,
): boolean {
  const targets = deleted
    ? [deleted]
    : routeWriteTargets(action, (name) => {
        const scope = pythonWrittenScope(fn, name);
        if (scope?.id === fn.id) return;
        const lexical = scope?.childForFieldName('body') ?? fn.tree.rootNode;
        actions.push({ name, before: action, lexical, rebind: true });
      });
  for (const target of targets) {
    const value = unwrapped(target);
    if (value.type === 'identifier')
      actions.push({ name: value.text, before: action, deletion: !!deleted });
  }
  return targets.length > 0;
}

function deletedRouteReceiver(body: SyntaxNode, action: SyntaxNode) {
  if (action.type !== 'delete_statement' && action.type !== 'call') return;
  const change = directAttributeChange(body, action);
  if (change?.name === 'route' && change.deletion) return change.receiver;
}

function summarizeSetter(fn: SyntaxNode, body: SyntaxNode): SetterBody {
  const actions: SetterBody['actions'] = [];
  // An earlier conditional return can bypass even a top-level deletion.
  // Check once per body, including wrappers that only delegate the deletion.
  const statements = partsOf(body);
  const straightLine = statements.every((part, index) => {
    if (part.type !== 'return_statement')
      return part.type === 'expression_statement' || part.type === 'delete_statement';
    // A final bare return or return None cannot skip or undo a deletion.
    const value = returnedValue(part);
    return index === statements.length - 1 && (!value || value.type === 'none');
  });
  let lastCall = -1;
  let pendingDeletion = false;
  for (const action of inWriteOrder(setterActions(body, statements))) {
    const deleted = deletedRouteReceiver(body, action);
    if (deleted && !straightLine) continue;
    if (deleted) pendingDeletion = true;
    if (recordSetterWrites(fn, action, actions, deleted) || action.type !== 'call') continue;
    if (pendingDeletion && isInertCall(fn, action)) continue;
    pendingDeletion = false;
    lastCall = actions.length;
    actions.push(action);
  }
  // At the delegation limit an unexpanded call may restore an override.
  // Keep only deletions after the last such call in the direct summary.
  const direct = actions.filter(
    (action, index): action is SetterUse =>
      !('type' in action) && (!action.deletion || index > lastCall),
  );
  return {
    body,
    straightLine,
    direct: resolveSetterTargets(fn, direct),
    actions: lastCall < 0 ? [] : actions,
  };
}

/** Summarize each eager local body once. A helper may call a setter, but
 * delegated calls only read direct writes, so cycles cannot expand further. */
function setterTargets(
  fn: SyntaxNode,
  methods: MethodHistory,
  dispatch?: {
    block: SyntaxNode;
    call: SyntaxNode;
    receiver: (part: SetterParameter, name: string) => SyntaxNode | undefined;
  },
): readonly SetterTarget[] {
  let definitions = setterBodies.get(fn.tree);
  if (!definitions) {
    definitions = new Map();
    setterBodies.set(fn.tree, definitions);
  }
  let summary = definitions.get(fn.id);
  if (!summary) {
    const body = fn.childForFieldName('body');
    if (!body) return [];
    summary = summarizeSetter(fn, body);
    definitions.set(fn.id, summary);
  }
  if (!dispatch || !summary.actions.length) return summary.direct;
  // Resolve only concrete local arguments. Calls can share an expansion by
  // class until an attribute write makes the individual receiver significant.
  const { block, call } = dispatch;
  const receivers: SetterDispatch['receivers'] = new Map();
  let key = block.id + ':' + methods.latest?.id;
  summary.parameters ??= setterParameters(fn.childForFieldName('parameters'));
  for (const [position, parameter] of summary.parameters) {
    const { part } = parameter;
    const name = part.childForFieldName('name') ?? part.firstNamedChild ?? part;
    const binding = dispatch.receiver(parameter, name.text.normalize('NFKC'));
    if (binding?.type !== 'assignment' && binding?.type !== 'class_definition') continue;
    const classes = localClass(block, binding);
    receivers.set(position, { binding, classes });
    key += ':' + position + ':' + (methods.latest ? binding.id : classes?.[0].id) + binding.type;
  }
  if (summary.expanded?.key === key && call.startIndex < summary.expanded.until)
    return summary.expanded.targets;
  const { body, actions, straightLine } = summary;
  const lookup = { block, call, receivers, straightLine, until: Infinity };
  // Expand each call in place so a subsequent deletion can restore class lookup.
  const uses = (function* () {
    for (const action of actions) {
      if ('type' in action) yield* calledRouteSetter(body, action, methods, lookup);
      else yield action;
    }
  })();
  const targets = resolveSetterTargets(fn, uses);
  summary.expanded = { key, until: lookup.until, targets };
  return targets;
}

function setterAlias(binding: SyntaxNode, before: SyntaxNode) {
  const alias = binding.parent;
  if (alias?.type !== 'assignment') return;
  const { statement, source } = assignmentChain(alias);
  // An alias must be assigned in this suite or an enclosing one.
  const suite = statement.parent?.parent;
  if (suite?.type !== 'block' || suite.endIndex < before.endIndex) return;
  const value = unwrapped(source.childForFieldName('right'));
  if (value.type === 'identifier') return { name: value.text.normalize('NFKC'), before: statement };
}

/** Aliases capture the previous binding at the assignment. Only parameters
 * take their values from the caller. Preserve a callee's free names. */
function resolveSetterTargets(fn: SyntaxNode, uses: Iterable<SetterUse>): SetterTarget[] {
  const params = fn.childForFieldName('parameters');
  if (!params) return [];
  let positions: ReturnType<typeof setterParameters> | undefined;
  const targets = new Map<string, SetterTarget>();
  // Different names can denote one instance. Retain the order of their
  // last writes, even when a later write repeats an earlier name.
  const recordSetterTarget = (key: string, target: SetterTarget) => {
    targets.delete(key);
    targets.set(key, target);
  };
  const resolveLocal = (name: string, use: SetterUse): SetterTarget | undefined => {
    let before = use.before;
    for (let depth = 0; depth <= 8; depth++) {
      const bindings = pythonValueBindingsInScope(fn, name);
      if (!bindings.length) {
        // Free names belong to the setter's enclosing function or module,
        // even when the caller has a local variable with the same spelling.
        const owner = pythonWrittenScope(fn, name);
        const outer = owner?.id === fn.id ? fn.closest('function_definition') : owner;
        return {
          name,
          scope: outer?.childForFieldName('body') ?? fn.tree.rootNode,
          deletion: use.deletion,
        };
      }
      const binding = lastBefore(bindings, before);
      if (!binding) break;
      positions ??= setterParameters(params);
      const parameter = positions.get(binding.startIndex);
      if (parameter) return { name, ...parameter, deletion: use.deletion };
      const alias = setterAlias(binding, before);
      if (!alias) break;
      name = alias.name;
      before = alias.before;
    }
  };
  for (const use of uses) {
    const name = use.name.normalize('NFKC');
    if (use.lexical && (use.rebind || use.lexical.parent?.id !== fn.id)) {
      const key = (use.capture ?? use.lexical).id + ':' + name + ':' + use.rebind;
      recordSetterTarget(key, {
        name,
        scope: use.lexical,
        capture: use.capture,
        rebind: use.rebind,
        deletion: use.deletion,
      });
      continue;
    }
    const target = resolveLocal(name, use);
    if (target) recordSetterTarget(target.name, target);
  }
  return [...targets.values()];
}

/** A module-level wrapper reads free names when called. Its expansion
 * expires at the next binding of the helper or its receiver. */
function bindingAtCall(block: SyntaxNode, name: string, dispatch: SetterDispatch) {
  const wrapper = block.parent;
  if (
    dispatch.block.type !== 'module' ||
    wrapper?.type !== 'function_definition' ||
    wrapper.closest('function_definition') ||
    pythonValueBindingsInScope(wrapper, name).length
  )
    return;
  const globals = pythonValueBindingsInScope(dispatch.block, name);
  const next = globals[firstAtOrAfter(globals, dispatch.call)];
  if (next) dispatch.until = Math.min(dispatch.until, next.startIndex);
  return localBinding(dispatch.block, name, dispatch.call);
}

/** Forward a parameter (including self) only while its original binding
 * reaches this call. Reuse the same bounded alias walk as direct writes. */
function receiverClass(
  block: SyntaxNode,
  receiver: SyntaxNode,
  before: SyntaxNode,
  dispatch: SetterDispatch,
) {
  const fn = block.parent;
  if (fn?.type !== 'function_definition') return;
  const [target] = resolveSetterTargets(fn, [{ name: receiver.text, before }]);
  if (!target) return;
  if ('part' in target) return dispatch.receivers.get(target.part.startIndex);
  if (target.scope.id !== dispatch.block.id) return;
  const binding = bindingAtCall(block, target.name, dispatch);
  if (binding) return { binding, classes: localClass(dispatch.block, binding) };
}

type SetterLookup = {
  block: SyntaxNode;
  target: SyntaxNode;
  capture: SyntaxNode;
  dispatch?: SetterDispatch;
};

type ResolvedSetter = {
  fn: SyntaxNode;
  block: SyntaxNode;
  capture: SyntaxNode;
  implicitReceiver?: SyntaxNode;
};

type SetterResolution = ResolvedSetter | SetterLookup | undefined;

function namedSetter(lookup: SetterLookup): SetterResolution {
  const { block, target, capture, dispatch } = lookup;
  let binding = localBinding(block, target.text, capture);
  if (!binding && dispatch) {
    const fn = bindingAtCall(block, target.text, dispatch);
    if (fn?.type === 'function_definition' && fn.parent?.id === dispatch.block.id) binding = fn;
  }
  if (binding?.type === 'function_definition' && binding.parent?.type !== 'decorated_definition')
    return { fn: binding, capture, implicitReceiver: undefined, block };
  if (binding?.type !== 'assignment') return;
  // A method saved outside this wrapper already captured its receiver
  // and implementation. Resolve both in the module at the attribute read.
  const outside = binding.startIndex < block.startIndex;
  return {
    block: outside ? block.tree.rootNode : block,
    dispatch: outside ? undefined : dispatch,
    target: unwrapped(binding.childForFieldName('right')),
    capture: binding,
  };
}

type SetterMethod = {
  name: string;
  receiver: SyntaxNode;
  binding: SyntaxNode;
  owners: SyntaxNode[];
  forwarded: boolean;
};

function setterMethodReceiver(lookup: SetterLookup): SetterMethod | undefined {
  const { block, target, capture, dispatch } = lookup;
  const object = target.childForFieldName('object');
  const receiver = object && unwrapped(object);
  const name = target.childForFieldName('attribute')?.text.normalize('NFKC');
  if (!name || receiver?.type !== 'identifier') return;
  const assignment = localBinding(block, receiver.text, capture);
  const forwarded =
    !assignment && dispatch ? receiverClass(block, receiver, capture, dispatch) : undefined;
  const binding = forwarded?.binding ?? assignment;
  if (!binding) return;
  const classes = forwarded?.classes ?? localClass(block, binding) ?? [];
  const instance = binding.type === 'assignment';
  return {
    name,
    receiver,
    binding,
    owners: instance ? [binding, ...classes] : classes,
    forwarded: !!forwarded,
  };
}

function bindSetterMethod(
  fn: SyntaxNode,
  method: SetterMethod,
  lookup: SetterLookup,
): ResolvedSetter | undefined {
  if (fn.type !== 'function_definition') return;
  const { binding, receiver, forwarded } = method;
  const { block, capture, dispatch } = lookup;
  const instance = binding.type === 'assignment';
  if (fn.parent?.type !== 'decorated_definition')
    return { fn, block, capture, implicitReceiver: instance ? receiver : undefined };
  // Only builtin descriptors have a known argument offset.
  if (!hasPythonProvenCallShape(fn)) return;
  if (isPythonStaticLikeMethod(fn)) return { fn, block, capture };
  // The class was captured when the instance was created. Its constructor
  // alias can name a different class by invocation time.
  return {
    fn,
    block: instance && forwarded ? dispatch.block : block,
    capture: instance ? binding : capture,
    implicitReceiver: instanceFactory(binding) ?? receiver,
  };
}

function assignedSetter(
  owner: SyntaxNode,
  value: SyntaxNode,
  override: SyntaxNode,
  method: SetterMethod,
  lookup: SetterLookup,
): SetterResolution {
  const block = lookup.dispatch?.block ?? lookup.block;
  const target = unwrapped(value);
  // Only a plain function stored on a class binds a new receiver.
  // An already bound method keeps the receiver captured by its RHS.
  if (owner.type === 'class_definition' && target.type === 'identifier') {
    const fn = localBinding(block, target.text, override);
    if (fn?.type === 'function_definition') {
      if (fn.parent?.type === 'decorated_definition') return;
      return bindSetterMethod(fn, method, lookup);
    }
  }
  return { block, target, capture: override };
}

function methodOverrideValue(override: SyntaxNode) {
  const args = override.childForFieldName('arguments');
  return args ? partsOf(args)[2] : override.childForFieldName('right');
}

function methodSetter(lookup: SetterLookup, methods: MethodHistory): SetterResolution {
  const method = setterMethodReceiver(lookup);
  if (!method) return;
  // An instance attribute wins over the nearest class. Deletion resumes
  // lookup at the next owner. Saved methods keep the earlier lookup point.
  for (const owner of method.owners) {
    const history = methods.writes.get(owner.id + ':' + method.name);
    const override = history && lastBefore(history, lookup.dispatch?.call ?? lookup.capture);
    if (override) {
      const value = methodOverrideValue(override);
      if (!value) continue;
      return assignedSetter(owner, value, override, method, lookup);
    }
    if (owner.type !== 'class_definition') continue;
    const fn = method.forwarded
      ? pythonValueBindingsInScope(owner, method.name).at(-1)?.parent
      : bindingBefore(owner, method.name, lookup.capture);
    if (fn) return bindSetterMethod(fn, method, lookup);
  }
}

/** A stored method keeps the receiver from the attribute read. Resolve only
 * direct aliases, always moving back to the point of capture. */
function setterCallee(
  block: SyntaxNode,
  callee: SyntaxNode,
  call: SyntaxNode,
  methods: MethodHistory,
  dispatch?: SetterDispatch,
): ResolvedSetter | undefined {
  let lookup: SetterLookup = { block, target: unwrapped(callee), capture: call, dispatch };
  for (let depth = 0; depth < 8; depth++) {
    if (lookup.target.type === 'identifier') {
      const named = namedSetter(lookup);
      if (!named) return;
      if ('fn' in named) return named;
      lookup = named;
    }
    if (lookup.target.type === 'identifier') continue;
    const method = methodSetter(lookup, methods);
    if (!method) return;
    if ('fn' in method) return method;
    lookup = method;
  }
}

/** Only the first two operands of a chained comparison always run. */
function comparisonOperands(node: SyntaxNode) {
  const operands: SyntaxNode[] = [];
  for (let part = node.firstNamedChild; part && operands.length < 2; part = part.nextNamedSibling) {
    if (part.type !== 'comment' && part.type !== 'line_continuation') operands.push(part);
  }
  return operands;
}

// Every operand runs in calls and collection displays. Comprehensions and
// generator expressions have separate node kinds and can skip their bodies.
const eagerOperands = new Set([
  'call',
  'argument_list',
  'list',
  'tuple',
  'expression_list',
  'set',
  'dictionary',
  'pair',
  'list_splat',
  'dictionary_splat',
]);

function booleanOperands(node: SyntaxNode) {
  const left = node.childForFieldName('left');
  const literal = left && unwrapped(left).type;
  const isAnd = node.childForFieldName('operator')?.type === 'and';
  const falsy = literal === 'false' || literal === 'none';
  const eager = isAnd ? literal === 'true' : falsy;
  const skipped = isAnd ? falsy : literal === 'true';
  return { left, isAnd, eager, skipped };
}

/** Only descend through eager operands. Reading a method evaluates its
 * receiver, and calling it evaluates the callee and ordinary arguments. */
function setterExpressions(node: SyntaxNode): SyntaxNode[] {
  if (node.type === 'attribute') return [node.childForFieldName('object')];
  if (eagerOperands.has(node.type)) return partsOf(node);
  if (node.type === 'keyword_argument') return [node.childForFieldName('value')];
  if (node.type === 'comparison_operator') return comparisonOperands(node);
  // Follow the context expression before the "as" target.
  if (node.type === 'as_pattern') return [node.firstNamedChild];
  if (node.type === 'boolean_operator') {
    const { left, eager } = booleanOperands(node);
    if (!left) return [];
    return eager ? [left, node.childForFieldName('right')] : [left];
  }
  if (node.type === 'not_operator') return [node.childForFieldName('argument')];
  return [];
}

function branchForCondition(condition: SyntaxNode, truth: boolean) {
  const statement = condition.parent;
  if (statement?.type !== 'if_statement' && statement?.type !== 'elif_clause') return;
  if (statement.childForFieldName('condition')?.id !== condition.id) return;
  if (truth) return statement.childForFieldName('consequence');
  const alternative = statement.childForFieldName('alternative');
  if (alternative?.type === 'else_clause') return alternative.childForFieldName('body');
}

/** Reaching a true AND or a false OR requires evaluating its right operand.
 * Carry that fact through grouping, negation and compatible outer conditions. */
function shortCircuitBranch(operator: SyntaxNode) {
  const { isAnd, skipped } = booleanOperands(operator);
  if (skipped) return;
  let truth = isAnd;
  let condition = operator;
  for (let parent = condition.parent; parent; parent = condition.parent) {
    if (parent.type === 'not_operator') truth = !truth;
    else if (parent.type === 'boolean_operator') {
      const outer = booleanOperands(parent);
      const right = outer.left?.id !== condition.id;
      if (right && outer.skipped) return;
      if (outer.isAnd !== truth && !(right && outer.eager)) return;
    } else if (parent.type !== 'parenthesized_expression') break;
    condition = parent;
  }
  return branchForCondition(condition, truth);
}

/** Find the statement evaluating a call before considering any kind of setter. */
function callExpression(call: SyntaxNode, allowBranch = false) {
  let expression = call;
  let parent = call.parent;
  while (
    parent &&
    (parent.type === 'parenthesized_expression' ||
      parent.type === 'assignment' ||
      eagerOperands.has(parent.type) ||
      setterExpressions(parent).some((part) => part.id === expression.id))
  ) {
    expression = parent;
    parent = parent.parent;
  }
  if (allowBranch && parent?.type === 'boolean_operator') return shortCircuitBranch(parent);
  if (
    parent?.type === 'expression_statement' ||
    parent?.type === 'return_statement' ||
    parent?.type === 'with_item' ||
    parent?.childForFieldName('condition')?.id === expression.id
  )
    return parent;
}

// A deletion must execute at both the wrapper and the delegated call site.
function executesDirectly(block: SyntaxNode, call: SyntaxNode, dispatch?: SetterDispatch): boolean {
  if (dispatch && !dispatch.straightLine) return false;
  const parent = callExpression(call);
  return parent?.type === 'expression_statement' && parent.parent?.id === block.id;
}

/** Pair each receiver with the point its name was captured. */
function* calledRouteSetter(
  block: SyntaxNode,
  call: SyntaxNode,
  methods: MethodHistory,
  dispatch?: SetterDispatch,
): Iterable<SetterUse> {
  const callee = call.childForFieldName('function');
  if (!callee) return;
  const resolved = setterCallee(block, callee, call, methods, dispatch);
  if (!resolved || resolved.fn.children.some((part) => part.type === 'async')) return;
  const { fn, capture, implicitReceiver } = resolved;
  const args = call.childForFieldName('arguments');
  if (!args) return;
  const { values: positional, complete } = positionalArguments(args);
  if (implicitReceiver) positional.unshift(implicitReceiver);
  // Direct writes and forwarded method calls use the same argument slots.
  const setterArgument = (target: SetterParameter, name: string) => {
    const argument =
      (target.index === undefined ? undefined : positional[target.index]) ??
      (target.positionalOnly ? undefined : optionValue(args, name));
    // An unknown spread may fill a positional slot, but never a keyword-only one.
    if (argument === undefined && !complete && target.index !== undefined) return;
    const value = argument === undefined ? target.part.childForFieldName('value') : argument;
    if (!value || unwrapped(value).type !== 'identifier') return;
    if (!argument) return { argument, name: unwrapped(value).text, before: fn };
    const before = argument === implicitReceiver ? capture : call;
    return { argument, name: unwrapped(value).text, before };
  };
  const receiver = (part: SetterParameter, name: string) => {
    const use = setterArgument(part, name);
    return use && localBinding(block, use.name, use.before);
  };
  const capturedUse = (target: SetterTarget): SetterUse | undefined => {
    const { deletion } = target;
    if ('scope' in target) {
      return {
        name: target.name,
        before: target.capture ?? call,
        lexical: target.scope,
        rebind: target.rebind,
        deletion,
      };
    }
    const use = setterArgument(target, target.name);
    if (!use) return;
    const { argument, name, before } = use;
    if (!argument && dispatch) {
      // Evaluate defaults in the scope of the function definition.
      const lexical =
        fn.closest('function_definition')?.childForFieldName('body') ?? fn.tree.rootNode;
      return { name, before, lexical, capture: fn, deletion };
    }
    if (implicitReceiver && argument === implicitReceiver && resolved.block.id !== block.id)
      return { name, before, lexical: resolved.block, capture, deletion };
    return { name, before, deletion };
  };

  const targets = setterTargets(fn, methods, dispatch ? undefined : { block, call, receiver });
  for (const target of targets) {
    if (target.deletion && !executesDirectly(block, call, dispatch)) continue;
    const use = capturedUse(target);
    if (use) yield use;
  }
}

function builtinAttributeChange(node: SyntaxNode) {
  const args = node.childForFieldName('arguments');
  const callee = node.childForFieldName('function');
  if (!callee || !args || args.namedChildCount < 2) return;
  const [object, key, value, extra] = partsOf(args);
  if (!key || extra) return;
  const name = pythonStringLiteral(unwrapped(key));
  if (name && isRouteSetter(callee, value ? 'setattr' : 'delattr'))
    return { receiver: unwrapped(object), name, deletion: !value };
}

/** Only a direct statement in this block can definitely replace or remove
 * an attribute. A dynamic key is insufficient evidence for deletion. */
function directAttributeChange(
  block: SyntaxNode,
  node: SyntaxNode,
  statement = node.type === 'call' ? callExpression(node) : node.parent,
) {
  if (node.type === 'delete_statement') {
    if (statement?.id !== block.id) return;
  } else if (statement?.type !== 'expression_statement' || statement.parent?.id !== block.id)
    return;

  if (node.type === 'call') return builtinAttributeChange(node);
  if (
    node.type !== 'delete_statement' &&
    (node.type !== 'assignment' || !node.childForFieldName('right'))
  )
    return;
  const attribute =
    node.type === 'delete_statement' ? node.firstNamedChild : node.childForFieldName('left');
  if (node.type === 'delete_statement' && attribute?.type === 'subscript') {
    const owner = routeDictionaryOwner(attribute, true);
    if (owner) return { receiver: unwrapped(owner), name: 'route', deletion: true };
  }
  const object = attribute?.childForFieldName('object');
  const name = attribute?.childForFieldName('attribute')?.text.normalize('NFKC');
  if (object && name)
    return { receiver: unwrapped(object), name, deletion: node.type === 'delete_statement' };
}

// Cache the first write after each deletion per binding. A direct deletion
// restores class lookup, but a conditional deletion may never execute.
type RouteWrite = { startIndex: number; deletion: boolean; branch?: SyntaxNode };
type RouteWrites = ReadonlyMap<number, readonly RouteWrite[]>;
const routeWrites = new WeakMap<SyntaxNode['tree'], Map<number, RouteWrites>>();

function blockSetterUses(
  block: SyntaxNode,
  node: SyntaxNode,
  methods: MethodHistory,
  statement: SyntaxNode,
): Iterable<SetterUse> {
  const change = directAttributeChange(block, node, statement);
  if (change && change.name !== 'route' && change.receiver.type === 'identifier') {
    const binding = localBinding(block, change.receiver.text, node);
    if (binding?.type === 'assignment' || binding?.type === 'class_definition') {
      const key = binding.id + ':' + change.name;
      methods.latest = node;
      const history = methods.writes.get(key);
      if (history) history.push(node);
      else methods.writes.set(key, [node]);
    }
  }
  const deletion = change?.name === 'route' && change.deletion;
  const direct = deletion ? [change.receiver] : routeWriteTargets(node);
  if (!direct.length) return node.type === 'call' ? calledRouteSetter(block, node, methods) : [];
  return direct.map((target) => ({ name: unwrapped(target).text, before: node, deletion }));
}

function recordRouteWrite(
  writes: Map<number, RouteWrite[]>,
  block: SyntaxNode,
  node: SyntaxNode,
  { name, before, lexical, rebind, deletion = false }: SetterUse,
  branch?: SyntaxNode,
) {
  // Key name changes by the identifier, attribute changes by the object.
  const binding = rebind
    ? bindingBefore(lexical ?? block, name, before)?.childForFieldName('left')
    : localBinding(lexical ?? block, name, before);
  if (!binding || (!rebind && binding.type !== 'assignment' && binding.type !== 'class_definition'))
    return;
  const history = writes.get(binding.id);
  // Use the point the change takes effect to keep nested writes in lookup order.
  const write = { startIndex: node.endIndex, deletion, branch };
  if (!history) writes.set(binding.id, [write]);
  else if (branch || history.at(-1)?.branch || deletion !== history.at(-1)?.deletion)
    history.push(write);
}

function collectRouteWrites(
  writes: Map<number, RouteWrite[]>,
  block: SyntaxNode,
  node: SyntaxNode,
  methods: MethodHistory,
) {
  // Function bodies do not run at definition time.
  const scope = node.closest(['function_definition', 'lambda', 'class_definition']);
  const nested = scope && scope.startIndex >= block.startIndex;
  if (nested && scope.type !== 'class_definition') return;
  // Builtins and local helpers must pass the same evaluation check.
  const statement = node.type === 'call' ? callExpression(node, true) : node.parent;
  if (!statement) return;
  const branch = node.type === 'call' && statement.type === 'block' ? statement : undefined;
  for (const use of blockSetterUses(block, node, methods, statement)) {
    if (!use.lexical && nested && pythonValueBindingsInScope(scope, use.name).length) continue;
    recordRouteWrite(writes, block, node, use, branch);
  }
}

function firstRouteWrites(block: SyntaxNode): RouteWrites {
  let blocks = routeWrites.get(block.tree);
  if (!blocks) {
    blocks = new Map();
    routeWrites.set(block.tree, blocks);
  }
  const cached = blocks.get(block.id);
  if (cached) return cached;
  const writes = new Map<number, RouteWrite[]>();
  const methods: MethodHistory = { writes: new Map() };
  const kinds = ['assignment', 'augmented_assignment', 'call', 'delete_statement'];
  for (const node of inWriteOrder(block.descendantsOfType(kinds))) {
    collectRouteWrites(writes, block, node, methods);
  }
  blocks.set(block.id, writes);
  return writes;
}

/** A short-circuit write is only guaranteed inside its own branch. */
function applicableWrite(history: readonly RouteWrite[], before: SyntaxNode, includeLater = false) {
  const end = includeLater ? history.length : firstAtOrAfter(history, before);
  for (let i = end - 1; i >= 0; i--) {
    const { branch } = history[i];
    if (!branch || (branch.startIndex <= before.startIndex && before.endIndex <= branch.endIndex))
      return history[i];
  }
}

/** Undefined means untouched. A definite deletion (false) removes just this
 * binding's override, so lookup must continue at the next class. */
function replacesRoute(
  block: SyntaxNode,
  binding: SyntaxNode,
  before: SyntaxNode,
): boolean | undefined {
  const history = firstRouteWrites(block).get(binding.id);
  const local = history && applicableWrite(history, before);
  if (local) return !local.deletion;
  if (binding.startIndex >= block.startIndex) return;
  const historyOutside = firstRouteWrites(block.tree.rootNode).get(binding.id);
  if (!historyOutside) return;
  if (block.parent?.type === 'class_definition') {
    const prior = applicableWrite(historyOutside, before);
    return prior && !prior.deletion;
  }
  // A later module write could run before the factory is called. Only
  // rely on a deletion that already precedes the factory definition.
  const outer = applicableWrite(historyOutside, before, true);
  return outer && (!outer.deletion || outer.startIndex > before.startIndex);
}

/** Only suppress a proven no-op, never a method that could forward to Flask. */
function isLocalRouteDecorator(decorator: SyntaxNode, receiver: SyntaxNode | null): boolean {
  if (receiver?.type !== 'identifier') return false;
  const scope = decorator.closest(['function_definition', 'class_definition']);
  const block = scope?.childForFieldName('body') ?? decorator.tree.rootNode;
  const captures: { identifier: SyntaxNode; before: SyntaxNode }[] = [];
  const assignment = localBinding(block, receiver.text, decorator, captures);
  if (!assignment) return false;
  let identity = false;
  // Constructor aliases must still denote the same class at construction.
  for (const owner of localClass(block, assignment, captures) ?? []) {
    const replaced = replacesRoute(block, owner, decorator);
    if (!identity && replaced) return false;
    const statement = onlyStatement(owner);
    if (statement === null || statement?.type === 'pass_statement') continue;
    // Only a proven builtin descriptor preserves the wrapped function's body.
    const member = statement?.childForFieldName('definition') ?? statement;
    if (
      member?.type !== 'function_definition' ||
      member.childForFieldName('name')?.text.normalize('NFKC') !== 'route' ||
      !hasPythonProvenCallShape(member)
    )
      return false;
    // A nearer route shadows this method. Still check the base class above
    // for other behavior, such as an inherited constructor replacing route.
    if (identity || replaced === false) continue;
    if (!isIdentityRoute(member)) return false;
    identity = true;
  }
  // Class writes were checked above. An instance can also shadow its class.
  return (
    identity &&
    !captures.some(({ identifier, before }) => replacesRoute(block, identifier, before)) &&
    (assignment.type === 'class_definition' || !replacesRoute(block, assignment, decorator))
  );
}

function mappingOption(entry: SyntaxNode, key: string, union: boolean, depth: number) {
  if (entry.type === 'pair') {
    const field = entry.childForFieldName('key');
    const name = field && pythonStringLiteral(unwrapped(field));
    if (name == null) return null;
    return name === key ? entry.childForFieldName('value') : undefined;
  }
  if (!union && entry.type !== 'dictionary_splat') return;
  const operand = union ? entry : partsOf(entry)[0];
  return operand ? optionValue(unwrapped(operand), key, depth + 1) : null;
}

/** A missing key is undefined. A key or expansion that could override it is null.
 * Dictionaries (including unions and nested spreads) take the last value.
 * Calls reject duplicate keywords, so a known argument wins over unknown spreads. */
function optionValue(options: SyntaxNode, key: string, depth = 0): SyntaxNode | null | undefined {
  if (depth > 64) return null;
  const call = options.type === 'argument_list';
  const union =
    options.type === 'binary_operator' && options.childForFieldName('operator')?.text === '|';
  if (!call && !union && options.type !== 'dictionary') return null;
  let value: SyntaxNode | null | undefined;
  for (const entry of partsOf(options)) {
    if (
      entry.type === 'keyword_argument' &&
      entry.childForFieldName('name')?.text.normalize('NFKC') === key
    )
      return entry.childForFieldName('value');
    const nested = mappingOption(entry, key, union, depth);
    if (nested !== undefined) value = nested;
    if (call && value && entry.type === 'dictionary_splat') return value;
  }
  return value;
}

/** Comments and explicit line joins are not operands. */
function partsOf(node: SyntaxNode): SyntaxNode[] {
  return node.namedChildren.filter(
    (child) => child.type !== 'comment' && child.type !== 'line_continuation',
  );
}

function unwrapped(node: SyntaxNode): SyntaxNode {
  while (node.type === 'parenthesized_expression') {
    const [inner] = partsOf(node);
    if (!inner) break;
    node = inner;
  }
  return node;
}

function combinedMethods(value: SyntaxNode, depth: number, repeat?: number): string[] {
  const operator = value.childForFieldName('operator')?.text;
  if (operator === '+')
    return partsOf(value).flatMap((part) => declaredMethods(unwrapped(part), depth + 1, repeat));
  if (operator === '|' && repeat === undefined)
    return partsOf(value).flatMap((part) => declaredMethods(unwrapped(part), depth + 1));
  if (operator !== '*') return ['*'];

  const [left, right] = partsOf(value).map(unwrapped);
  const [count, items] = left?.type === 'integer' ? [left, right] : [right, left];
  if (count?.type !== 'integer' || !items) return ['*'];
  const repetitions = Number(count.text.replaceAll('_', ''));
  if (repetitions >= 0) return declaredMethods(items, depth + 1, repeat === 0 ? 0 : repetitions);
  return ['*'];
}

/** Only collection operations preserve the individual verbs of their operands. */
function declaredMethods(value: SyntaxNode, depth = 0, repeat?: number): string[] {
  // Bound recursive unpacking and operator chains in generated code.
  if (depth > 64) return ['*'];
  // Repetition distributes over concatenation. Only list and tuple leaves
  // prove a sequence, and a zero anywhere in the chain makes them empty.
  if (repeat !== undefined && value.type !== 'binary_operator') {
    if (value.type !== 'list' && value.type !== 'tuple') return ['*'];
    if (repeat === 0) return [];
  }
  const nested = (part: SyntaxNode) => declaredMethods(unwrapped(part), depth + 1);
  switch (value.type) {
    case 'list':
    case 'tuple':
    case 'set':
    case 'dictionary':
      return partsOf(value).flatMap((entry) => {
        if (entry.type === 'list_splat' || entry.type === 'dictionary_splat')
          return partsOf(entry).flatMap(nested);
        // Iterating a dictionary yields its keys, including under * unpacking.
        return [entryMethod(entry.childForFieldName('key') ?? entry)];
      });
    case 'binary_operator':
      return combinedMethods(value, depth, repeat);
    default:
      return ['*'];
  }
}

/** Flask uppercases each verb but does not strip whitespace from its name. */
function entryMethod(entry: SyntaxNode): string {
  const literal = pythonStringLiteral(unwrapped(entry));
  if (!literal?.length || literal.trim() !== literal) return '*';
  return normalizeRouteMethod(literal) ?? '*';
}
