import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { phpValueOf, type PhpValue, type PhpValueLookup } from './expression-flow.js';

type ScopeOf = (node: SyntaxNode) => SyntaxNode;
type Store = (name: string, value: PhpValue | undefined) => void;

interface Slot {
  value?: PhpValue;
  readonly references: Set<string>;
  removed?: boolean;
}

/** Integer keys are inserted in PHP iteration order. Unsetting a key preserves existing
 * references to that detached cell, even when an assignment later recreates the key. */
class ArraySlots {
  private readonly keys = new Map<bigint, Slot>();
  private readonly order: Slot[] = [];
  private next = 0n;

  set(key: bigint | undefined, value: PhpValue | undefined): Slot {
    const index = key ?? this.next;
    if (index >= this.next) this.next = index + 1n;
    let slot = this.keys.get(index);
    if (!slot) {
      slot = { references: new Set() };
      this.keys.set(index, slot);
      this.order.push(slot);
    }
    slot.value = value;
    return slot;
  }

  remove(index: bigint): void {
    const slot = this.keys.get(index);
    if (slot) slot.removed = true;
    this.keys.delete(index);
  }

  last(): Slot | undefined {
    while (this.order.at(-1)?.removed) this.order.pop();
    return this.order.at(-1);
  }
}

interface Loop {
  readonly array: string;
  readonly target: string;
}

interface Scope {
  readonly arrays: Map<string, ArraySlots | undefined>;
  readonly targets: Map<string, Slot | undefined>;
  readonly loops: Map<number, Loop>;
  readonly initialized: Set<string>;
}

function emptyReferenceLoop(node: SyntaxNode): Loop | undefined {
  const array = node.firstNamedChild;
  const entry = node.namedChild(1);
  const reference = entry?.type === 'pair' ? entry.lastNamedChild : entry;
  const target = reference?.firstNamedChild;
  if (
    array?.type !== 'variable_name' ||
    reference?.type !== 'by_ref' ||
    target?.type !== 'variable_name'
  )
    return undefined;
  const body = node.childForFieldName('body');
  if (
    body?.type !== 'compound_statement' ||
    body.namedChildren.some((part) => part.type !== 'comment')
  )
    return undefined;
  return { array: array.text, target: target.text };
}

function sequential(node: SyntaxNode | null): boolean {
  const statement = node?.parent?.type === 'expression_statement' ? node.parent : node;
  const compound = statement?.parent;
  if (compound?.type === 'program') return true;
  return (
    compound?.type === 'compound_statement' &&
    compound.parent?.childForFieldName('parameters') != null
  );
}

function indexOf(subscript: SyntaxNode): bigint | undefined {
  const index = subscript.namedChild(1);
  if (index?.type !== 'integer' || !/^(?:0|[1-9]\d{0,18})$/.test(index.text)) return undefined;
  const value = BigInt(index.text);
  return value <= 0x7fffffffffffffffn ? value : undefined;
}

function simpleList(node: SyntaxNode | null): boolean {
  return (
    node?.type === 'array_creation_expression' &&
    node.namedChildren.every(
      (entry) =>
        entry.type === 'comment' ||
        (entry.type === 'array_element_initializer' &&
          entry.namedChildCount === 1 &&
          entry.firstNamedChild?.type !== 'by_ref' &&
          entry.firstNamedChild?.type !== 'variadic_unpacking'),
    )
  );
}

function writableElement(base: SyntaxNode, variable: SyntaxNode): boolean {
  if (base.firstNamedChild?.id !== variable.id) return false;
  const op = base.parent;
  if (indexOf(base) === undefined && base.namedChildCount !== 1) return false;
  if (op?.type === 'unset_statement') return sequential(op);
  return (
    op?.type === 'assignment_expression' &&
    op.childForFieldName('left')?.id === base.id &&
    sequential(op)
  );
}

function supportedArrayUse(node: SyntaxNode, parent: SyntaxNode, scope: Scope): boolean {
  if (parent.type === 'simple_parameter') return !parent.childForFieldName('reference_modifier');
  if (parent.type === 'foreach_statement')
    return scope.initialized.has(node.text) && scope.loops.has(parent.id) && sequential(parent);
  if (parent.type === 'subscript_expression') return writableElement(parent, node);
  const assigned =
    parent.type === 'assignment_expression' &&
    parent.childForFieldName('left')?.id === node.id &&
    sequential(parent) &&
    simpleList(parent.childForFieldName('right'));
  if (assigned) scope.initialized.add(node.text);
  return assigned;
}

const MEMBER_READS = new Set([
  'member_call_expression',
  'nullsafe_member_call_expression',
  'member_access_expression',
  'nullsafe_member_access_expression',
]);

function supportedTargetUse(node: SyntaxNode, parent: SyntaxNode, scope: Scope): boolean {
  if (parent.type === 'simple_parameter') return !parent.childForFieldName('reference_modifier');
  if (parent.type === 'return_statement') return true;
  if (MEMBER_READS.has(parent.type)) return parent.childForFieldName('object')?.id === node.id;
  if (parent.type === 'unset_statement' || parent.type === 'assignment_expression')
    return sequential(parent);
  if (parent.type !== 'by_ref') return false;
  const loop = parent.parent?.type === 'pair' ? parent.parent.parent : parent.parent;
  return loop != null && scope.loops.has(loop.id);
}

/** A local proof applies to straight-line array and reference-variable writes. An escaped
 * cell, unknown index or conditional mutation leaves the ordinary foreach join in charge. */
function checkUse(scopes: Map<number, Scope>, node: SyntaxNode, scopeOf: ScopeOf): void {
  const parent = node.parent;
  if (!parent) return;
  const scopeNode = scopeOf(node);
  const use = parent.type === 'by_ref' ? parent.parent : parent;
  const enclosing = use?.type === 'anonymous_function_use_clause' ? scopeNode.parent : undefined;
  if (enclosing && parent.type === 'by_ref') {
    const inner = scopes.get(scopeNode.id);
    if (inner?.arrays.has(node.text) || inner?.targets.has(node.text)) scopes.delete(scopeNode.id);
  }
  const id = enclosing ? scopeOf(enclosing).id : scopeNode.id;
  const scope = scopes.get(id);
  if (!scope) return;
  if (node.type !== 'variable_name') {
    scopes.delete(id);
    return;
  }
  const name = node.text;
  if (scope.arrays.has(name) && !supportedArrayUse(node, parent, scope)) scopes.delete(id);
  if (scope.targets.has(name) && !supportedTargetUse(node, parent, scope)) scopes.delete(id);
}

function referenceScopes(
  nodes: readonly SyntaxNode[],
  scopeOf: ScopeOf,
  sharedNames: ReadonlySet<string>,
): Map<number, Scope> {
  const scopes = new Map<number, Scope>();
  for (const node of nodes) {
    if (node.type !== 'foreach_statement') continue;
    const loop = emptyReferenceLoop(node);
    if (!loop || sharedNames.has(loop.array) || sharedNames.has(loop.target)) continue;
    const owner = scopeOf(node);
    if (owner.type === 'program') continue;
    const id = owner.id;
    const scope = scopes.get(id) ?? {
      arrays: new Map(),
      targets: new Map(),
      loops: new Map(),
      initialized: new Set<string>(),
    };
    scope.arrays.set(loop.array, undefined);
    scope.targets.set(loop.target, undefined);
    scope.loops.set(node.id, loop);
    scopes.set(id, scope);
  }
  return scopes;
}

export class PhpForeachReferences {
  private constructor(private readonly scopes: Map<number, Scope>) {}

  static collect(
    root: SyntaxNode,
    nodes: readonly SyntaxNode[],
    scopeOf: ScopeOf,
    sharedNames: ReadonlySet<string>,
  ): PhpForeachReferences | undefined {
    const scopes = referenceScopes(nodes, scopeOf, sharedNames);
    if (!scopes.size) return undefined;
    const uses = root.descendantsOfType([
      'variable_name',
      'dynamic_variable_name',
      'function_call_expression',
      'goto_statement',
      'include_expression',
      'include_once_expression',
      'require_expression',
      'require_once_expression',
    ]);
    for (const use of uses) checkUse(scopes, use, scopeOf);
    return scopes.size ? new PhpForeachReferences(scopes) : undefined;
  }

  observe(id: number, node: SyntaxNode, lookup: PhpValueLookup, store: Store): void {
    const scope = this.scopes.get(id);
    if (!scope) return;
    const loop = scope.loops.get(node.id);
    if (loop) this.bind(scope, loop, node, lookup, store);
    if (node.type === 'assignment_expression') this.assign(scope, node, lookup, store);
    if (node.type === 'unset_statement') this.remove(scope, node);
  }

  private bind(
    scope: Scope,
    loop: Loop,
    node: SyntaxNode,
    lookup: PhpValueLookup,
    store: Store,
  ): void {
    const array = scope.arrays.get(loop.array);
    if (!array) return;
    const last = array.last();
    if (!last) {
      store(loop.target, lookup(loop.target, node));
      return;
    }
    scope.targets.get(loop.target)?.references.delete(loop.target);
    last.references.add(loop.target);
    scope.targets.set(loop.target, last);
    store(loop.target, last.value);
  }

  private assign(scope: Scope, node: SyntaxNode, lookup: PhpValueLookup, store: Store): void {
    const left = node.childForFieldName('left');
    const right = node.childForFieldName('right');
    if (!left) return;
    if (left.type === 'subscript_expression') {
      const base = left.firstNamedChild;
      const array = base && scope.arrays.get(base.text);
      if (!array) return;
      const slot = array.set(indexOf(left), phpValueOf(right, lookup));
      for (const name of slot.references) store(name, slot.value);
      return;
    }
    if (left.type !== 'variable_name') return;
    if (scope.arrays.has(left.text)) this.replace(scope, left.text, right, lookup);
    const slot = scope.targets.get(left.text);
    if (!slot) return;
    slot.value = phpValueOf(right, lookup);
    for (const name of slot.references) if (name !== left.text) store(name, slot.value);
  }

  private replace(
    scope: Scope,
    name: string,
    right: SyntaxNode | null,
    lookup: PhpValueLookup,
  ): void {
    const array = new ArraySlots();
    for (const entry of right?.namedChildren ?? []) {
      if (entry.type === 'array_element_initializer')
        array.set(undefined, phpValueOf(entry.firstNamedChild, lookup));
    }
    scope.arrays.set(name, array);
  }

  private remove(scope: Scope, node: SyntaxNode): void {
    for (const target of node.namedChildren) {
      if (target.type === 'variable_name' && scope.targets.has(target.text)) {
        scope.targets.get(target.text)?.references.delete(target.text);
        scope.targets.set(target.text, undefined);
      }
      if (target.type !== 'subscript_expression') continue;
      const base = target.firstNamedChild;
      const index = indexOf(target);
      if (base && index !== undefined) scope.arrays.get(base.text)?.remove(index);
    }
  }
}
