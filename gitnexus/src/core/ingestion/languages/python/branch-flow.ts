import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { pythonValueBindingsInScope } from './builtin-descriptors.js';

const SCOPES = new Set(['function_definition', 'lambda', 'class_definition', 'module']);
const SPLATS = new Set(['list_splat', 'dictionary_splat']);

function operands(node: SyntaxNode): SyntaxNode[] {
  return node.namedChildren.filter((child) => child.type !== 'comment');
}

function ungroup(node: SyntaxNode | null): SyntaxNode | null {
  while (node?.type === 'parenthesized_expression') node = node.firstNamedChild;
  return node;
}

function stringTruth(node: SyntaxNode): boolean | undefined {
  const parts = operands(node);
  const prefix = parts[0]?.text.toLowerCase() ?? '';
  if (prefix.includes('t')) return undefined;
  const raw = prefix.includes('r');
  const visible = parts.some(
    (part) =>
      part.type === 'string_content' && (raw || part.text.replaceAll(/\\\r?\n/g, '') !== ''),
  );
  if (visible) return true;
  return parts.some((part) => part.type === 'interpolation') ? undefined : false;
}

function stringsTruth(node: SyntaxNode): boolean | undefined {
  if (node.type === 'string') return stringTruth(node);
  const parts = operands(node).map(stringTruth);
  if (parts.includes(true)) return true;
  return parts.includes(undefined) ? undefined : false;
}

/** A truth value established without invoking a Python object's conversion hooks. */
export function literalTruth(expression: SyntaxNode | null): boolean | undefined {
  let node = ungroup(expression);
  let invert = false;
  while (node?.type === 'not_operator') {
    invert = !invert;
    node = ungroup(node.firstNamedChild);
  }
  switch (node?.type) {
    case 'true':
      return !invert;
    case 'false':
    case 'none':
      return invert;
    case 'integer':
    case 'float':
      return (Number(node.text.replaceAll('_', '').replaceAll(/[jJ]$/g, '')) !== 0) !== invert;
    case 'string':
    case 'concatenated_string': {
      const truth = stringsTruth(node);
      return truth === undefined ? undefined : truth !== invert;
    }
    case 'list':
    case 'tuple':
    case 'set':
    case 'dictionary': {
      const items = operands(node);
      if (items.some((item) => SPLATS.has(item.type))) return undefined;
      return items.length > 0 !== invert;
    }
    default:
      return undefined;
  }
}

/** An unambiguous module class, or the absence of a local override of a builtin. */
function moduleBindings(at: SyntaxNode, name: string): readonly SyntaxNode[] | undefined {
  if (externalWrites(at.tree.rootNode).globals.has(name)) return undefined;
  for (let scope = at.parent; scope !== null; scope = scope.parent) {
    if (!SCOPES.has(scope.type)) continue;
    const bindings = pythonValueBindingsInScope(scope, name);
    if (scope.type === 'module') return bindings;
    if (bindings.length > 0) return undefined;
  }
  return undefined;
}

function plainClass(call: SyntaxNode | null): SyntaxNode | undefined {
  if (call?.type !== 'call') return undefined;
  const callee = call.childForFieldName('function');
  if (callee?.type !== 'identifier') return undefined;
  const bindings = moduleBindings(call, callee.text);
  const definition = bindings?.length === 1 ? bindings[0]?.parent : null;
  if (definition?.type !== 'class_definition' || definition.parent?.type !== 'module')
    return undefined;
  if (definition.childForFieldName('superclasses') !== null) return undefined;
  if (
    externalWrites(call.tree.rootNode).wildcards.some(
      (star) => star.startIndex > definition.endIndex,
    )
  )
    return undefined;
  return definition.childForFieldName('body') ?? undefined;
}

function returnsFalse(method: SyntaxNode): boolean {
  const suite = method.childForFieldName('body');
  if (!suite) return false;
  const [statement, ...rest] = operands(suite);
  if (rest.length || !statement) return false;
  if (statement.type === 'pass_statement') return true;
  if (statement.type !== 'return_statement') return false;
  return statement.namedChildCount === 0 || literalTruth(statement.firstNamedChild) === false;
}

interface ClassEffects {
  readonly defaultInit: boolean;
  readonly propagating: ReadonlySet<string>;
}
const effectsByTree = new WeakMap<object, Map<number, ClassEffects>>();

function classEffects(call: SyntaxNode | null): ClassEffects | undefined {
  const body = plainClass(call);
  if (!body) return undefined;
  let classes = effectsByTree.get(body.tree);
  if (!classes) {
    classes = new Map();
    effectsByTree.set(body.tree, classes);
  }
  const memo = classes.get(body.id);
  if (memo) return memo;
  const methods = operands(body).filter((node) => node.type !== 'pass_statement');
  const plain = methods.every((node) => node.type === 'function_definition');
  const named = new Map(methods.map((node) => [node.childForFieldName('name')?.text, node]));
  const defaultInit = plain && !named.has('__new__') && !named.has('__init__');
  const propagating = new Set<string>();
  for (const name of ['__exit__', '__aexit__']) {
    const method = named.get(name);
    if (!defaultInit || !method) continue;
    const async = method.children.some((part) => part.type === 'async');
    if (async === (name === '__aexit__') && returnsFalse(method)) propagating.add(name);
  }
  const effects = { defaultInit, propagating };
  classes.set(body.id, effects);
  return effects;
}

function propagates(item: SyntaxNode, method: string): boolean {
  let value = item.childForFieldName('value');
  if (value?.type === 'as_pattern') value = value.firstNamedChild;
  return classEffects(value)?.propagating.has(method) === true;
}

function defaultConstruction(value: SyntaxNode | null): boolean {
  return (
    value?.childForFieldName('arguments')?.namedChildCount === 0 &&
    classEffects(value)?.defaultInit === true
  );
}

/** A manager can suppress an error in the suite, including in an assignment's
 * RHS. A first, non-throwing store has already happened on that exit. */
export function managerCompletion(
  node: SyntaxNode,
  body: SyntaxNode,
): { propagates: true } | { propagates: false; firstWrite?: SyntaxNode } {
  const clause = node.namedChildren.find((child) => child.type === 'with_clause');
  if (!clause) return { propagates: false };
  const items = operands(clause);
  const method = node.firstChild?.type === 'async' ? '__aexit__' : '__exit__';
  if (items.every((item) => propagates(item, method))) return { propagates: true };
  if (items.length !== 1) return { propagates: false };
  const alias = items[0]?.childForFieldName('value')?.childForFieldName('alias');
  if (alias && alias.firstNamedChild?.type !== 'identifier') return { propagates: false };
  const firstWrite = operands(body)[0]?.firstNamedChild;
  if (
    firstWrite?.type !== 'assignment' ||
    firstWrite.childForFieldName('left')?.type !== 'identifier'
  )
    return { propagates: false };
  if (!defaultConstruction(firstWrite.childForFieldName('right'))) return { propagates: false };
  return { propagates: false, firstWrite };
}

interface ExternalWrites {
  readonly globals: Set<string>;
  readonly wildcards: SyntaxNode[];
}
const writesByTree = new WeakMap<object, ExternalWrites>();
function externalWrites(root: SyntaxNode): ExternalWrites {
  const cached = writesByTree.get(root.tree);
  if (cached) return cached;
  const writes: ExternalWrites = { globals: new Set(), wildcards: [] };
  for (const statement of root.descendantsOfType(['wildcard_import', 'global_statement'])) {
    if (statement.type === 'wildcard_import') writes.wildcards.push(statement);
    else for (const name of statement.namedChildren) writes.globals.add(name.text);
  }
  writesByTree.set(root.tree, writes);
  return writes;
}
