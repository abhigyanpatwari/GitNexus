import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { phpGuardedLoopReads } from './loop-writes.js';
import { PhpGotoRanges } from './goto-ranges.js';
import { PhpForeachReferences } from './foreach-references.js';
import { PhpClosureWrites, phpClosureResult, type PhpClosureReference } from './closure-writes.js';
import {
  phpExpressionArms,
  phpHolds,
  phpIsNull,
  phpValueOf,
  type PhpValue,
} from './expression-flow.js';

const CALLABLES = new Set([
  'method_declaration',
  'function_definition',
  'anonymous_function',
  'arrow_function',
]);
const STORES = new Set([
  'assignment_expression',
  'augmented_assignment_expression',
  'reference_assignment_expression',
]);
const STATEMENT_ARMS = new Set([
  'if_statement',
  'else_if_clause',
  'else_clause',
  'while_statement',
  'do_statement',
  'for_statement',
  'foreach_statement',
  'try_statement',
  'catch_clause',
  'case_statement',
  'default_statement',
]);
const LIST_SEPARATORS = new Set([',', ']', ')']);
const EVENTS = [
  ...STORES,
  'unset_statement',
  'global_declaration',
  'catch_clause',
  'update_expression',
  'static_variable_declaration',
  'argument',
  'function_call_expression',
  'anonymous_function',
  'goto_statement',
  'named_label_statement',
  'for_statement',
  'foreach_statement',
];

export interface PhpWrite {
  readonly anchor: SyntaxNode;
  readonly name: string;
  readonly value?: PhpValue;
  readonly extent?: SyntaxNode;
}
interface HistoryEntry {
  readonly at: number;
  readonly value?: PhpValue;
  readonly arm?: SyntaxNode;
  readonly joined?: PhpValue;
}
interface AliasCell {
  readonly names: Set<string>;
  /** Names attached by a definite reference assignment after this cell's latest conditional merge. */
  readonly definite: Set<string>;
  conditional: boolean;
}
interface LocalFacts {
  readonly scope: SyntaxNode;
  readonly params: Map<string, PhpValue | undefined>;
  readonly captured: Map<string, PhpValue | undefined>;
  readonly writes: Map<string, HistoryEntry[]>;
  readonly aliases: Map<string, AliasCell>;
  readonly possibleAliases: Set<string>;
  readonly detached: Map<string, HistoryEntry[]>;
  readonly escapes: Map<string, HistoryEntry[]>;
}
function parameters(scope: SyntaxNode): Map<string, PhpValue | undefined> {
  const names = new Map<string, PhpValue | undefined>();
  for (const param of scope.childForFieldName('parameters')?.namedChildren ?? []) {
    const name = param.childForFieldName('name');
    const type = param.childForFieldName('type');
    let value: PhpValue | undefined;
    if (type?.type === 'named_type') value = { kind: 'object', type: type.text };
    if (type?.type === 'primitive_type' && type.text !== 'mixed' && type.text !== 'null')
      value = { kind: 'non-null' };
    if (name?.type === 'variable_name') names.set(name.text, value);
  }
  return names;
}

function joinedValue(
  left: PhpValue | undefined,
  right: PhpValue | undefined,
): PhpValue | undefined {
  if (!left || !right) return undefined;
  if (left.kind === 'object' && right.kind === 'object' && left.type === right.type) return left;
  if (left.kind === 'literal' && right.kind === 'literal' && left.value === right.value)
    return left;
  if (left.kind === 'closure' && right.kind === 'closure' && left.node.id === right.node.id)
    return left;
  return phpIsNull(left) || phpIsNull(right) ? undefined : { kind: 'non-null' };
}

function preceding(entries: readonly HistoryEntry[], at: number): HistoryEntry | undefined {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (entries[middle].at <= at) low = middle + 1;
    else high = middle;
  }
  return low ? entries[low - 1] : undefined;
}

function literalValues(array: SyntaxNode | null): readonly SyntaxNode[] {
  if (array?.type !== 'array_creation_expression') return [];
  const values: SyntaxNode[] = [];
  for (const element of array.namedChildren) {
    if (element.type === 'comment') continue;
    const value = element.firstNamedChild;
    if (element.type !== 'array_element_initializer' || element.namedChildCount !== 1 || !value)
      return [];
    values.push(value);
  }
  return values;
}

function bindList(
  list: SyntaxNode,
  rhs: SyntaxNode | null,
  store: (name: string, value: SyntaxNode | null) => void,
): void {
  const elements = literalValues(rhs);
  let index = 0;
  let keyed = false;
  let target: SyntaxNode | null = null;
  for (const child of list.children) {
    if (child.type === '=>') keyed = true;
    if (child.isNamed && child.type !== 'comment') target = child;
    if (!LIST_SEPARATORS.has(child.type)) continue;
    const value = keyed ? null : (elements[index] ?? null);
    if (target?.type === 'variable_name') store(target.text, value);
    if (target?.type === 'list_literal') bindList(target, value, store);
    index++;
    target = null;
    keyed = false;
  }
}

/** Writes needed in addition to the grammar's direct constructor and call bindings. */
export class PhpVariableWrites {
  readonly extra: PhpWrite[] = [];
  readonly loopReads: PhpWrite[] = [];
  readonly completedForeach = new Set<number>();
  private readonly owners = new Map<number, SyntaxNode>();
  private readonly scopes = new Map<number, LocalFacts>();
  private readonly jumps?: PhpGotoRanges;
  private readonly elements?: PhpForeachReferences;
  private readonly globalTypes = new Map<string, string | undefined>();
  private readonly closureTypes = new Map<number, string | undefined>();
  private readonly closures: PhpClosureWrites;
  private readonly root: SyntaxNode;
  private readonly captured: ReadonlySet<number>;
  readonly expressionArm: ReturnType<typeof phpExpressionArms>;

  constructor(root: SyntaxNode, captured: ReadonlySet<number>, sharedNames: ReadonlySet<string>) {
    this.root = root;
    this.captured = captured;
    this.expressionArm = phpExpressionArms(this.valueAt);
    let nodes = root.descendantsOfType(EVENTS);
    this.closures = new PhpClosureWrites(root, nodes, this.scopeOf);
    if (this.closures.escapes.size) nodes = root.descendantsOfType([...EVENTS, 'variable_name']);
    if (nodes.some((node) => node.type === 'goto_statement'))
      this.jumps = new PhpGotoRanges(nodes, this.scopeOf);
    this.elements = PhpForeachReferences.collect(root, nodes, this.scopeOf, sharedNames);
    this.collectGlobalTypes(nodes);
    // An inner assignment finishes before the store of its result to an outer variable.
    const pending: SyntaxNode[] = [];
    for (const node of nodes) {
      let previous = pending.at(-1);
      while (previous && previous.endIndex <= node.startIndex) {
        pending.pop();
        this.observe(previous);
        previous = pending.at(-1);
      }
      pending.push(node);
    }
    for (const node of pending.reverse()) this.observe(node);
    this.bindCapturedReferences();
    for (const node of nodes) {
      if (node.type !== 'for_statement') continue;
      const { params } = this.local(this.scopeOf(node));
      const reads = phpGuardedLoopReads(node, params, this.valueAt, (name, before, after) =>
        this.wroteBetween(name, before, after),
      );
      for (const read of reads) this.loopReads.push(read);
    }
  }

  private readonly scopeOf = (node: SyntaxNode): SyntaxNode => {
    let current = node;
    const path: number[] = [];
    while (current.parent && !CALLABLES.has(current.type) && !this.owners.has(current.id)) {
      path.push(current.id);
      current = current.parent;
    }
    const owner = this.owners.get(current.id) ?? current;
    for (const id of path) this.owners.set(id, owner);
    return owner;
  };

  private local(scope: SyntaxNode): LocalFacts {
    const existing = this.scopes.get(scope.id);
    if (existing) return existing;
    const facts = {
      scope,
      params: parameters(scope),
      captured: new Map(),
      writes: new Map(),
      aliases: new Map(),
      possibleAliases: new Set<string>(),
      detached: new Map(),
      escapes: new Map(),
    };
    this.scopes.set(scope.id, facts);
    return facts;
  }

  readonly valueAt = (name: string, node: SyntaxNode): PhpValue | undefined =>
    this.inScope(this.local(this.scopeOf(node)), name, node);

  private inScope(local: LocalFacts, name: string, site: SyntaxNode): PhpValue | undefined {
    const entries = local.writes.get(name);
    const entry = entries && preceding(entries, site.startIndex);
    if (!entry) return local.params.get(name) ?? local.captured.get(name);
    return !entry.arm || phpHolds(entry.arm, site) ? entry.value : entry.joined;
  }

  /** A direct store can also carry a return annotation resolved later by the scope extractor. */
  hasReceiverAssignment(
    name: string,
    site: SyntaxNode,
    untypedCalls: ReadonlySet<number>,
  ): boolean {
    const entries = this.local(this.scopeOf(site)).writes.get(name);
    const entry = entries && preceding(entries, site.startIndex);
    if (!entry || untypedCalls.has(entry.at)) return false;
    if (entry.arm && !phpHolds(entry.arm, site)) return entry.joined?.kind === 'object';
    return entry.value === undefined || entry.value.kind === 'object';
  }

  wroteBetween(name: string, before: SyntaxNode, after: SyntaxNode): boolean {
    const local = this.local(this.scopeOf(after));
    const changed = (entries: readonly HistoryEntry[] = []) =>
      (preceding(entries, after.startIndex)?.at ?? -1) >= before.endIndex;
    return changed(local.writes.get(name)) || changed(local.escapes.get(name));
  }

  private globalImports(nodes: readonly SyntaxNode[]): {
    imports: Map<string, number>;
    names: Set<string>;
  } {
    const imports = new Map<string, number>();
    const names = new Set<string>();
    for (const node of nodes) {
      if (node.type !== 'global_declaration') continue;
      for (const name of node.namedChildren) {
        if (name.type !== 'variable_name') continue;
        names.add(name.text);
        imports.set(`${this.scopeOf(node).id}:${name.text}`, node.endIndex);
      }
    }
    return { imports, names };
  }

  private collectGlobalTypes(nodes: readonly SyntaxNode[]): void {
    const { imports, names } = this.globalImports(nodes);
    if (!names.size) return;
    for (const node of nodes) {
      const target = node.childForFieldName('left');
      if (target?.type !== 'variable_name' || !names.has(target.text)) continue;
      const scope = this.scopeOf(node);
      if (scope.id === this.root.id) this.noteGlobalType(node, target.text);
      else if ((imports.get(`${scope.id}:${target.text}`) ?? Infinity) < node.startIndex)
        this.globalTypes.set(target.text, undefined);
    }
  }

  private noteGlobalType(node: SyntaxNode, name: string): void {
    const right = node.childForFieldName('right');
    const value = phpValueOf(right, () => undefined);
    const type =
      value?.kind === 'object' && node.type === 'assignment_expression' ? value.type : undefined;
    if (!this.globalTypes.has(name)) this.globalTypes.set(name, type);
    else if (this.globalTypes.get(name) !== type) this.globalTypes.set(name, undefined);
  }

  jumpPast(node: SyntaxNode) {
    return this.jumps?.enclosing(this.scopeOf(node).id, node);
  }

  private enclosingArm(node: SyntaxNode): SyntaxNode | false | undefined {
    let arm: SyntaxNode | undefined;
    for (let child = node; child.parent; child = child.parent) {
      const parent = child.parent;
      if (CALLABLES.has(parent.type)) break;
      if (STATEMENT_ARMS.has(parent.type)) arm ??= child;
      const expression = this.expressionArm(parent, node);
      if (expression?.execution === 'skipped') return false;
      arm ??= expression?.arm;
    }
    return arm;
  }

  private store(local: LocalFacts, write: PhpWrite, synthesize: boolean): void {
    const arm = this.enclosingArm(write.anchor);
    if (arm === false) return;
    if (this.jumps && local.params.has(write.name)) {
      for (const back of this.jumps.firstBackwardWrites(local.scope.id, write.name, write.anchor))
        this.extra.push({ anchor: back.label, name: write.name });
    }
    const cell = local.aliases.get(write.name);
    for (const name of cell?.names ?? [write.name]) {
      const entries = local.writes.get(name) ?? [];
      const value =
        name !== write.name && this.uncertainAlias(local, name, cell) ? undefined : write.value;
      const joined = arm ? joinedValue(this.inScope(local, name, write.anchor), value) : undefined;
      entries.push({ at: write.anchor.endIndex, value, arm, joined });
      local.writes.set(name, entries);
      if (local.params.has(name) && (synthesize || name !== write.name))
        this.extra.push({ ...write, name, value });
    }
  }

  private detach(local: LocalFacts, name: string, at: SyntaxNode): void {
    const changes = local.detached.get(name) ?? [];
    changes.push({ at: at.endIndex });
    local.detached.set(name, changes);
    const aliases = local.aliases.get(name);
    if (!aliases) return;
    if (this.uncertainAlias(local, name, aliases)) local.possibleAliases.add(name);
    aliases.names.delete(name);
    aliases.definite.delete(name);
    local.aliases.delete(name);
  }

  private reference(local: LocalFacts, node: SyntaxNode): void {
    const left = node.childForFieldName('left');
    const right = node.childForFieldName('right');
    if (left?.type !== 'variable_name') return;
    const arm = this.enclosingArm(node);
    if (arm === false) return;
    const prior = arm ? local.aliases.get(left.text) : undefined;
    this.detach(local, left.text, node);
    this.store(
      local,
      { anchor: node, name: left.text, value: phpValueOf(right, this.valueAt) },
      true,
    );
    if (right?.type !== 'variable_name') return;
    const cell = local.aliases.get(right.text) ?? {
      names: new Set([right.text]),
      definite: new Set<string>(),
      conditional: false,
    };
    const group = this.mergeCells(local, cell, prior);
    group.names.add(left.text);
    local.aliases.set(left.text, group);
    local.aliases.set(right.text, group);
    if (arm) {
      group.conditional = true;
      group.definite.clear();
    } else if (group.conditional) group.definite.add(left.text);
  }

  private uncertainAlias(local: LocalFacts, name: string, cell: AliasCell | undefined): boolean {
    return (
      local.possibleAliases.has(name) || Boolean(cell?.conditional && !cell.definite.has(name))
    );
  }

  /** A conditional reference can join two preexisting groups. Remap only the smaller group. */
  private mergeCells(local: LocalFacts, right: AliasCell, prior: AliasCell | undefined): AliasCell {
    if (!prior || prior === right) return right;
    const [existing, moved] =
      right.names.size >= prior.names.size ? [right, prior] : [prior, right];
    for (const name of moved.names) {
      existing.names.add(name);
      local.aliases.set(name, existing);
    }
    return existing;
  }

  private assignedValue(node: SyntaxNode | null, local: LocalFacts): PhpValue | undefined {
    if (node?.type !== 'function_call_expression') return phpValueOf(node, this.valueAt);
    const callee = node.childForFieldName('function');
    const value =
      callee?.type === 'variable_name' ? this.inScope(local, callee.text, callee) : undefined;
    if (value?.kind !== 'closure') return undefined;
    if (!this.closureTypes.has(value.node.id))
      this.closureTypes.set(value.node.id, phpClosureResult(value.node));
    const type = this.closureTypes.get(value.node.id);
    return type ? { kind: 'object', type } : undefined;
  }

  private dynamicStore(
    local: LocalFacts,
    node: SyntaxNode,
    target: SyntaxNode,
    value: PhpValue | undefined,
  ): void {
    const key = phpValueOf(target.firstNamedChild, this.valueAt);
    if (key?.kind === 'literal' && typeof key.value === 'string') {
      this.store(local, { anchor: node, name: `$${key.value}`, value }, true);
      return;
    }
    for (const name of local.params.keys()) this.store(local, { anchor: node, name }, true);
  }

  private assignment(local: LocalFacts, node: SyntaxNode): void {
    const target = node.childForFieldName('left');
    const right = node.childForFieldName('right');
    if (target?.type === 'list_literal') {
      bindList(target, right, (name, value) =>
        this.store(local, { anchor: node, name, value: this.assignedValue(value, local) }, true),
      );
      return;
    }
    let value = this.assignedValue(right, local);
    if (target?.type === 'dynamic_variable_name') {
      this.dynamicStore(local, node, target, value);
      return;
    }
    if (target?.type !== 'variable_name') return;
    if (node.type === 'augmented_assignment_expression') {
      const coalesce = node.childForFieldName('operator')?.text === '??=';
      const isNull = phpIsNull(this.valueAt(target.text, target));
      if (coalesce && isNull === false) return;
      if (!coalesce || isNull === undefined) value = undefined;
    }
    this.store(local, { anchor: node, name: target.text, value }, !this.captured.has(node.id));
  }

  private declarations(local: LocalFacts, node: SyntaxNode): void {
    for (const target of node.namedChildren) {
      if (target.type !== 'variable_name') continue;
      this.detach(local, target.text, node);
      const source =
        node.type === 'global_declaration'
          ? this.inScope(this.local(this.root), target.text, node)
          : undefined;
      const value =
        source?.kind === 'object' && this.globalTypes.get(target.text) === source.type
          ? source
          : undefined;
      this.store(local, { anchor: node, name: target.text, value }, true);
      if (value && !local.params.has(target.text))
        this.extra.push({ anchor: node, name: target.text, value });
    }
  }

  private caught(node: SyntaxNode): void {
    const body = node.parent?.childForFieldName('body');
    if (!body?.namedChildren.some((statement) => statement.type !== 'comment')) return;
    const name = node.childForFieldName('name');
    if (!name) return;
    const types = node.childForFieldName('type')?.namedChildren;
    const type = types?.length === 1 ? types[0].text : undefined;
    this.extra.push({
      anchor: name,
      name: name.text,
      value: type ? { kind: 'object', type } : undefined,
      extent: node,
    });
  }

  private observe(node: SyntaxNode): void {
    if (this.jumpPast(node)?.definite) return;
    if (this.elements) {
      const scope = this.scopeOf(node);
      this.elements.observe(scope.id, node, this.valueAt, (name, value) => {
        const local = this.local(scope);
        if (node.type === 'foreach_statement' && local.params.has(name))
          this.completedForeach.add(node.id);
        this.store(local, { anchor: node, name, value }, true);
      });
    }
    switch (node.type) {
      case 'catch_clause':
        this.caught(node);
        break;
      case 'assignment_expression':
      case 'augmented_assignment_expression':
      case 'reference_assignment_expression':
        this.observeAssignment(node);
        break;
      case 'unset_statement':
      case 'global_declaration':
        this.declarations(this.local(this.scopeOf(node)), node);
        break;
      case 'static_variable_declaration':
      case 'update_expression':
        this.invalidate(node);
        break;
      case 'function_call_expression':
        this.observeCall(node);
        break;
      case 'argument':
        this.observeArgument(node);
        break;
      case 'variable_name': {
        const escaped = this.closures.escapes.get(node.id);
        if (escaped) this.applyClosureEffects(node, escaped, false);
        break;
      }
    }
  }

  private observeAssignment(node: SyntaxNode): void {
    const local = this.local(this.scopeOf(node));
    if (node.type === 'reference_assignment_expression') this.reference(local, node);
    else this.assignment(local, node);
  }

  private invalidate(node: SyntaxNode): void {
    const variable = node.childForFieldName('name') ?? node.firstNamedChild;
    if (variable?.type === 'variable_name')
      this.store(this.local(this.scopeOf(node)), { anchor: node, name: variable.text }, true);
  }

  private observeArgument(node: SyntaxNode): void {
    const arg = node.lastNamedChild;
    if (arg?.type !== 'variable_name') return;
    const local = this.local(this.scopeOf(node));
    if (this.inScope(local, arg.text, arg)) {
      // An unknown callee can accept a variable by reference. Invalidate value evidence
      // used for literal tests and closure returns, including writes through a known alias.
      const explicitReference = node.firstNamedChild?.type === 'reference_modifier';
      this.store(local, { anchor: node, name: arg.text }, explicitReference);
    }
    if (!local.params.has(arg.text)) return;
    // A callee can accept this local by reference; its old Boolean is no longer evidence for a repeated guard.
    const uses = local.escapes.get(arg.text) ?? [];
    uses.push({ at: node.endIndex });
    local.escapes.set(arg.text, uses);
  }

  private observeCall(node: SyntaxNode): void {
    const target = node.childForFieldName('function');
    if (target?.type !== 'variable_name') return;
    const scope = this.scopeOf(node);
    const value = this.valueAt(target.text, target);
    this.applyClosureEffects(
      node,
      this.closures.invoked(node, scope, value),
      value?.kind === 'closure',
    );
  }

  private applyClosureEffects(
    node: SyntaxNode,
    closures: readonly PhpClosureReference[],
    direct: boolean,
  ): void {
    const local = this.local(this.scopeOf(node));
    for (const closure of closures) {
      for (const [name, value] of closure.writes) {
        const write = { anchor: node, name, value: direct ? value : undefined };
        this.store(local, write, true);
        this.forwardCapturedWrite(local, write);
      }
    }
  }

  /** A call through an inner closure can write an explicitly captured outer cell. Only a
   * guaranteed tail call forwards a definite value into the caller of the outer closure. */
  private forwardCapturedWrite(local: LocalFacts, write: PhpWrite): void {
    const scope = this.closures.scopes.get(local.scope.id);
    if (!scope?.names.has(write.name)) return;
    const tail = scope.tailCall;
    if (tail?.id === write.anchor.id && !tail.reachable) return;
    const arm = this.enclosingArm(write.anchor);
    if (arm === false) return;
    this.extra.push(arm ? { ...write, value: undefined } : write);
    if (!scope.shared.has(write.name)) return;
    const reference = this.closures.byClosure.get(local.scope.id);
    if (!reference) return;
    const definite = tail?.id === write.anchor.id && !local.detached.has(write.name);
    reference.writes.set(write.name, definite ? write.value : undefined);
  }

  private capturedValue(
    closure: PhpClosureReference,
    capture: SyntaxNode,
    call: SyntaxNode,
  ): PhpValue | undefined {
    const local = this.local(this.scopeOf(call));
    const changes = local.detached.get(capture.text);
    const last = changes && preceding(changes, call.startIndex);
    if (last && last.at >= closure.binding.endIndex) return undefined;
    return this.inScope(local, capture.text, call);
  }

  private capturedOwner(closure: PhpClosureReference, capture: SyntaxNode): PhpValue | undefined {
    const first = closure.calls[0];
    const last = closure.calls.at(-1);
    if (closure.escapes) return undefined;
    if (!first || !last) return this.stableUnusedCapture(closure, capture);
    const initial = this.capturedValue(closure, capture, first);
    if (initial?.kind !== 'object' || first.id === last.id) return initial;
    const agrees = (call: SyntaxNode) => {
      const value = this.capturedValue(closure, capture, call);
      return value?.kind === 'object' && value.type === initial.type;
    };
    if (!agrees(last)) return undefined;
    // All invocations read the same cell unless there is an intervening write.
    if (!this.wroteBetween(capture.text, first, last)) return initial;
    return closure.calls.every(agrees) ? initial : undefined;
  }

  /** A closed, uninvoked literal can only see a single type if the cell stays unchanged
   * throughout the remainder of its enclosing scope. */
  private stableUnusedCapture(
    closure: PhpClosureReference,
    capture: SyntaxNode,
  ): PhpValue | undefined {
    const enclosing = closure.binding.parent;
    if (!enclosing) return undefined;
    const local = this.local(this.scopeOf(enclosing));
    const changed = [local.writes, local.detached, local.escapes].some(
      (history) => (history.get(capture.text)?.at(-1)?.at ?? -1) > closure.binding.endIndex,
    );
    return changed ? undefined : this.inScope(local, capture.text, closure.binding);
  }

  /** Source order visits an enclosing closure before its nested closures. A value capture
   * is read at creation, whereas a reference is read at every possible invocation. */
  private bindCapturedReferences(): void {
    for (const scope of this.closures.scopes.values()) {
      const enclosing = scope.binding.parent;
      if (!enclosing) continue;
      const parent = this.local(this.scopeOf(enclosing));
      const local = this.local(scope.binding);
      for (const copy of scope.copies)
        local.captured.set(copy.text, this.inScope(parent, copy.text, scope.binding));
      const reference = this.closures.byClosure.get(scope.binding.id);
      if (!reference) continue;
      for (const capture of reference.captures) {
        const value = this.capturedOwner(reference, capture);
        local.captured.set(capture.text, value);
        this.extra.push({ anchor: capture, name: capture.text, value, extent: reference.binding });
      }
    }
  }
}
