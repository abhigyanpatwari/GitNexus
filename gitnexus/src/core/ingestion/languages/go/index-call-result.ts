import {
  buildPositionIndex,
  makeScopeId,
  type Capture,
  type MixedChainStep,
  type ParsedFile,
  type SymbolDefinition,
  type TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { decodeReceiverChain, encodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { goContainerElement, REJECTED_GO_CALL } from './index-container.js';
import { indexAccessRoute } from '../../scope-resolution/passes/index-access.js';
import { findReceiverTypeBinding } from '../../scope-resolution/scope/walkers.js';
import { normalizeGoReturnType } from './interpret.js';
import { goArityCompatibility } from './arity.js';
import { goIndexOperand } from './index-operand.js';
import { selectGoName } from './index-scalar.js';

const CALL_BASE = '$call:';

/** An element copied into a local variable has an address, even when read
 * from a map. Preserve the element's declaration scope and check the actual
 * subscript before binding the new variable. */
export function bindGoIndexCopies(
  file: ParsedFile,
  root: SyntaxNode,
  indexes: ScopeResolutionIndexes,
): void {
  let positions: ReturnType<typeof buildPositionIndex> | undefined;
  for (const expr of root.descendantsOfType('index_expression')) {
    const right = expr.parent;
    const decl = right?.parent;
    if (
      right?.type !== 'expression_list' ||
      right.namedChildCount !== 1 ||
      decl?.type !== 'short_var_declaration' ||
      decl.childForFieldName('right')?.id !== right.id
    )
      continue;
    const left = decl.childForFieldName('left');
    const name = left?.firstNamedChild;
    const base = expr.childForFieldName('operand');
    if (
      left?.namedChildCount !== 1 ||
      name?.type !== 'identifier' ||
      name.text === '_' ||
      base?.type !== 'identifier' ||
      name.text === base.text
    )
      continue;
    positions ??= buildPositionIndex(file.scopes);
    const atRange = syntheticCapture('', expr, '').range;
    const inScope = positions.atPosition(file.filePath, atRange.startLine, atRange.startCol);
    if (!inScope) continue;
    const bindings = indexes.scopeTree.getScope(inScope).typeBindings as Map<string, TypeRef>;
    if (bindings.has(name.text)) continue;
    const container = findReceiverTypeBinding(inScope, base.text, indexes, {
      position: atRange,
      purpose: 'value',
    });
    if (!container) continue;
    const via = indexAccessRoute(
      goIndexOperand(expr),
      { inScope, atRange },
      indexes,
      container,
      undefined,
      true,
    );
    const element = goContainerElement(container.declaredSpelling ?? container.rawName, via);
    if (!element) continue;
    bindings.set(name.text, {
      source: 'assignment-inferred',
      rawName: normalizeGoReturnType(element),
      declaredSpelling: element,
      lookupPurpose: 'type',
      declaredAtScope: container.declaredAtScope,
      lookupPosition: container.lookupPosition,
    });
  }
}
type IndexStep = Extract<MixedChainStep, { kind: 'index' }>;
/** Go parses a single-argument generic call like F[T](v) as a type conversion. Only a
 * lexical function declaration can give that syntax its return type. */
function indexedFreeCall(receiver: SyntaxNode): { base: string; steps: IndexStep[] } | undefined {
  let node: SyntaxNode | null = receiver;
  const steps: IndexStep[] = [];
  while (node?.type === 'index_expression') {
    steps.push({ kind: 'index', operand: goIndexOperand(node) });
    node = node.childForFieldName('operand');
  }
  if (!node || !steps.length) return;
  const generic =
    node.type === 'type_conversion_expression' ? node.childForFieldName('type') : undefined;
  let fn = node.childForFieldName('function');
  if (generic?.type === 'generic_type') fn = generic.childForFieldName('type');
  const index = fn?.type === 'index_expression' ? fn.childForFieldName('index') : undefined;
  if (index) fn = fn?.childForFieldName('operand');
  if (fn?.type !== 'identifier' && fn?.type !== 'type_identifier') return;
  const argumentsNode =
    generic?.childForFieldName('type_arguments') ?? node.childForFieldName('type_arguments');
  const args = index
    ? [index.text]
    : (argumentsNode?.namedChildren.filter((child) => !child.isExtra).map((child) => child.text) ??
      []);
  const actual = node
    .childForFieldName('arguments')
    ?.namedChildren.filter((child) => !child.isExtra);
  const arity = node.type === 'type_conversion_expression' ? 1 : actual?.length;
  if (arity === undefined || args.some((arg) => !/^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(arg))) return;
  const at = node.startPosition;
  const base = [
    CALL_BASE + fn.text,
    at.row,
    at.column,
    actual?.at(-1)?.type === 'variadic_argument' ? arity + '...' : arity,
    ...args,
  ].join(':');
  steps.reverse();
  return { base, steps };
}

export function captureGoIndexChain(
  grouped: Record<string, Capture>,
  node: SyntaxNode | undefined,
): void {
  if (
    node?.type === 'index_expression' &&
    Object.keys(grouped).some(
      (tag) =>
        tag.startsWith('@reference.call.') ||
        tag === '@reference.read' ||
        tag === '@reference.write',
    )
  ) {
    const root = indexedFreeCall(node);
    const chain = root && encodeReceiverChain(root.base, root.steps);
    if (chain) {
      grouped['@reference.receiver-chain'] = syntheticCapture(
        '@reference.receiver-chain',
        node,
        chain,
      );
    }
  }
}

/** Scope these expression bindings to their exact source site. A variable or a
 * type with the same name can never supply an unrelated function's return annotation. */
export function bindGoIndexedCalls(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  for (const file of files) {
    for (const site of file.referenceSites) bindGoIndexedCall(site, indexes);
  }
}

function bindGoIndexedCall(
  site: ParsedFile['referenceSites'][number],
  indexes: ScopeResolutionIndexes,
): void {
  if (!site.receiverChain?.includes('|' + CALL_BASE)) return;
  const base = decodeReceiverChain(site.receiverChain)?.baseReceiverName;
  if (!base?.startsWith(CALL_BASE)) return;
  const scope = indexes.scopeTree.getScope(site.inScope);
  if (scope?.typeBindings.has(base) !== false) return;
  const [name, , , arity, ...args] = base.slice(CALL_BASE.length).split(':');
  const selected = selectGoName(
    name,
    { scope: scope.id, position: site.atRange },
    indexes,
    'value',
  );
  if (!selected || selected === 'predeclared') return;
  const def = selected.def;
  const spread = arity.endsWith('...');
  const count = Number(spread ? arity.slice(0, -3) : arity);
  if (def.type !== 'Function' || !def.returnType) return;
  const compatibility = indexedCallArity(def, count, spread);
  if (compatibility === 'incompatible') {
    // All reads, calls and writes of this expression must decline, including
    // the later name-only reference bridge. Unknown signatures remain open.
    (scope.typeBindings as Map<string, TypeRef>).set(base, {
      source: 'return-annotation',
      rawName: REJECTED_GO_CALL,
      declaredAtScope: scope.id,
    });
    return;
  }
  if (compatibility !== 'compatible') return;
  const result = goIndexedReturn(def, def.returnType, args, indexes);
  if (!result) return;
  const { type, substituted, declaredScope } = result;
  const binding: TypeRef = {
    source: 'return-annotation',
    rawName: type,
    declaredSpelling: type,
    declaredAtScope: substituted ? scope.id : declaredScope,
    lookupPosition: substituted ? site.atRange : def.nameRange,
  };
  (scope.typeBindings as Map<string, TypeRef>).set(base, binding);
}

export function indexedCallArity(def: SymbolDefinition, count: number, spread: boolean) {
  if (
    spread &&
    def.parameterTypes !== undefined &&
    (!def.parameterTypes.at(-1)?.startsWith('...') || count !== def.parameterTypes.length)
  ) {
    return 'incompatible';
  }
  return goArityCompatibility(def, { arity: count });
}

function goIndexedReturn(
  def: SymbolDefinition,
  returnType: string,
  args: readonly string[],
  indexes: ScopeResolutionIndexes,
) {
  if (!def.declarationRange) return;
  const declaredScope = makeScopeId({
    filePath: def.filePath,
    range: def.declarationRange,
    kind: 'Function',
  });
  const fn = indexes.scopeTree.getScope(declaredScope);
  if (!fn) return;
  const parameters = Array.from(fn.bindings.entries())
    .filter(([, refs]) => refs.some((ref) => ref.def.type === 'Typedef' && !ref.def.declaredType))
    .map(([key]) => key);
  if (args.length && args.length !== parameters.length) return;
  const refs = new Map(parameters.map((parameter, index) => [parameter, args[index]]));
  const names = returnType.match(/[\p{L}_][\p{L}\p{Nd}_]*/gu) ?? [];
  const substituted = names.some((token) => refs.has(token));
  if (
    substituted &&
    (names.some((token) => refs.has(token) && !refs.get(token)) ||
      !/^[\p{L}\p{N}_\s[\]*]+$/u.test(returnType))
  )
    return;
  const type = substituted
    ? returnType.replace(/[\p{L}_][\p{L}\p{Nd}_]*/gu, (token) => refs.get(token) ?? token)
    : returnType;
  return { type, substituted, declaredScope };
}
