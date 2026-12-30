import { typeBindingAt, typeBindingTakeoverAt } from 'gitnexus-shared';
import type {
  CallResultAssignmentSite,
  Scope,
  SourcePosition,
  SymbolDefinition,
  TypeBindingTakeover,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { goCallResultType, type GoExpressionTypeContext } from './expression-types.js';
import { splitTopLevelGoList } from './generic-type-parameters.js';
import { goInitializerValues } from './initializer-values.js';
import type { GoNamedRangeTypes } from './named-range-types.js';
import { canonicalGoTypeSpelling, normalizeGoTypeName } from './interpret.js';
import { goMultiResultCall, goVarInitializers } from './type-binding.js';

// A selected definition can serve many calls, and all slots share its signature.
const resultSlotsByDefinition = new WeakMap<SymbolDefinition, readonly string[]>();
// A function-valued variable's signature can type a result without there being a
// uniquely selected function definition for its invocation.
const lexicalResultSlots = new WeakSet<TypeRef>();
const RESULT_SLOT_ROUTE = /^result:(\d+):(\d+)$/;

function resultSlots(spelling: string): readonly string[] {
  const type = spelling.trim();
  if (!type.startsWith('(') || !type.endsWith(')')) return [];
  return splitTopLevelGoList(type.slice(1, -1));
}

function resultSlotType(spelling: string, scope: TypeRef['declaredAtScope']): TypeRef {
  const written = canonicalGoTypeSpelling(spelling);
  const rawName = normalizeGoTypeName(written);
  return {
    rawName,
    ...(rawName === written ? {} : { declaredSpelling: written }),
    declaredAtScope: scope,
    source: 'assignment-inferred',
  };
}

/** A VarSpec consuming one call must have exactly the declared result count. */
export function goCallResultElementType(
  callee: SymbolDefinition,
  returned: TypeRef,
  route: string,
): TypeRef | undefined {
  const slot = RESULT_SLOT_ROUTE.exec(route);
  if (slot === null) return undefined;
  let types = resultSlotsByDefinition.get(callee);
  if (types === undefined) {
    types = resultSlots(callee.returnType ?? returned.declaredSpelling ?? returned.rawName);
    resultSlotsByDefinition.set(callee, types);
  }
  const type = types[Number(slot[1])];
  if (type === undefined || types.length !== Number(slot[2])) return undefined;
  return resultSlotType(type, returned.declaredAtScope);
}

function bindResultSlot(
  scope: Scope,
  name: string,
  position: SourcePosition,
  binding: TypeRef,
): void {
  const takeover = typeBindingTakeoverAt(scope, name, position);
  if (takeover === undefined) {
    (scope.typeBindings as Map<string, TypeRef>).set(name, binding);
    return;
  }
  // The range variable still owns this name until the VarSpec ends.
  const takeovers = scope.typeBindingTakeovers?.get(name) as TypeBindingTakeover[];
  takeovers[takeovers.indexOf(takeover)] = { ...takeover, type: binding };
}

/** Install lexically known results in source order so a subsequent range can
 * use them. A function-valued parameter can supply the signature even when its
 * target is chosen by its caller. Other call sites use the selected-call join. */
export function bindGoVarResults(
  spec: SyntaxNode,
  context: GoExpressionTypeContext,
  namedTypes: GoNamedRangeTypes,
): void {
  const initializers = goVarInitializers(spec);
  const scope = context.scopeOf(spec);
  if (scope === undefined) return;
  const position = { startLine: spec.endPosition.row + 1, startCol: spec.endPosition.column };
  const call = spec.type === 'var_spec' ? goMultiResultCall(spec, initializers) : undefined;
  if (call === undefined) {
    for (const [name, binding] of goInitializerValues(
      spec,
      initializers,
      scope,
      context,
      namedTypes,
    ))
      bindResultSlot(scope, name, position, binding);
    return;
  }
  const returned = goCallResultType(call, scope.id, context);
  if (returned === undefined) return;
  const slots = resultSlots(returned.declaredSpelling ?? returned.rawName);
  if (slots.length !== initializers.names.length) return;
  const bindingRange = syntheticCapture('', call, '').range;
  for (const [index, name] of initializers.names.entries()) {
    const spelling = slots[index];
    if (name.text === '_' || spelling === undefined) continue;
    const binding = { ...resultSlotType(spelling, returned.declaredAtScope), bindingRange };
    if (returned.source !== 'return-annotation') lexicalResultSlots.add(binding);
    bindResultSlot(scope, name.text, position, binding);
  }
}

/** A scoped signature already determined this particular result. Retain the
 * declared slot of a function-valued local even if no target is selected. */
export function goVarResultNeedsSelection(
  site: CallResultAssignmentSite,
  scopes: ScopeResolutionIndexes,
): boolean {
  const scope = scopes.scopeTree.getScope(site.inScope);
  if (scope === undefined) return true;
  const call = site.callSite;
  const binding = typeBindingAt(scope, site.lhs, {
    startLine: call.endLine,
    startCol: call.endCol,
  });
  if (binding === undefined || !lexicalResultSlots.has(binding)) return true;
  const range = binding.bindingRange;
  return (
    range === undefined ||
    range.startLine !== call.startLine ||
    range.startCol !== call.startCol ||
    range.endLine !== call.endLine ||
    range.endCol !== call.endCol
  );
}
