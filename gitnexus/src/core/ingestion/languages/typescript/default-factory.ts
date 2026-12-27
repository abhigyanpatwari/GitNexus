import {
  FUNCTION_NODE_TYPES,
  sourceRangeKey,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { canonicalTypeScriptName, unwrapLiteral } from './identifiers.js';

const referenceWrappers = new Set([
  'parenthesized_expression',
  'as_expression',
  'satisfies_expression',
  'type_assertion',
  'non_null_expression',
  'instantiation_expression',
]);

export const callableKinds: ReadonlySet<string> = new Set([
  'arrow_function',
  'function_expression',
  'generator_function',
]);

const nonStringEvalArguments = new Set([
  'number',
  'true',
  'false',
  'null',
  'regex',
  'array',
  'object',
  ...callableKinds,
  'class',
  'new_expression',
]);

export function outerReference(node: SyntaxNode): SyntaxNode {
  while (node.parent && referenceWrappers.has(node.parent.type)) node = node.parent;
  return node;
}

/** The immutable result's declaration spelling or the invocation of the result itself. */
export function factoryResultUse(inner: SyntaxNode) {
  const result = outerReference(inner);
  const outer = result.parent;
  if (outer?.type === 'variable_declarator') {
    const local = outer.childForFieldName('name');
    if (
      local?.type === 'identifier' &&
      outer.childForFieldName('value')?.id === result.id &&
      outer.parent?.childForFieldName('kind')?.type === 'const'
    ) {
      return sourceRangeKey(syntheticCapture('@type-binding.name', local, '').range);
    }
    return;
  }
  if (
    outer?.type !== 'call_expression' ||
    outer.childForFieldName('function')?.id !== result.id ||
    outer.childForFieldName('arguments')?.type !== 'arguments'
  )
    return;
  return syntheticCapture('@reference.call.free', outer, '').range;
}

/** Calling a factory creates its closure. A discarded result cannot execute the writer. */
function returnedCallableUses(
  ref: SyntaxNode,
  references: ReadonlyMap<string, SyntaxNode[]>,
): readonly SyntaxNode[] {
  const callee = outerReference(ref);
  const call = callee.parent;
  if (call?.type !== 'call_expression' || call.childForFieldName('function')?.id !== callee.id)
    return [ref];
  const result = outerReference(call);
  const consumer = result.parent;
  if (
    consumer?.type === 'expression_statement' ||
    (consumer?.type === 'unary_expression' &&
      consumer.childForFieldName('operator')?.type === 'void')
  )
    return [];
  if (
    consumer?.type !== 'variable_declarator' ||
    consumer.childForFieldName('value')?.id !== result.id ||
    consumer.parent?.parent?.type === 'export_statement'
  )
    return [ref];
  const local = consumer.childForFieldName('name');
  if (local?.type !== 'identifier') return [ref];
  return (references.get(canonicalTypeScriptName(local.text)) ?? []).filter(
    (use) => use.id !== local.id,
  );
}

/** ECMA-262 13.3.6.1 requires an ordinary call to the identifier reference eval. */
export function mayCallDirectEval(ref: SyntaxNode): boolean {
  if (ref.type !== 'identifier') return false;
  const callee = outerReference(ref);
  const call = callee.parent;
  if (
    call?.type !== 'call_expression' ||
    call.childForFieldName('function')?.id !== callee.id ||
    call.children.some((child) => child.type === '?.' || child.type === 'optional_chain')
  )
    return false;
  const args = call.childForFieldName('arguments');
  if (args?.type !== 'arguments') return false;
  let source = args.namedChildren.find((child) => child.type !== 'comment');
  while (source && referenceWrappers.has(source.type)) {
    source = source.namedChildren.find(
      (child) => child.type !== 'comment' && child.type !== 'type_arguments',
    );
  }
  return source !== undefined && !nonStringEvalArguments.has(source.type);
}

function deferredOwner(parent: SyntaxNode, child: SyntaxNode, returned: SyntaxNode) {
  if (FUNCTION_NODE_TYPES.has(parent.type) || parent.type === 'generator_function') {
    if (parent.childForFieldName('body')?.id !== child.id && child.type !== 'formal_parameters')
      return;
    if (
      parent.id === returned.id ||
      parent.type === 'function_declaration' ||
      parent.type === 'generator_function_declaration'
    )
      return parent;
    if (
      parent.parent?.type === 'variable_declarator' &&
      parent.parent.childForFieldName('value')?.id === parent.id
    )
      return parent.parent;
  }
  const instanceField =
    parent.type === 'public_field_definition' &&
    parent.childForFieldName('value')?.id === child.id &&
    !parent.children.some((token) => token.type === 'static');
  if (parent.type === 'method_definition' || instanceField) {
    const owner = parent.parent?.parent;
    if (owner?.type === 'class_declaration' || owner?.type === 'abstract_class_declaration')
      return owner;
  }
}

/** A named function body or instance initializer can execute when its binding escapes. */
function deferredBinding(node: SyntaxNode, returned: SyntaxNode): SyntaxNode | undefined {
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    const owner = deferredOwner(parent, child, returned);
    if (owner) return owner;
  }
}

function factoryReferences(root: SyntaxNode): Map<string, SyntaxNode[]> {
  const references = new Map<string, SyntaxNode[]>();
  for (const ref of root.descendantsOfType([
    'identifier',
    'type_identifier',
    'shorthand_property_identifier',
  ])) {
    const key = canonicalTypeScriptName(ref.text);
    const uses = references.get(key);
    if (uses) uses.push(ref);
    else references.set(key, [ref]);
  }
  return references;
}

/** Only a single unconditional return can establish an expression's origin. */
export function singleReturnExpression(factory: SyntaxNode): SyntaxNode | undefined {
  const body = factory.childForFieldName('body');
  let statement: SyntaxNode | undefined;
  for (let node = body?.firstNamedChild; node; node = node.nextNamedSibling) {
    if (node.isExtra) continue;
    if (statement || node.type !== 'return_statement') return;
    statement = node;
  }
  return statement?.namedChildren.find((node) => !node.isExtra);
}

/** A single immutable alias can precede the return. Additional statements,
 * destructuring and annotated variables need separate binding evidence. */
export function returnAfterConst(body: SyntaxNode | null) {
  let first = body?.firstNamedChild;
  while (first?.isExtra) first = first.nextNamedSibling;
  if (first?.childForFieldName('kind')?.type !== 'const') return;
  let next = first.nextNamedSibling;
  while (next?.isExtra) next = next.nextNamedSibling;
  if (next?.type !== 'return_statement') return;
  let tail = next.nextNamedSibling;
  while (tail?.isExtra) tail = tail.nextNamedSibling;
  if (tail) return;
  const declarations = first.namedChildren.filter((node) => !node.isExtra);
  const alias = declarations[0];
  if (declarations.length !== 1 || alias.childForFieldName('type')) return;
  const name = alias.childForFieldName('name');
  const initializer = alias.childForFieldName('value');
  const returned = next.namedChildren.find((node) => !node.isExtra);
  if (name?.type === 'identifier' && initializer && returned)
    return { local: canonicalTypeScriptName(name.text), initializer, returned };
}

/** A single return or a concise arrow body, ignoring grouping parentheses. */
export function directReturnValue(fn: SyntaxNode) {
  const body = fn.childForFieldName('body');
  const returned =
    fn.type === 'arrow_function' && body?.type !== 'statement_block'
      ? body
      : singleReturnExpression(fn);
  return returned && unwrapLiteral(returned);
}

/** A synchronous factory whose only statement returns a literal function. */
export function directFactoryReturn(factory: SyntaxNode): SyntaxNode | undefined {
  if (factory.children.some((token) => token.type === 'async')) return;
  const value = directReturnValue(factory);
  if (value && callableKinds.has(value.type)) return value;
}

/** A direct return supplies the identity of the value exported by a local factory call. */
export function defaultFactoryResult(root: SyntaxNode) {
  const statements = root.namedChildren;
  const exportIndex = statements.findIndex(
    (node) =>
      node.type === 'export_statement' && node.children.some((token) => token.type === 'default'),
  );
  const expression = statements[exportIndex]?.childForFieldName('value');
  if (expression?.type !== 'call_expression') return undefined;
  const callee = expression.childForFieldName('function');
  if (callee?.type !== 'identifier') return undefined;
  const name = canonicalTypeScriptName(callee.text);
  const declarations = statements
    .map((node) =>
      node.type === 'export_statement' ? node.childForFieldName('declaration') : node,
    )
    .filter(
      (node) =>
        node?.type === 'function_declaration' &&
        canonicalTypeScriptName(node.childForFieldName('name')?.text ?? '') === name,
    );
  const factory = declarations[0];
  if (declarations.length !== 1 || !factory) return;
  const returned = directFactoryReturn(factory);
  if (!returned) return;
  const callOffset = expression.startIndex;
  const hasDependency = statements.some(
    (node) =>
      node.type === 'import_statement' ||
      (node.type === 'export_statement' && node.childForFieldName('source') !== null),
  );
  // Index names only if a write to this factory occurs inside a deferred body.
  let references: Map<string, SyntaxNode[]> | undefined;
  let directEvalRefs: SyntaxNode[] = [];
  const unreachable = new Set<number>();
  type WriteSearch = { pending: SyntaxNode[]; searchedEval: boolean };

  function getReferences() {
    if (!references) {
      references = factoryReferences(root);
      directEvalRefs = (references.get('eval') ?? []).filter(mayCallDirectEval);
    }
    return references;
  }

  function enqueueBindingUses(binding: SyntaxNode, isReturned: boolean, search: WriteSearch) {
    const usesByName = getReferences();
    // A reachable direct eval can invoke a writer by a name assembled at runtime.
    if (!search.searchedEval && directEvalRefs.length) {
      search.searchedEval = true;
      for (const ref of directEvalRefs) search.pending.push(ref);
    }
    for (const ref of usesByName.get(canonicalTypeScriptName(binding.text)) ?? []) {
      if (ref.id === binding.id) continue;
      const uses = isReturned ? returnedCallableUses(ref, usesByName) : [ref];
      for (const use of uses) {
        if (hasDependency && use.parent?.type === 'export_specifier') return true;
        search.pending.push(use);
      }
    }
    return false;
  }

  function enqueueOwnerUses(owner: SyntaxNode, search: WriteSearch): boolean {
    const isReturned = owner.id === returned.id;
    const source = isReturned ? factory : owner;
    const declaration = source.type === 'variable_declarator' ? source.parent : source;
    const exported =
      declaration?.parent?.type === 'export_statement' ? declaration.parent : undefined;
    if ((exported ?? declaration)?.parent?.id !== root.id) {
      // A namespace or object can expose its nested bindings under a property key.
      search.pending.push(owner);
      return false;
    }
    const binding = source.childForFieldName('name');
    if (!binding || (hasDependency && exported)) return true;
    if (enqueueBindingUses(binding, isReturned, search)) return true;
    if (owner.type === 'class_declaration' || owner.type === 'abstract_class_declaration') {
      // Static initializers can construct 'this'; decorators receive the class directly.
      for (const ref of owner.descendantsOfType(['this', 'decorator'])) search.pending.push(ref);
    }
    return false;
  }

  function isPriorWrite(write: SyntaxNode): boolean {
    const pending = [write];
    const seen = new Set<number>();
    const search = { pending, searchedEval: false };
    for (let node = pending.pop(); node; node = pending.pop()) {
      const owner = deferredBinding(node, returned);
      if (!owner) {
        if (node.startIndex < callOffset) return true;
        continue;
      }
      if (seen.has(owner.id) || unreachable.has(owner.id)) continue;
      seen.add(owner.id);
      if (enqueueOwnerUses(owner, search)) return true;
    }
    if (search.searchedEval) directEvalRefs = [];
    for (const owner of seen) unreachable.add(owner);
    return false;
  }
  return {
    name,
    value: returned,
    isPriorWrite,
  };
}
