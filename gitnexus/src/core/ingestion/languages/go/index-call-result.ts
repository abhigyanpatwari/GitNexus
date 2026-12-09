import {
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
import { goIndexOperand } from './index-operand.js';
import { selectGoName } from './index-scalar.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';

const CALL_BASE = '$call:';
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
  const fn =
    node.type === 'call_expression'
      ? node.childForFieldName('function')
      : generic?.type === 'generic_type'
        ? generic.childForFieldName('type')
        : undefined;
  if (fn?.type !== 'identifier' && fn?.type !== 'type_identifier') return;
  const argumentsNode =
    generic?.childForFieldName('type_arguments') ?? node.childForFieldName('type_arguments');
  const args =
    argumentsNode?.namedChildren.filter((child) => !child.isExtra).map((child) => child.text) ?? [];
  const arity =
    node.type === 'type_conversion_expression'
      ? 1
      : node.childForFieldName('arguments')?.namedChildren.filter((child) => !child.isExtra).length;
  if (arity === undefined || args.some((arg) => !/^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(arg))) return;
  const at = node.startPosition;
  const base = [CALL_BASE + fn.text, at.row, at.column, arity, ...args].join(':');
  return { base, steps: steps.reverse() };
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
      return;
    }
  }
  synthesizeReceiverChainCapture(grouped, node, undefined, goIndexOperand);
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
  if (!scope || scope.typeBindings.has(base)) return;
  const [name, , , arity, ...args] = base.slice(CALL_BASE.length).split(':');
  const selected = selectGoName(
    name,
    { scope: scope.id, position: site.atRange },
    indexes,
    'value',
  );
  if (!selected || selected === 'predeclared') return;
  const def = selected.def;
  if (
    def.type !== 'Function' ||
    !def.returnType ||
    !def.declarationRange ||
    def.parameterCount !== Number(arity)
  )
    return;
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

function goIndexedReturn(
  def: SymbolDefinition,
  returnType: string,
  args: readonly string[],
  indexes: ScopeResolutionIndexes,
) {
  const declaredScope = makeScopeId({
    filePath: def.filePath,
    range: def.declarationRange!,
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
      !/^[\p{L}\p{N}_\s\[\]*]+$/u.test(returnType))
  )
    return;
  const type = substituted
    ? returnType.replace(/[\p{L}_][\p{L}\p{Nd}_]*/gu, (token) => refs.get(token) ?? token)
    : returnType;
  return { type, substituted, declaredScope };
}
