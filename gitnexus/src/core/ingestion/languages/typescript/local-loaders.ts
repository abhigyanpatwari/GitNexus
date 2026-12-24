/** Lexical names and statically named loaders shared by TS, JS, and Vue scripts. */
import {
  makeScopeId,
  type Capture,
  type CaptureMatch,
  type NameClaim,
  type Range,
  type ScopeKind,
} from 'gitnexus-shared';
import {
  nodeToCapture,
  sourceRangeKey as rangeKey,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { indexNamedTree, type NamedTree } from '../../utils/named-tree.js';
import { canonicalTypeScriptName } from './identifiers.js';
import { typedParameterElements } from './param-destructuring.js';
import {
  clearRegistrationHandles,
  nodeTimerFunctions,
  omitRegistrationFunctions,
  registrationGlobal,
} from '../../ts-js-hoc-utils.js';
import { isDefinitePropertyBody, propertyValueNode } from './property-assignment-loop.js';

const FUNCTION_TYPES = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_signature',
  'function_expression',
  'generator_function',
  'arrow_function',
  'method_definition',
  'method_signature',
  'abstract_method_signature',
  'class_static_block',
]);
const SCOPE_TAGS: Readonly<Record<string, ScopeKind>> = {
  '@scope.module': 'Module',
  '@scope.namespace': 'Namespace',
  '@scope.class': 'Class',
  '@scope.function': 'Function',
  '@scope.block': 'Block',
  '@scope.object': 'Object',
};
interface LexicalScope {
  readonly anchor: Capture;
  readonly kind: ScopeKind;
  readonly matchIndex: number;
  node?: SyntaxNode;
  parent?: LexicalScope;
  readonly claims: NameClaim[];
  readonly names: Set<string>;
  variableAnnotations?: Map<string, SyntaxNode>;
}
interface LocatedNode {
  readonly node: SyntaxNode;
  readonly scope: LexicalScope;
}
type InstanceofChain = Map<string, Map<string, InstanceofGuard>>;
interface InstanceofGuard {
  readonly alternative?: boolean;
  chain?: InstanceofChain;
  readonly name: string;
  readonly type: SyntaxNode;
  readonly consequence: SyntaxNode;
  readonly scope: LexicalScope;
  readonly uses: Array<LocatedNode & { readonly receiver: SyntaxNode }>;
}
type BindingWrite = LocatedNode & {
  readonly name: string;
  readonly executionScope: LexicalScope;
};
type WriteSite = LocatedNode & { readonly names: readonly SyntaxNode[] };
type ParameterRegion = Pick<InstanceofGuard, 'scope' | 'uses' | 'name' | 'consequence'> & {
  readonly annotation: SyntaxNode;
};

const scopeKey = (range: Range, kind: ScopeKind) => `${kind}:${rangeKey(range)}`;
const rangeOf = (node: SyntaxNode): Range => {
  const start = node.startPosition;
  const end = node.endPosition;
  return {
    startLine: start.row + 1,
    startCol: start.column,
    endLine: end.row + 1,
    endCol: end.column,
  };
};
const atEnd = (node: SyntaxNode) => ({
  startLine: node.endPosition.row + 1,
  startCol: node.endPosition.column,
});

function addImportClaim(scope: LexicalScope, claim: NameClaim): void {
  scope.claims.push(claim);
  if (claim.purpose === 'type') scope.claims.push({ ...claim, kind: 'blocked', purpose: 'value' });
}

/** Binding patterns, not arbitrary descendants: object keys and default RHSs do not bind. */
export function boundNames(node: SyntaxNode | null): SyntaxNode[] {
  if (node === null) return [];
  switch (node.type) {
    case 'identifier':
    case 'undefined': // Both grammars use this node for a parameter named undefined.
    case 'type_identifier':
    case 'shorthand_property_identifier_pattern':
      return [node];
    case 'required_parameter':
    case 'optional_parameter':
      return boundNames(node.childForFieldName('pattern'));
    case 'pair_pattern':
      return boundNames(node.childForFieldName('value'));
    case 'assignment_pattern':
    case 'object_assignment_pattern':
      return boundNames(node.childForFieldName('left'));
    case 'rest_pattern':
      return boundNames(node.firstNamedChild);
    case 'object_pattern':
    case 'array_pattern':
    case 'formal_parameters':
      return node.namedChildren.flatMap(boundNames);
    default:
      return [];
  }
}

function functionOwner(scope: LexicalScope): LexicalScope {
  let current = scope;
  while (
    current.parent &&
    current.kind !== 'Function' &&
    current.kind !== 'Module' &&
    current.kind !== 'Namespace' &&
    current.node?.type !== 'class_static_block'
  )
    current = current.parent;
  return current;
}
function bindingOwner(
  scope: LexicalScope,
  name: string,
  escapedNames?: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
): LexicalScope | undefined {
  for (let current: LexicalScope | undefined = scope; current; current = current.parent) {
    if (current.names.has(name) || escapedNames?.get(current)?.has(name)) return current;
  }
  return undefined;
}
function extraBlock(node: SyntaxNode): boolean {
  return (
    node.type === 'class_static_block' ||
    node.type === 'catch_clause' ||
    node.type === 'switch_body' ||
    (node.type === 'for_in_statement' &&
      ['let', 'const'].includes(node.childForFieldName('kind')?.text ?? '')) ||
    (node.type === 'for_statement' &&
      node.childForFieldName('initializer')?.type === 'lexical_declaration')
  );
}
function nodeScopeKind(node: SyntaxNode): ScopeKind | undefined {
  if (FUNCTION_TYPES.has(node.type)) return 'Function';
  switch (node.type) {
    case 'program':
      return 'Module';
    case 'internal_module':
      return 'Namespace';
    case 'class':
    case 'class_declaration':
    case 'abstract_class_declaration':
    case 'interface_declaration':
    case 'enum_declaration':
    case 'type_alias_declaration':
      return 'Class';
    case 'object':
      return 'Object';
    case 'statement_block':
      return 'Block';
    default:
      return extraBlock(node) ? 'Block' : undefined;
  }
}
/** A hoisted var initialized conditionally cannot prove a namespace value. */
function conditionalVar(node: SyntaxNode, owner: LexicalScope): boolean {
  if (node.parent?.type !== 'variable_declaration') return false;
  for (
    let current = node.parent.parent;
    current && current.id !== owner.node?.id;
    current = current.parent
  ) {
    if (
      [
        'if_statement',
        'switch_case',
        'switch_default',
        'for_statement',
        'for_in_statement',
        'while_statement',
        'do_statement',
        'catch_clause',
        'try_statement',
      ].includes(current.type)
    )
      return true;
  }
  return false;
}

function readInstanceofGuard(node: SyntaxNode, scope: LexicalScope): InstanceofGuard | undefined {
  let condition = node.childForFieldName('condition');
  while (condition?.type === 'parenthesized_expression') {
    condition = condition.namedChildren.find((child) => child.type !== 'comment') ?? null;
  }
  if (
    condition?.type !== 'binary_expression' ||
    condition.childForFieldName('operator')?.type !== 'instanceof'
  )
    return undefined;
  const value = condition.childForFieldName('left');
  const type = condition.childForFieldName('right');
  const consequence = node.childForFieldName('consequence');
  if (value?.type !== 'identifier' || type?.type !== 'identifier' || !consequence) return undefined;
  return { name: canonicalTypeScriptName(value.text), type, consequence, scope, uses: [] };
}

function unwrapWriteTarget(target: SyntaxNode | null, allowAssertions = true): SyntaxNode | null {
  while (
    target?.type === 'parenthesized_expression' ||
    (allowAssertions &&
      (target?.type === 'non_null_expression' ||
        target?.type === 'as_expression' ||
        target?.type === 'satisfies_expression' ||
        target?.type === 'type_assertion'))
  ) {
    target =
      target.namedChildren.find(
        (child) => child.type !== 'comment' && child.type !== 'type_arguments',
      ) ?? null;
  }
  return target;
}

function readWriteSite(
  node: SyntaxNode,
  scope: LexicalScope,
  target: SyntaxNode | null,
): WriteSite | undefined {
  const names = boundNames(unwrapWriteTarget(target));
  return names.length > 0 ? { node, scope, names } : undefined;
}

/** A top-level comma sequence evaluates its operands in order. */
function sequenceWriteStart(statement: SyntaxNode, write: SyntaxNode): number | undefined {
  let expression =
    statement.type === 'expression_statement'
      ? (statement.namedChildren.find((child) => child.type !== 'comment') ?? null)
      : statement;
  while (expression?.type === 'parenthesized_expression') {
    expression = expression.namedChildren.find((child) => child.type !== 'comment') ?? null;
  }
  if (expression?.type !== 'sequence_expression') return undefined;
  for (let operand = write; operand.parent; operand = operand.parent) {
    if (operand.parent.id === expression.id) return operand.startIndex;
    if (operand.id === expression.id) break;
  }
  return undefined;
}

/** First possible write, with statement-level cutoffs for control-flow backedges. */
function narrowingCutoff(guard: InstanceofGuard, writes: readonly SyntaxNode[]): number {
  const { consequence } = guard;
  let low = 0;
  let high = writes.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (writes[mid].startIndex < consequence.startIndex) low = mid + 1;
    else high = mid;
  }
  const write = writes[low];
  if (!write || write.startIndex >= consequence.endIndex) return consequence.endIndex;
  if (consequence.type !== 'statement_block' && consequence.type !== 'expression_statement') {
    return consequence.startIndex;
  }
  let statement = write;
  if (statement.id === consequence.id) return consequence.startIndex;
  for (
    let parent = statement.parent;
    parent && parent.id !== consequence.id;
    parent = parent.parent
  )
    statement = parent;
  if (consequence.type === 'statement_block' || consequence.type === 'expression_statement') {
    // With a block consequence, only the direct expression statement is
    // ordered here. A write inside a loop can affect earlier sites on another iteration.
    if (statement.type === 'expression_statement' || consequence.type === 'expression_statement') {
      return sequenceWriteStart(statement, write) ?? statement.startIndex;
    }
  }
  return statement.startIndex;
}

function indexBindingWrites(writes: readonly BindingWrite[]) {
  const writesByOwner = new Map<LexicalScope, Map<string, Map<LexicalScope, SyntaxNode[]>>>();
  for (const { scope, name, node, executionScope } of writes) {
    let byName = writesByOwner.get(scope);
    if (!byName) {
      byName = new Map();
      writesByOwner.set(scope, byName);
    }
    let byExecution = byName.get(name);
    if (!byExecution) {
      byExecution = new Map();
      byName.set(name, byExecution);
    }
    const nodes = byExecution.get(executionScope);
    if (nodes) nodes.push(node);
    else byExecution.set(executionScope, [node]);
  }
  return writesByOwner;
}

function containsNode(outer: SyntaxNode, inner: SyntaxNode): boolean {
  return outer.startIndex <= inner.startIndex && inner.endIndex <= outer.endIndex;
}

function bindingAnnotation(owner: LexicalScope, name: string): SyntaxNode | undefined {
  const variable = owner.variableAnnotations?.get(name);
  if (variable) return variable;
  for (const parameter of owner.node?.childForFieldName('parameters')?.namedChildren ?? []) {
    const pattern = parameter.childForFieldName('pattern');
    if (pattern?.type === 'identifier' && canonicalTypeScriptName(pattern.text) === name)
      return parameter.childForFieldName('type')?.lastNamedChild ?? undefined;
  }
}

function namedUnion(annotation: SyntaxNode | undefined): string[] | undefined {
  if (annotation?.type !== 'union_type') return undefined;
  const names: string[] = [];
  for (const arm of annotation.namedChildren) {
    if (arm.type === 'comment') continue;
    if (arm.type === 'type_identifier') names.push(canonicalTypeScriptName(arm.text));
    else {
      const nested = namedUnion(arm);
      if (!nested) return undefined;
      names.push(...nested);
    }
  }
  return names;
}

/** The RHS has executed on every path to the use inside this statement list. */
function reachesUse(write: SyntaxNode, use: SyntaxNode): boolean {
  if (write.endIndex > use.startIndex) return false;
  for (let parent = write.parent; parent; parent = parent.parent) {
    switch (parent.type) {
      case 'sequence_expression':
      case 'statement_block':
        if (containsNode(parent, use)) return true;
        break;
      case 'expression_statement':
      case 'parenthesized_expression':
        break;
      default:
        return false;
    }
  }
  return false;
}

function receiverAssignmentKind(
  use: SyntaxNode,
  write: SyntaxNode,
  writes: readonly SyntaxNode[],
  guard: Pick<InstanceofGuard, 'consequence'>,
): 'iteration' | 'assignment' | undefined {
  for (
    let ancestor = use.parent;
    ancestor && ancestor.id !== guard.consequence.id;
    ancestor = ancestor.parent
  ) {
    if (
      ['for_statement', 'for_in_statement', 'while_statement', 'do_statement'].includes(
        ancestor.type,
      ) &&
      !containsNode(ancestor, write) &&
      writes.some((later) => containsNode(ancestor, later))
    )
      return;
  }
  const iteration =
    write.type === 'for_in_statement' &&
    write.childForFieldName('operator')?.type === 'of' &&
    write.childForFieldName('body');
  if (
    iteration
      ? !containsNode(iteration, use)
      : write.type !== 'assignment_expression' || !reachesUse(write, use)
  )
    return;
  if (unwrapWriteTarget(write.childForFieldName('left'), false)?.type !== 'identifier') return;
  return iteration ? 'iteration' : 'assignment';
}

/** The traversal appends writes in source order. Looking back from each
 * use must not rescan later assignments to the same parameter. */
function latestWrite(writes: readonly SyntaxNode[], use: SyntaxNode) {
  let lo = 0;
  let hi = writes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (writes[mid].startIndex < use.startIndex) lo = mid + 1;
    else hi = mid;
  }
  return writes[lo - 1];
}

function assignedReceiverType(
  use: SyntaxNode,
  atUse: LexicalScope,
  writes: readonly SyntaxNode[],
  writesByOwner: ReturnType<typeof indexBindingWrites>,
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
  guard: InstanceofGuard | ParameterRegion,
  declaredIn: LexicalScope,
): { type: SyntaxNode; scope: LexicalScope; constructor: boolean } | undefined {
  const write = latestWrite(writes, use);
  if (!write || !containsNode(guard.consequence, write)) return undefined;
  const arms = namedUnion(
    'annotation' in guard ? guard.annotation : bindingAnnotation(declaredIn, guard.name),
  );
  if (!arms) return undefined;
  const kind = receiverAssignmentKind(use, write, writes, guard);
  if (!kind) return undefined;
  let lookup = atUse;
  while (lookup.parent && lookup.node && !containsNode(lookup.node, write)) lookup = lookup.parent;
  const rhs = write.childForFieldName('right');
  const isDeclaredArm = (type: SyntaxNode, at: LexicalScope) => {
    const name = canonicalTypeScriptName(type.text);
    return (
      arms.includes(name) &&
      bindingOwner(at, name, escapedNames) === bindingOwner(declaredIn, name, escapedNames)
    );
  };
  if (rhs?.type === 'new_expression' && kind === 'assignment') {
    const type = rhs.childForFieldName('constructor');
    if (type?.type === 'identifier' && isDeclaredArm(type, lookup))
      return { type, scope: lookup, constructor: true };
  }
  if (rhs?.type !== 'identifier') return undefined;
  return assignedIdentifierType(rhs, lookup, kind, writesByOwner, escapedNames, isDeclaredArm);
}

function assignedIdentifierType(
  rhs: SyntaxNode,
  lookup: LexicalScope,
  kind: 'iteration' | 'assignment',
  writesByOwner: ReturnType<typeof indexBindingWrites>,
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
  isDeclaredArm: (type: SyntaxNode, at: LexicalScope) => boolean,
) {
  const name = canonicalTypeScriptName(rhs.text);
  const owner = bindingOwner(lookup, name, escapedNames);
  if (!owner || writesByOwner.get(owner)?.has(name)) return undefined;
  let type = bindingAnnotation(owner, name);
  if (kind === 'iteration') {
    if (type?.type !== 'array_type') return undefined;
    type = type.firstNamedChild ?? undefined;
  }
  if (type?.type === 'type_identifier' && isDeclaredArm(type, owner))
    return { type, scope: owner, constructor: false };
  return undefined;
}

function remainingGuardTypes(
  guard: InstanceofGuard,
  owner: LexicalScope,
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
): string | undefined {
  const { name, type, scope } = guard;
  const arms = namedUnion(bindingAnnotation(owner, name));
  const excluded = canonicalTypeScriptName(type.text);
  if (
    !arms?.includes(excluded) ||
    bindingOwner(scope, excluded, escapedNames) !== bindingOwner(owner, excluded, escapedNames)
  )
    return;
  const firstTests = guard.chain?.get(name);
  return arms
    .filter((arm) => {
      if (arm === excluded) return false;
      const first = firstTests?.get(arm);
      return (
        !first ||
        first.type.startIndex >= type.startIndex ||
        bindingOwner(first.scope, arm, escapedNames) !== bindingOwner(owner, arm, escapedNames)
      );
    })
    .join(' | ');
}

function emitNarrowedUse(
  filePath: string,
  out: CaptureMatch[],
  { node, receiver }: InstanceofGuard['uses'][number],
  fact: NonNullable<ReturnType<typeof assignedReceiverType>>,
  remaining?: string,
) {
  const lookupScope = makeScopeId({
    filePath,
    range: fact.scope.anchor.range,
    kind: fact.scope.kind,
  });
  // Anchor only the member expression, so the fact cannot leak to other
  // statements or become a new home for a lexical declaration. The
  // receiver range is strictly inside this scope and will not auto-hoist.
  out.push(
    { '@scope.block': syntheticCapture('@scope.block', node, '') },
    {
      '@type-binding.name': nodeToCapture('@type-binding.name', receiver),
      '@type-binding.type': remaining
        ? syntheticCapture('@type-binding.type', fact.type, remaining)
        : nodeToCapture('@type-binding.type', fact.type),
      '@type-binding.instanceof-narrow': syntheticCapture(
        '@type-binding.instanceof-narrow',
        receiver,
        '1',
      ),
      ...(fact.constructor && {
        '@type-binding.constructor': syntheticCapture('@type-binding.constructor', receiver, ''),
      }),
      '@type.lookup-scope': syntheticCapture('@type.lookup-scope', receiver, lookupScope),
    },
  );
}

function emitInstanceofGuard(
  guard: InstanceofGuard,
  writesByOwner: ReturnType<typeof indexBindingWrites>,
  filePath: string,
  out: CaptureMatch[],
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
) {
  if (!guard.uses.length) return;
  const { name, type, scope } = guard;
  const owner = bindingOwner(scope, name, escapedNames);
  if (!owner) return;
  const remaining = guard.alternative ? remainingGuardTypes(guard, owner, escapedNames) : undefined;
  if (guard.alternative && !remaining) return;
  const functionScope = functionOwner(scope);
  const bindingWrites = writesByOwner.get(owner)?.get(name);
  const directWrites = bindingWrites?.get(functionScope) ?? [];
  const cutoff = narrowingCutoff(guard, directWrites);
  const guarded = {
    type,
    scope: guard.alternative ? owner : scope,
    constructor: !guard.alternative,
  };
  for (const use of guard.uses) {
    if (
      bindingOwner(use.scope, name, escapedNames) !== owner ||
      (bindingWrites && functionOwner(use.scope) !== functionScope)
    )
      continue;
    // The checker preserves a guard across ordinary calls. A write in a
    // different function is not an assignment in this control-flow graph.
    if (use.node.startIndex < cutoff) {
      emitNarrowedUse(filePath, out, use, guarded, remaining);
      continue;
    }
    const fact = assignedReceiverType(
      use.node,
      use.scope,
      directWrites,
      writesByOwner,
      escapedNames,
      guard,
      owner,
    );
    if (fact) emitNarrowedUse(filePath, out, use, fact);
  }
}

function emitBranchWrite(
  region: ParameterRegion,
  owner: LexicalScope,
  writesByOwner: ReturnType<typeof indexBindingWrites>,
  filePath: string,
  out: CaptureMatch[],
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
): void {
  const direct = writesByOwner.get(owner)?.get(region.name)?.get(owner);
  if (!direct) return;
  for (const use of region.uses) {
    if (bindingOwner(use.scope, region.name, escapedNames) !== owner) continue;
    const fact = assignedReceiverType(
      use.node,
      use.scope,
      direct,
      writesByOwner,
      escapedNames,
      region,
      owner,
    );
    if (fact) emitNarrowedUse(filePath, out, use, fact);
  }
}

function emitInstanceofNarrowings(
  guards: readonly InstanceofGuard[],
  parameters: ReadonlyMap<LexicalScope, ReadonlyMap<string, ParameterRegion>>,
  writes: readonly BindingWrite[],
  filePath: string,
  out: CaptureMatch[],
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
): void {
  const writesByOwner = indexBindingWrites(writes);
  for (const guard of guards)
    emitInstanceofGuard(guard, writesByOwner, filePath, out, escapedNames);
  for (const [owner, regions] of parameters) {
    for (const region of regions.values()) {
      emitBranchWrite(region, owner, writesByOwner, filePath, out, escapedNames);
    }
  }
}

function indexEscapedNames(scopes: Iterable<LexicalScope>) {
  const escapedNames = new Map<LexicalScope, Set<string>>();
  for (const scope of scopes) {
    for (const name of scope.names) {
      if (!name.includes('\\')) continue;
      let names = escapedNames.get(scope);
      if (!names) {
        names = new Set();
        escapedNames.set(scope, names);
      }
      names.add(canonicalTypeScriptName(name));
    }
  }
  return escapedNames;
}

function recordFirstTest(guard: InstanceofGuard, chain: InstanceofChain): void {
  guard.chain = chain;
  let tests = chain.get(guard.name);
  if (!tests) {
    tests = new Map();
    chain.set(guard.name, tests);
  }
  const type = canonicalTypeScriptName(guard.type.text);
  if (!tests.has(type)) tests.set(type, guard);
}

/** Observe narrowing events during the same tree walk as loader discovery. */
function registerParameterUnions(
  node: SyntaxNode,
  scope: LexicalScope,
  parameters: Map<LexicalScope, Map<string, ParameterRegion>>,
) {
  const body = node.childForFieldName('body');
  if (!body) return;
  for (const param of node.childForFieldName('parameters')?.namedChildren ?? []) {
    if (!param.childForFieldName('type')?.text.includes('|')) continue;
    for (const { local, type } of typedParameterElements(param)) {
      if (type.type !== 'union_type') continue;
      const name = canonicalTypeScriptName(local.text);
      const regions = parameters.get(scope) ?? new Map<string, ParameterRegion>();
      regions.set(name, { name, scope, annotation: type, consequence: body, uses: [] });
      parameters.set(scope, regions);
    }
  }
}

function createInstanceofNarrowingCollector() {
  const writes: WriteSite[] = [];
  const parameters = new Map<LexicalScope, Map<string, ParameterRegion>>();
  const guards: InstanceofGuard[] = [];
  const pending = new Map<number, InstanceofGuard>();
  const active: Array<{ guard: InstanceofGuard; outer?: InstanceofGuard }> = [];
  const byName = new Map<string, InstanceofGuard>();
  function updateActiveGuards(node: SyntaxNode): void {
    while (active.length > 0 && node.startIndex >= active.at(-1)!.guard.consequence.endIndex) {
      const { guard, outer } = active.pop()!;
      if (outer) byName.set(guard.name, outer);
      else byName.delete(guard.name);
    }
    const begins = pending.size > 0 ? pending.get(node.id) : undefined;
    if (begins) {
      pending.delete(node.id);
      active.push({ guard: begins, outer: byName.get(begins.name) });
      byName.set(begins.name, begins);
    }
  }
  function recordIfGuards(node: SyntaxNode, scope: LexicalScope): void {
    const guard = readInstanceofGuard(node, scope);
    if (!guard) return;
    guards.push(guard);
    pending.set(guard.consequence.id, guard);
    const alternative = node.childForFieldName('alternative')?.lastNamedChild;
    if (!alternative) return;
    const opposite: InstanceofGuard = {
      ...guard,
      consequence: alternative,
      alternative: true,
      uses: [],
    };
    // Direct else-if tests have no intervening receiver write or lexical declaration.
    // Keep only the first test of each constructor on each receiver in this chain.
    const outer = active.at(-1)?.guard;
    if (outer?.alternative && outer.consequence.id === node.id) {
      const chain = outer.chain ?? new Map();
      if (!outer.chain) recordFirstTest(outer, chain);
      recordFirstTest(opposite, chain);
    }
    guards.push(opposite);
    pending.set(alternative.id, opposite);
  }
  return {
    writes,
    observe(node: SyntaxNode, scope: LexicalScope): void {
      updateActiveGuards(node);
      if (FUNCTION_TYPES.has(node.type)) {
        registerParameterUnions(node, scope, parameters);
      } else if (node.type === 'if_statement') {
        recordIfGuards(node, scope);
      } else if ((byName.size || parameters.size) && node.type === 'member_expression') {
        const receiver = node.childForFieldName('object');
        if (receiver?.type === 'identifier') {
          const name = canonicalTypeScriptName(receiver.text);
          const region = byName.get(name) ?? parameters.get(functionOwner(scope))?.get(name);
          region?.uses.push({ node, scope, receiver });
        }
      }
      // A var initializer can overwrite an existing parameter or var.
      if (
        node.type === 'variable_declarator' &&
        node.parent?.type === 'variable_declaration' &&
        node.childForFieldName('value') !== null
      ) {
        const write = readWriteSite(node, functionOwner(scope), node.childForFieldName('name'));
        if (write) writes.push(write);
      }
    },
    emit(scopes: Iterable<LexicalScope>, filePath: string, out: CaptureMatch[]): void {
      if (!parameters.size && !guards.some((guard) => guard.uses.length > 0)) return;
      const escapedNames = indexEscapedNames(scopes);
      const bindingWrites: BindingWrite[] = [];
      for (const { node, scope, names } of writes) {
        const executionScope = functionOwner(scope);
        for (const name of names) {
          const spelling = canonicalTypeScriptName(name.text);
          const owner = bindingOwner(scope, spelling, escapedNames);
          if (owner) bindingWrites.push({ node, scope: owner, name: spelling, executionScope });
        }
      }
      emitInstanceofNarrowings(guards, parameters, bindingWrites, filePath, out, escapedNames);
    },
  };
}

/** Immutable aliases read the wrapper at their declaration, even if it is reassigned later. */
function indexConstWrapperAliases(
  declarations: readonly LocatedNode[],
  moduleScope: LexicalScope,
  escaped: ReturnType<typeof indexEscapedNames>,
) {
  const aliases = new Map<LexicalScope, Map<string, number>>();
  for (const { node, scope } of declarations) {
    if (node.parent?.childForFieldName('kind')?.type !== 'const') continue;
    const name = node.childForFieldName('name');
    const value = unwrapWriteTarget(node.childForFieldName('value'));
    if (
      name?.type !== 'identifier' ||
      value?.type !== 'identifier' ||
      canonicalTypeScriptName(value.text) !== 'module'
    )
      continue;
    const owner = bindingOwner(scope, 'module', escaped);
    if (owner && owner !== moduleScope) continue;
    let local = aliases.get(scope);
    if (!local) {
      local = new Map();
      aliases.set(scope, local);
    }
    local.set(canonicalTypeScriptName(name.text), node.endIndex);
  }
  return aliases;
}

interface MutableObjectBinding {
  readonly declarations: number[];
  readonly origin: Capture;
  fresh?: Capture;
  loop?: Capture;
  shared: boolean;
}

/** A var redeclaration in a nested block still writes the same function-local
 * binding. Keep a single list of replacement positions for all its spellings. */
function indexMutableObjects(
  filePath: string,
  candidates: ReadonlyMap<string, number>,
  declarations: readonly LocatedNode[],
  out: CaptureMatch[],
  bodies: Map<number, boolean>,
): Map<string, Map<LexicalScope, MutableObjectBinding>> {
  const bindings = new Map<string, Map<LexicalScope, MutableObjectBinding>>();
  const parameters = new Map<LexicalScope, Set<string>>();
  if (!candidates.size) return bindings;
  for (const { node, scope } of declarations) {
    const name = node.childForFieldName('name');
    if (name?.type !== 'identifier') continue;
    const index = candidates.get(rangeKey(rangeOf(name)));
    if (index === undefined) continue;
    const spelling = canonicalTypeScriptName(name.text);
    let owners = bindings.get(spelling);
    if (!owners) {
      owners = new Map();
      bindings.set(spelling, owners);
    }
    let binding = owners.get(scope);
    if (!binding) {
      binding = {
        declarations: [],
        origin: out[index]['@declaration.name'],
        shared: !!out[index]['@declaration.var-owner'] && isParameter(scope, spelling, parameters),
      };
      owners.set(scope, binding);
    }
    if (out[index]['@declaration.var-owner'] && scope.node?.type === 'class_static_block') {
      out[index] = {
        ...out[index],
        '@declaration.var-owner': {
          ...out[index]['@declaration.var-owner'],
          text: makeScopeId({ filePath, range: scope.anchor.range, kind: scope.kind }),
        },
      };
    }
    recordObjectDeclaration(binding, out, index, node, bodies);
  }
  return bindings;
}

/**
 * The names bound by a destructured or rest parameter with a type annotation
 * (`{ value }: { value: Base }`, `...xs: Base[]`). A later assignment cannot
 * replace the declared type, even when the pattern needs a separate
 * projection to identify that type (#4483).
 */
function opaqueParameterNames(parameters: SyntaxNode | null): Set<string> {
  const names = new Set<string>();
  for (const parameter of parameters?.namedChildren ?? []) {
    if (parameter.type !== 'required_parameter' && parameter.type !== 'optional_parameter')
      continue;
    if (parameter.childForFieldName('type') === null) continue;
    if (parameter.childForFieldName('pattern')?.type === 'identifier') continue;
    for (const name of boundNames(parameter)) names.add(canonicalTypeScriptName(name.text));
  }
  return names;
}

function isParameter(
  scope: LexicalScope,
  name: string,
  cache: Map<LexicalScope, Set<string>>,
): boolean {
  let names = cache.get(scope);
  if (!names) {
    names = new Set(
      scope.claims
        .filter((claim) => claim.isParameter)
        .map((claim) => canonicalTypeScriptName(claim.name)),
    );
    cache.set(scope, names);
  }
  return names.has(name);
}

function recordObjectDeclaration(
  binding: MutableObjectBinding,
  out: CaptureMatch[],
  index: number,
  node: SyntaxNode,
  bodies: Map<number, boolean>,
): void {
  const declaration = out[index];
  binding.declarations.push(index);
  const fresh = declaration['@declaration.fresh-object'];
  if (!fresh) {
    // A bare redeclaration does not assign undefined again.
    if (node.childForFieldName('value')) binding.shared = true;
    return;
  }
  if (!binding.fresh) binding.loop = declaration['@declaration.fresh-object-loop'];
  else binding.loop = undefined;
  binding.fresh = fresh;
  if (
    binding.declarations.length > 1 &&
    isDefinitePropertyBody(node.parent?.parent ?? null, bodies)
  ) {
    out.push({
      '@property-owner.declaration': binding.origin,
      '@property-owner.reset': syntheticCapture('@property-owner.reset', node, ''),
    });
  }
}

function finishMutableObject(binding: MutableObjectBinding, out: CaptureMatch[]): void {
  const fresh = binding.shared ? undefined : binding.fresh;
  const loop = binding.shared ? undefined : binding.loop;
  for (const index of binding.declarations) {
    const original = out[index];
    if (
      binding.declarations.length === 1 &&
      original['@declaration.fresh-object'] === fresh &&
      original['@declaration.fresh-object-loop'] === loop
    )
      continue;
    const declaration = { ...original };
    if (binding.declarations.length > 1)
      declaration['@declaration.property-owner-origin'] = binding.origin;
    if (fresh) declaration['@declaration.fresh-object'] = fresh;
    else delete declaration['@declaration.fresh-object'];
    if (loop) declaration['@declaration.fresh-object-loop'] = loop;
    else delete declaration['@declaration.fresh-object-loop'];
    out[index] = declaration;
  }
}

function propertyBody(scope: LexicalScope): LexicalScope {
  while (scope.kind === 'Block' && scope.parent) scope = scope.parent;
  return scope;
}

/** An alias may carry a write from a previous invocation. Only a definite
 * literal replacement kills the old allocation on every path to a later call. */
function recordMutableObjectWrite(
  out: CaptureMatch[],
  binding: MutableObjectBinding,
  node: SyntaxNode,
  sameBody: boolean,
  bodies: Map<number, boolean>,
): void {
  if (binding.shared) return;
  if (binding.loop?.text === 'receiver-guard') binding.loop = undefined;
  const left = unwrapWriteTarget(node.childForFieldName('left'));
  const value = propertyValueNode(node.childForFieldName('right') ?? undefined);
  if (
    node.type !== 'assignment_expression' ||
    left?.type !== 'identifier' ||
    (value?.type !== 'object' && value?.type !== 'array')
  ) {
    binding.shared = true;
    return;
  }
  binding.fresh ??= syntheticCapture('@declaration.fresh-object', value, 'var');
  const statement = node.parent;
  if (
    sameBody &&
    statement?.type === 'expression_statement' &&
    isDefinitePropertyBody(statement.parent, bodies)
  ) {
    out.push({
      '@property-owner.declaration': binding.origin,
      '@property-owner.reset': syntheticCapture('@property-owner.reset', node, ''),
    });
  }
}

export interface LocalImportFacts {
  readonly validRequireCalls: ReadonlyMap<number, ReadonlySet<string>>;
  readonly wrapperWrites: readonly {
    node: SyntaxNode;
    savedAt?: number;
    globalUndefined?: boolean;
  }[];
  /** Name ranges (`sourceRangeKey`) of the `var` declarations that redeclare
   *  a parameter of their own function (#4483). */
  readonly parameterRedeclarations: ReadonlySet<string>;
  /** Name ranges of writes to an annotated destructured or rest parameter,
   *  including `var` redeclarations, assignments and for-in/of targets.
   *  The pattern supplies the declaration independently (#4483). */
  readonly opaqueParameterWrites: ReadonlySet<string>;
}

/**
 * Add scope facts and imports in one AST pass. Returned identities and blocked
 * binding names let CommonJS forwarding reject shadowed loaders and written handles.
 * Computed sources and indirect promise/loader chains never become aliases.
 */
export function synthesizeTsLocalImports(
  source: SyntaxNode | NamedTree,
  filePath: string,
  out: CaptureMatch[],
  onModuleBindingWrite?: (name: string, write: SyntaxNode) => void,
  cachedTree?: unknown,
): LocalImportFacts {
  const { root, nodes, depths } = 'nodes' in source ? source : indexNamedTree(source);
  clearRegistrationHandles(root, cachedTree);
  const scopes = new Map<string, LexicalScope>();
  const scopesAt = new Map<string, LexicalScope>();
  const calls: LocatedNode[] = [];
  const writes: WriteSite[] = [];
  const bindingWrites: Array<LocatedNode & { readonly name: string }> = [];
  // Both instanceof checks and assignments to union parameters narrow uses.
  const narrowing = /instanceof|\|/.test(root.text)
    ? createInstanceofNarrowingCollector()
    : undefined;
  const recordWrite = (node: SyntaxNode, scope: LexicalScope, target: SyntaxNode | null) => {
    const write = readWriteSite(node, scope, target);
    if (!write) return;
    writes.push(write);
    narrowing?.writes.push(write);
  };
  const uninitializedVarClaims = new Set<NameClaim>();
  const declarations: LocatedNode[] = [];
  const equalsImports: LocatedNode[] = [];
  const mutableObjects = new Map<string, number>();
  const scopeTags = Object.entries(SCOPE_TAGS);
  for (let i = 0; i < out.length; i++) {
    if (out[i]['@declaration.fresh-object']?.text === 'let' || out[i]['@declaration.var-owner'])
      mutableObjects.set(rangeKey(out[i]['@declaration.name'].range), i);
    for (const [tag, kind] of scopeTags) {
      const anchor = out[i][tag];
      if (anchor)
        scopes.set(scopeKey(anchor.range, kind), {
          anchor,
          kind,
          matchIndex: i,
          claims: [],
          names: new Set(),
        });
    }
  }
  const module = scopes.get(scopeKey(rangeOf(root), 'Module'));
  if (!module)
    return {
      validRequireCalls: new Map(),
      wrapperWrites: [],
      parameterRedeclarations: new Set(),
      opaqueParameterWrites: new Set(),
    };

  const add = (
    scope: LexicalScope,
    node: SyntaxNode,
    names: readonly SyntaxNode[],
    extra: Partial<NameClaim> = {},
  ) => {
    for (const name of names) {
      if (extra.purpose !== 'type') scope.names.add(name.text);
      scope.claims.push({
        name: name.text,
        range: rangeOf(node),
        kind: 'binding',
        purpose: 'value',
        ...extra,
      });
    }
  };
  const parameterNames = new Map<LexicalScope, Set<string>>();
  const parameterRedeclarations = new Set<string>();
  // Parameters with a written type that no parameter fact reads (#4483).
  const opaqueParameters = new Map<LexicalScope, Set<string>>();
  const opaqueParameterWrites = new Set<string>();
  // A `var` that names a parameter of its own function declares nothing: the
  // parameter's claim already owns that one variable, which keeps the
  // parameter's declared type (#4483). Remember the name for its type facts.
  const undeclaredByVar = (owner: LexicalScope, names: readonly SyntaxNode[]) =>
    names.filter((name) => {
      const canonical = canonicalTypeScriptName(name.text);
      if (!isParameter(owner, canonical, parameterNames)) return true;
      if (opaqueParameters.get(owner)?.has(canonical))
        opaqueParameterWrites.add(rangeKey(rangeOf(name)));
      else parameterRedeclarations.add(rangeKey(rangeOf(name)));
      return false;
    });
  // In preorder each parent establishes the scope for its children. Siblings
  // read the same slot even after a nested declaration opened another scope.
  const enclosing = [module];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const depth = depths[i];
    const parent = enclosing[depth];
    const kind = nodeScopeKind(node);
    let scope = kind ? scopes.get(scopeKey(rangeOf(node), kind)) : undefined;
    if (kind === 'Block' && !scope && extraBlock(node)) {
      const anchor = nodeToCapture('@scope.block', node);
      scope = { anchor, kind: 'Block', matchIndex: out.length, claims: [], names: new Set() };
      scopes.set(scopeKey(anchor.range, 'Block'), scope);
      out.push({ '@scope.block': anchor });
    }
    if (scope && scope !== parent) scope.parent = parent;
    if (scope) scope.node = node;
    const current = scope ?? parent;
    enclosing[depth + 1] = current;
    if (node.type === 'import_statement') scopesAt.set(rangeKey(rangeOf(node)), current);

    narrowing?.observe(node, current);

    if (FUNCTION_TYPES.has(node.type)) {
      // JSDoc parameter type facts are anchored on the enclosing function.
      add(
        current,
        node,
        boundNames(node.childForFieldName('parameters') ?? node.childForFieldName('parameter')),
        { hoisted: true, isParameter: true },
      );
      const opaque = opaqueParameterNames(node.childForFieldName('parameters'));
      if (opaque.size > 0) opaqueParameters.set(current, opaque);
      const name = node.childForFieldName('name');
      if (
        name &&
        ['function_declaration', 'generator_function_declaration', 'function_signature'].includes(
          node.type,
        )
      ) {
        add(parent, node, [name], { hoisted: true });
      } else if (name && ['function_expression', 'generator_function'].includes(node.type))
        add(current, node, [name], { hoisted: true });
    }
    if (node.type === 'variable_declarator') {
      const owner = node.parent?.type === 'variable_declaration' ? functionOwner(current) : current;
      if (narrowing) {
        const name = node.childForFieldName('name');
        const type = node.childForFieldName('type')?.lastNamedChild;
        if (name?.type === 'identifier' && type) {
          owner.variableAnnotations ??= new Map();
          owner.variableAnnotations.set(canonicalTypeScriptName(name.text), type);
        }
      }
      // Declaration queries anchor values on the whole declaration (and JS
      // also captures its export wrapper). The claim must contain those exact
      // declaration ranges while activation still follows this initializer.
      const declaration = node.parent ?? node;
      const anchor =
        declaration.parent?.type === 'export_statement' ? declaration.parent : declaration;
      const uninitializedVar =
        node.parent?.type === 'variable_declaration' && node.childForFieldName('value') === null;
      const claimStart = owner.claims.length;
      const declared = boundNames(node.childForFieldName('name'));
      add(
        owner,
        anchor,
        node.parent?.type === 'variable_declaration' ? undeclaredByVar(owner, declared) : declared,
        uninitializedVar ? { hoisted: true } : { availableFrom: atEnd(node) },
      );
      if (uninitializedVar) {
        for (const claim of owner.claims.slice(claimStart)) uninitializedVarClaims.add(claim);
      }
      // A top-level var initializer writes Node's module parameter at this site.
      if (!uninitializedVar && declaration.type === 'variable_declaration' && owner === module) {
        const wrapper = declared.find((name) => canonicalTypeScriptName(name.text) === 'module');
        if (wrapper && !node.closest(['ambient_declaration', 'class_static_block']))
          writes.push({ node, scope: current, names: [wrapper] });
      }
      declarations.push({ node, scope: owner });
    } else if (node.type === 'catch_clause') {
      add(
        current,
        node.childForFieldName('parameter') ?? node,
        boundNames(node.childForFieldName('parameter')),
      );
    } else if (node.type === 'for_in_statement') {
      const kind = node.childForFieldName('kind')?.text;
      const pattern = node.childForFieldName('left');
      if (kind === 'var') {
        const owner = functionOwner(current);
        add(owner, pattern ?? node, undeclaredByVar(owner, boundNames(pattern)));
      } else if (kind) add(current, pattern ?? node, boundNames(pattern));
      if (kind === undefined || kind === 'var')
        recordWrite(node, kind === 'var' ? functionOwner(current) : current, pattern);
    } else if (node.type === 'class') {
      const name = node.childForFieldName('name');
      if (name) add(current, node, [name], { purpose: 'both', hoisted: true });
    } else if (node.type === 'class_declaration' || node.type === 'abstract_class_declaration') {
      const name = node.childForFieldName('name');
      if (name) {
        add(parent, node, [name], { availableFrom: atEnd(node) });
        add(parent, node, [name], { purpose: 'type', hoisted: true });
      }
    } else if (node.type === 'enum_declaration' || node.type === 'internal_module') {
      const name = node.childForFieldName('name');
      if (name)
        add(parent, node, [name], {
          purpose: 'both',
          availableFrom: {
            startLine: node.startPosition.row + 1,
            startCol: node.startPosition.column,
          },
        });
    } else if (node.type === 'interface_declaration' || node.type === 'type_alias_declaration') {
      const name = node.childForFieldName('name');
      if (name) add(scope ? parent : current, node, [name], { purpose: 'type', hoisted: true });
    }
    if (node.type === 'call_expression') calls.push({ node, scope: current });
    if (
      node.type === 'assignment_expression' ||
      node.type === 'augmented_assignment_expression' ||
      node.type === 'update_expression'
    )
      recordWrite(
        node,
        current,
        node.childForFieldName('left') ?? node.childForFieldName('argument'),
      );
    if (
      node.type === 'import_statement' &&
      node.namedChildren.some((child) => child.type === 'import_require_clause')
    )
      equalsImports.push({ node, scope: current });
  }

  type TimerImport = { scope: LexicalScope; namespace: boolean; availableAt?: number };
  let timerImports: Map<string, TimerImport[]> | undefined;
  const rememberTimerImport = (match: CaptureMatch, scope: LexicalScope, availableAt?: number) => {
    const source = match['@import.source']?.text;
    if ((source !== 'node:timers' && source !== 'timers') || match['@import.type-only']) return;
    const kind = match['@import.kind']?.text;
    const name = match['@import.name']?.text;
    const namespace = kind === 'namespace' && availableAt === undefined;
    if (!namespace && (!name || !nodeTimerFunctions.has(canonicalTypeScriptName(name)))) return;
    const local = match['@import.alias']?.text ?? name;
    if (!local) return;
    timerImports ??= new Map();
    const key = canonicalTypeScriptName(local);
    const records = timerImports.get(key) ?? [];
    records.push({ scope, namespace, availableAt });
    timerImports.set(key, records);
  };

  // Static imports establish loader identity before any require call is inspected.
  for (const match of out) {
    const anchor = match['@import.statement'];
    const kind = match['@import.kind']?.text;
    if (
      !anchor ||
      !kind ||
      kind.startsWith('reexport') ||
      kind === 'dynamic' ||
      kind === 'side-effect'
    )
      continue;
    const name = match['@import.alias']?.text ?? match['@import.name']?.text;
    const scope = scopesAt.get(rangeKey(anchor.range));
    if (!name || !scope) continue;
    scope.names.add(name);
    rememberTimerImport(match, scope);
    const claim: NameClaim = {
      name,
      range: anchor.range,
      kind: 'import',
      purpose: match['@import.type-only'] ? 'type' : 'both',
      hoisted: true,
    };
    addImportClaim(scope, claim);
  }
  for (const { node, scope } of equalsImports) {
    const clause = node.namedChildren.find((child) => child.type === 'import_require_clause')!;
    const name = clause.namedChildren.find((child) => child.type === 'identifier');
    if (name) scope.names.add(name.text);
  }

  // An assignment to an actual local shadow does not mutate the ambient loader.
  // A write to the ambient loader makes its identity unknown for this file.
  const definiteBodies = new Map<number, boolean>();
  const mutableBindings = indexMutableObjects(
    filePath,
    mutableObjects,
    declarations,
    out,
    definiteBodies,
  );
  let ambientLoaderWritten = false;
  const wrapperWrites: Array<LocalImportFacts['wrapperWrites'][number]> = [];
  let wrapperAliases: ReturnType<typeof indexConstWrapperAliases> | undefined;
  let escaped: ReturnType<typeof indexEscapedNames> | undefined;
  for (const { node, scope, names } of writes) {
    for (const name of names) {
      const owner = bindingOwner(scope, name.text);
      const canonical = canonicalTypeScriptName(name.text);
      const mutable = mutableBindings.get(canonical);
      if (onModuleBindingWrite || canonical === 'module' || mutable) {
        escaped ??= indexEscapedNames(scopes.values());
        const canonicalOwner = bindingOwner(scope, canonical, escaped);
        const binding = canonicalOwner && mutable?.get(canonicalOwner);
        if (binding && canonicalOwner)
          recordMutableObjectWrite(
            out,
            binding,
            node,
            propertyBody(scope) === propertyBody(canonicalOwner),
            definiteBodies,
          );
        if (canonicalOwner === module) onModuleBindingWrite?.(canonical, node);
        if (canonical === 'module' && (!canonicalOwner || canonicalOwner === module)) {
          const rhs = unwrapWriteTarget(
            node.childForFieldName(node.type === 'variable_declarator' ? 'value' : 'right'),
          );
          let savedAt: number | undefined;
          if (rhs?.type === 'identifier' && canonicalTypeScriptName(rhs.text) !== 'module') {
            const alias = canonicalTypeScriptName(rhs.text);
            const owner = bindingOwner(scope, alias, escaped);
            if (owner) {
              wrapperAliases ??= indexConstWrapperAliases(declarations, module, escaped);
              savedAt = wrapperAliases.get(owner)?.get(alias);
            }
          }
          const globalUndefined =
            rhs?.type === 'undefined' && !bindingOwner(scope, 'undefined', escaped);
          wrapperWrites.push({ node, savedAt, globalUndefined });
        }
      }
      if (name.text === 'require' && !owner) ambientLoaderWritten = true;
      if (owner) bindingWrites.push({ node, scope: owner, name: name.text });
      if (opaqueParameters.size > 0) {
        // An escaped spelling and the plain one name one variable: find the owner by canonical name.
        escaped ??= indexEscapedNames(scopes.values());
        const paramOwner = bindingOwner(scope, canonical, escaped);
        if (paramOwner && opaqueParameters.get(paramOwner)?.has(canonical))
          opaqueParameterWrites.add(rangeKey(rangeOf(name)));
      }
    }
  }
  for (const owners of mutableBindings.values()) {
    for (const binding of owners.values()) finishMutableObject(binding, out);
  }
  narrowing?.emit(scopes.values(), filePath, out);

  const validRequireCalls = new Map<number, Set<string>>();
  const declarationByValue = new Map(
    declarations.map((entry) => [entry.node.childForFieldName('value')?.id, entry]),
  );
  const emit = (
    at: SyntaxNode,
    sourceNode: SyntaxNode,
    source: string,
    kind: string,
    scope: LexicalScope,
    name?: SyntaxNode,
    imported?: string,
    available?: ReturnType<typeof atEnd>,
    typeOnly = false,
  ) => {
    const match: Record<string, Capture> = {
      '@import.statement': nodeToCapture('@import.statement', at),
      '@import.kind': syntheticCapture('@import.kind', at, kind),
      '@import.source': syntheticCapture('@import.source', sourceNode, source),
      '@import.lookup-scope': syntheticCapture(
        '@import.lookup-scope',
        at,
        makeScopeId({ filePath, range: scope.anchor.range, kind: scope.kind }),
      ),
    };
    if (typeOnly) match['@import.type-only'] = syntheticCapture('@import.type-only', at, 'true');
    if (name) {
      match['@import.alias'] = nodeToCapture('@import.alias', name);
      if (imported) match['@import.name'] = syntheticCapture('@import.name', name, imported);
      scope.names.add(name.text);
      // A loader initializer supplies the variable's value; its ordinary
      // declaration must not compete with the imported target at this site.
      for (let i = scope.claims.length - 1; i >= 0; i--) {
        const claim = scope.claims[i];
        if (
          claim.name === name.text &&
          claim.kind === 'binding' &&
          claim.availableFrom?.startLine === available?.startLine &&
          claim.availableFrom?.startCol === available?.startCol
        )
          scope.claims.splice(i, 1);
      }
      const claim: NameClaim = {
        name: name.text,
        range: match['@import.statement'].range,
        kind: 'import',
        purpose: typeOnly ? 'type' : 'both',
        ...(available ? { availableFrom: available } : { hoisted: true }),
      };
      addImportClaim(scope, claim);
    }
    // A destructured const retains the imported function, including an aliased property.
    // A mutable CommonJS namespace object does not give that guarantee for later calls.
    const loaderDeclaration = declarationByValue.get(at.id)?.node;
    if (loaderDeclaration?.parent?.childForFieldName('kind')?.type === 'const') {
      rememberTimerImport(match, scope, loaderDeclaration.endIndex);
    }
    out.push(match);
  };
  let registrationHandles: Map<number, string> | undefined;
  // `const t = (setTimeout(() => …))` holds a handle as well: see through `(…)`, `as`, `!`.
  const declaratorByCall = new Map(
    declarations.map((entry) => [
      unwrapWriteTarget(entry.node.childForFieldName('value'))?.id,
      entry.node,
    ]),
  );
  const recordRegistration = (call: SyntaxNode, declaration: SyntaxNode) => {
    const name = declaration.childForFieldName('name');
    if (
      name?.type === 'identifier' &&
      call
        .childForFieldName('arguments')
        ?.namedChildren.some(
          (arg) => arg.type === 'arrow_function' || arg.type === 'function_expression',
        )
    ) {
      registrationHandles ??= new Map();
      registrationHandles.set(declaration.startIndex, rangeKey(rangeOf(name)));
    }
  };
  for (const { node, scope } of calls) {
    const fn = node.childForFieldName('function');
    const declarator = declaratorByCall.get(node.id);
    const globalName = declarator && registrationGlobal(fn);
    if (globalName) {
      escaped ??= indexEscapedNames(scopes.values());
      if (!bindingOwner(scope, globalName, escaped)) recordRegistration(node, declarator);
    }
    const requireCall = fn?.type === 'identifier' && fn.text === 'require';
    const importCall = fn?.type === 'import';
    if (!requireCall && !importCall) continue;
    if (requireCall && (ambientLoaderWritten || bindingOwner(scope, 'require'))) continue;
    const args =
      node
        .childForFieldName('arguments')
        ?.namedChildren.filter((child) => child.type !== 'comment') ?? [];
    const sourceNode = args[0];
    if (!sourceNode || sourceNode.type !== 'string' || (requireCall && args.length !== 1)) continue;
    const source = sourceNode.text.slice(1, -1);
    if (requireCall) validRequireCalls.set(node.id, new Set());
    const value = importCall && node.parent?.type === 'await_expression' ? node.parent : node;
    const declaration = declarationByValue.get(value.id);
    if (importCall && value === node) continue; // A promise is not a module namespace.
    if (!declaration) {
      if (requireCall) emit(node, sourceNode, source, 'side-effect', scope);
      continue;
    }
    const name = declaration.node.childForFieldName('name');
    const available = atEnd(declaration.node);
    if (name?.type === 'identifier')
      emit(node, sourceNode, source, 'namespace', declaration.scope, name, undefined, available);
    else if (name?.type === 'object_pattern') {
      for (const field of name.namedChildren) {
        if (field.type === 'shorthand_property_identifier_pattern') {
          emit(node, sourceNode, source, 'named', declaration.scope, field, field.text, available);
        } else if (field.type === 'pair_pattern') {
          const key = field.childForFieldName('key');
          const local = field.childForFieldName('value');
          if (
            key &&
            ['property_identifier', 'identifier', 'string'].includes(key.type) &&
            local?.type === 'identifier'
          ) {
            emit(
              node,
              sourceNode,
              source,
              'named-alias',
              declaration.scope,
              local,
              key.type === 'string' ? key.text.slice(1, -1) : key.text,
              available,
            );
          }
        }
      }
    }
  }
  for (const { node, scope } of equalsImports) {
    const clause = node.namedChildren.find((child) => child.type === 'import_require_clause')!;
    const name = clause.namedChildren.find((child) => child.type === 'identifier');
    const source = clause.childForFieldName('source');
    const typeOnly = node.children.some((child) => child.type === 'type');
    if (
      scope.kind === 'Module' &&
      name &&
      source?.type === 'string' &&
      (typeOnly || (!ambientLoaderWritten && !bindingOwner(scope, 'require')))
    ) {
      emit(
        node,
        source,
        source.text.slice(1, -1),
        'namespace',
        scope,
        name,
        undefined,
        undefined,
        typeOnly,
      );
    }
  }
  if (timerImports) {
    // A CommonJS import can appear below a function containing the call.
    // Resolve only after both static and verified require imports have been collected.
    for (const { node, scope } of calls) {
      const declaration = declarationByValue.get(node.id)?.node;
      if (!declaration) continue;
      const fn = node.childForFieldName('function');
      const member = fn?.type === 'member_expression';
      const local = member ? fn.childForFieldName('object') : fn;
      if (local?.type !== 'identifier') continue;
      const localName = canonicalTypeScriptName(local.text);
      const records = timerImports.get(localName);
      if (!records) continue;
      if (
        member &&
        !nodeTimerFunctions.has(
          canonicalTypeScriptName(fn.childForFieldName('property')?.text ?? ''),
        )
      )
        continue;
      escaped ??= indexEscapedNames(scopes.values());
      const owner = bindingOwner(scope, localName, escaped);
      if (
        records.some(
          (record) =>
            record.scope === owner &&
            record.namespace === member &&
            (record.availableAt === undefined || node.startIndex >= record.availableAt),
        )
      ) {
        recordRegistration(node, declaration);
      }
    }
  }
  // Writes invalidate an imported handle's module proof, including a var loader
  // that shares a name with a function declaration. Ordinary locals retain their
  // type and callable-value inference; an assignment does not erase that evidence.
  for (const { node, scope, name } of bindingWrites) {
    if (
      !scope.claims.some(
        (claim) => claim.name === name && claim.kind === 'import' && claim.purpose !== 'type',
      )
    ) {
      continue;
    }
    const loopBody =
      node.type === 'for_in_statement' ? node.childForFieldName('body')?.startPosition : undefined;
    scope.claims.push({
      name,
      range: rangeOf(node),
      kind: 'blocked',
      purpose: 'value',
      availableFrom: loopBody
        ? { startLine: loopBody.row + 1, startCol: loopBody.column }
        : atEnd(node),
    });
  }
  for (const { node, scope } of declarations) {
    if (!conditionalVar(node, scope)) continue;
    const end = atEnd(node);
    const names = new Set(boundNames(node.childForFieldName('name')).map((name) => name.text));
    for (let i = 0; i < scope.claims.length; i++) {
      const claim = scope.claims[i];
      if (
        claim.kind === 'import' &&
        names.has(claim.name) &&
        claim.availableFrom?.startLine === end.startLine &&
        claim.availableFrom.startCol === end.startCol
      ) {
        scope.claims[i] = { ...claim, kind: 'blocked' };
      }
    }
  }
  // Forwarding exports require a stable handle as well as a genuine loader.
  // Keep the original import facts for calls before a write; remove forwarding
  // proof only for each written handle, preserving unchanged destructured siblings.
  for (const { node, scope } of declarations) {
    const value = node.childForFieldName('value');
    const blockedNames = value && validRequireCalls.get(value.id);
    if (!blockedNames) continue;
    const names = new Set(boundNames(node.childForFieldName('name')).map((name) => name.text));
    for (const claim of scope.claims) {
      if (claim.kind === 'blocked' && names.has(claim.name)) blockedNames.add(claim.name);
    }
  }
  for (const scope of scopes.values()) {
    // `var x;` creates ownership but performs no store. A same-scope parameter,
    // function, or initialized declaration already owns that binding's value.
    const valueNames = new Set(
      scope.claims
        .filter(
          (claim) =>
            !uninitializedVarClaims.has(claim) &&
            claim.kind !== 'blocked' &&
            claim.purpose !== 'type',
        )
        .map((claim) => claim.name),
    );
    const claims = scope.claims.filter(
      (claim) => !uninitializedVarClaims.has(claim) || !valueNames.has(claim.name),
    );
    const selfName =
      scope.node?.type === 'class' ? scope.node.childForFieldName('name')?.text : undefined;
    out[scope.matchIndex] = {
      ...out[scope.matchIndex],
      '@scope.name-claims': {
        ...scope.anchor,
        name: '@scope.name-claims',
        text: JSON.stringify(claims),
      },
      '@scope.lookup-policy': {
        ...scope.anchor,
        name: '@scope.lookup-policy',
        text: JSON.stringify({
          // An assignment can update a binding, but cannot declare a local.
          nameClaimsComplete: true,
          ...(scope.kind === 'Function' && scope.node?.type !== 'class_static_block'
            ? { deferParentActivation: true }
            : {}),
          ...(scope.node?.type === 'class_static_block' ? { ownsClassStaticReceiver: true } : {}),
          ...(scope.kind === 'Class'
            ? {
                skipFromChildren: true,
                ...(selfName ? { visibleNamesFromChildren: [selfName] } : {}),
              }
            : {}),
        }),
      },
    };
  }
  if (registrationHandles) omitRegistrationFunctions(root, registrationHandles, out, cachedTree);
  return { validRequireCalls, wrapperWrites, parameterRedeclarations, opaqueParameterWrites };
}
