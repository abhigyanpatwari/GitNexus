import type { ReferenceSite, Scope, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { classOfQualifiedTypeSpelling } from '../../scope-resolution/passes/compound-receiver.js';
import { findClassBindingInScope } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { goRangeExpressionType, type GoExpressionTypeContext } from './expression-types.js';
import { canonicalGoTypeSpelling, goQualifiedTypeLookupSpelling } from './interpret.js';

interface RangeAssignment {
  readonly declared: TypeRef;
  readonly contract: SymbolDefinition | ReadonlySet<string>;
  readonly value: SymbolDefinition;
  readonly until?: SyntaxNode['startPosition'];
}

interface AssignmentFacts {
  readonly writes: Map<string, SyntaxNode[]>;
  readonly interfaces: Map<string, Set<string>>;
}

const factsByFile = new WeakMap<SyntaxNode, AssignmentFacts>();
const assignments = new WeakMap<Scope, Map<string, RangeAssignment>>();

function interfaceMembers(node: SyntaxNode): Set<string> {
  const names = new Set<string>();
  for (const child of node.namedChildren) {
    const member = child.childForFieldName('name');
    if (child.type === 'method_elem' && member) names.add(member.text);
  }
  return names;
}

// Visit the file once, including writes inside conditional arms. A write may
// reach the rest of the loop even if its block ends before the call.
function sourceFacts(root: SyntaxNode): AssignmentFacts {
  const cached = factsByFile.get(root);
  if (cached) return cached;
  const facts: AssignmentFacts = { writes: new Map(), interfaces: new Map() };
  for (const node of root.descendantsOfType([
    'assignment_statement',
    'receive_statement',
    'short_var_declaration',
    'range_clause',
    'interface_type',
    'unary_expression',
  ])) {
    if (node.type === 'interface_type') {
      facts.interfaces.set(canonicalGoTypeSpelling(node.text), interfaceMembers(node));
      continue;
    }
    const address = node.type === 'unary_expression' && node.firstChild?.type === '&';
    const targets = address ? node.namedChildren : node.childForFieldName('left')?.namedChildren;
    for (const target of targets ?? []) {
      if (target.type !== 'identifier' || target.text === '_') continue;
      const writes = facts.writes.get(target.text) ?? [];
      writes.push(target);
      facts.writes.set(target.text, writes);
    }
  }
  factsByFile.set(root, facts);
  return facts;
}

function firstWrite(writes: readonly SyntaxNode[], body: SyntaxNode) {
  let lo = 0;
  let hi = writes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const write = writes[mid];
    if (write && write.startIndex < body.startIndex) lo = mid + 1;
    else hi = mid;
  }
  const first = writes[lo];
  return first && first.startIndex < body.endIndex ? first.startPosition : undefined;
}

function receiverOwner(type: TypeRef, context: GoExpressionTypeContext) {
  const owner = classOfQualifiedTypeSpelling(
    type,
    context.indexes,
    goQualifiedTypeLookupSpelling,
    {},
    undefined,
  );
  if (owner !== undefined) return owner;
  return findClassBindingInScope(type.declaredAtScope, type.rawName, context.indexes);
}

/** An assignment retains its variable's interface. Its iteration value can
 * refine dispatch only for methods already in the declared method set. */
export function bindGoRangeAssignment(
  name: SyntaxNode,
  element: TypeRef,
  enclosing: string,
  body: SyntaxNode,
  scope: Scope,
  context: GoExpressionTypeContext,
): void {
  const declared = goRangeExpressionType(name, enclosing, context);
  if (!declared) return;
  const value = receiverOwner(element, context);
  if (!value || value.type === 'Interface') return;
  const facts = sourceFacts(context.root);
  const contract = facts.interfaces.get(declared.rawName) ?? receiverOwner(declared, context);
  if (!contract || ('nodeId' in contract && contract.type !== 'Interface')) return;
  const bindings = assignments.get(scope) ?? new Map<string, RangeAssignment>();
  bindings.set(name.text, {
    declared,
    value,
    contract,
    until: firstWrite(facts.writes.get(name.text) ?? [], body),
  });
  assignments.set(scope, bindings);
}

function goRangeAssignmentOwner(
  receiver: TypeRef,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): RangeAssignment | undefined {
  const name = site.explicitReceiver?.name;
  if (!name) return undefined;
  const scope = scopes.scopeTree.getScope(site.inScope);
  const assignment = scope && assignments.get(scope)?.get(name);
  if (!assignment || assignment.declared !== receiver) return undefined;
  const { until } = assignment;
  const { startLine, startCol } = site.atRange;
  if (
    until &&
    (startLine > until.row + 1 || (startLine === until.row + 1 && startCol >= until.column))
  )
    return undefined;
  return assignment;
}

export const goRangeAssignmentMember: NonNullable<
  ScopeResolver['resolveDeclaredReceiverMember']
> = (receiver, name, site, scopes, model) => {
  if (site.kind !== 'call') return;
  const assignment = goRangeAssignmentOwner(receiver, site, scopes);
  if (!assignment) return;
  const { contract, value } = assignment;
  const methods = 'nodeId' in contract ? model.methods.lookupAllByOwner(contract.nodeId, name) : [];
  if ('nodeId' in contract ? methods.length === 0 : !contract.has(name)) {
    return {
      kind: 'inapplicable',
      candidateIds: [],
      detail: 'method outside the declared interface',
    };
  }
  const targets = model.methods.lookupAllByOwner(value.nodeId, name);
  if (methods.length > 1 || targets.length !== 1) return;
  return { kind: 'dispatch', declaration: methods[0], implementation: targets[0] };
};
