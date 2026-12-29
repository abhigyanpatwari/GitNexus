import {
  importEdgeFiles,
  type ParsedFile,
  type Range,
  type Scope,
  type SymbolDefinition,
  type TypeBindingTakeover,
  type TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { classOfQualifiedTypeSpelling } from '../../scope-resolution/passes/compound-receiver.js';
import {
  findClassBindingInScope,
  findReceiverTypeBinding,
  isClassLike,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { sourceRangeKey, type SyntaxNode } from '../../utils/ast-helpers.js';
import { unwrapTransparentReceiver } from '../../utils/call-analysis.js';
import { computeGoDeclarationArity, type GoArityMetadata } from './arity-metadata.js';
import { goArityCompatibility } from './arity.js';
import { splitTopLevelGoList } from './generic-type-parameters.js';
import {
  canonicalGoTypeSpelling,
  goQualifiedTypeLookupSpelling,
  normalizeGoReturnType,
} from './interpret.js';
import { isExportedGoName } from './name-fallback-visibility.js';

export interface GoExpressionTypeContext {
  readonly root: SyntaxNode;
  readonly file: ParsedFile;
  readonly indexes: ScopeResolutionIndexes;
  readonly model?: SemanticModel;
  readonly scopeOf: (node: SyntaxNode, kind?: Scope['kind']) => Scope | undefined;
}

function nodeAt(root: SyntaxNode, range: Range): SyntaxNode {
  return root.namedDescendantForPosition(
    { row: range.startLine - 1, column: range.startCol },
    { row: range.endLine - 1, column: range.endCol },
  );
}

function positionOf(node: SyntaxNode) {
  return { startLine: node.startPosition.row + 1, startCol: node.startPosition.column };
}

function declaredType(
  spelling: string | undefined,
  scope: string,
  source: TypeRef['source'] = 'annotation',
): TypeRef | undefined {
  if (!spelling) return undefined;
  const written = canonicalGoTypeSpelling(spelling);
  return {
    rawName: normalizeGoReturnType(written),
    declaredSpelling: written,
    declaredAtScope: scope,
    source,
  };
}

function oneDefinition(definitions: readonly SymbolDefinition[]): SymbolDefinition | undefined {
  const first = definitions[0];
  return first && definitions.every((def) => def.nodeId === first.nodeId) ? first : undefined;
}

// Only an original callable assignment at the chosen declaration's NAME can
// supply its signature. An assignment elsewhere or a variable of the same name
// in another scope has a different destination range.
const aliases = new WeakMap<ParsedFile, ReadonlyMap<string, Range>>();
function callableInitializer(file: ParsedFile, destination: Range): Range | undefined {
  let facts = aliases.get(file);
  if (!facts) {
    const sources = new Map<string, Range>();
    for (const site of file.callableFlowSites ?? []) {
      if (site.kind === 'seed')
        sources.set(sourceRangeKey(site.destination.atRange), site.targetRange);
      if (site.kind === 'copy')
        sources.set(sourceRangeKey(site.destination.atRange), site.source.atRange);
    }
    facts = sources;
    aliases.set(file, facts);
  }
  return facts.get(sourceRangeKey(destination));
}

const signatures = new WeakMap<Scope, ReadonlyMap<string, GoArityMetadata>>();

function resultAtArity(signature: GoArityMetadata | undefined, arity: number | undefined) {
  if (!signature) return undefined;
  if (arity !== undefined && goArityCompatibility(signature, { arity }) === 'incompatible')
    return undefined;
  return signature.returnType;
}

function parameterResult(
  scope: Scope,
  name: string,
  context: GoExpressionTypeContext,
  arity: number | undefined,
): string | undefined {
  if (scope.kind !== 'Function' || scope.filePath !== context.file.filePath) return undefined;
  const cached = signatures.get(scope);
  if (cached) return resultAtArity(cached.get(name), arity);
  const fn = nodeAt(context.root, scope.range);
  const returns = new Map<string, GoArityMetadata>();
  for (const list of [fn.childForFieldName('parameters'), fn.childForFieldName('result')]) {
    for (const param of list?.namedChildren ?? []) {
      const signature = param.childForFieldName('type');
      if (signature?.type !== 'function_type') continue;
      const metadata = computeGoDeclarationArity(signature);
      for (const identifier of param.childrenForFieldName('name'))
        returns.set(identifier.text, metadata);
    }
  }
  signatures.set(scope, returns);
  return resultAtArity(returns.get(name), arity);
}

export interface GoSelectedReturnCall {
  readonly arity: number | undefined;
  readonly indexArgument?: SyntaxNode;
  readonly definition: SymbolDefinition;
  readonly node: SyntaxNode;
  readonly inScope: string;
}

const selectedReturns = new WeakMap<
  TypeRef,
  GoSelectedReturnCall | { readonly definition: SymbolDefinition }
>();

export function goSelectedCallForResult(type: TypeRef): GoSelectedReturnCall | undefined {
  const selected = selectedReturns.get(type);
  return selected && 'node' in selected ? selected : undefined;
}

function definitionType(
  def: SymbolDefinition,
  context: GoExpressionTypeContext,
  invoked: boolean,
): TypeRef | undefined {
  const origin = context.indexes.moduleScopes.get(def.filePath);
  if (origin === undefined) return undefined;
  if (!invoked) return declaredType(def.declaredType, origin);
  const returned = declaredType(def.returnType, origin, 'return-annotation');
  if (returned) selectedReturns.set(returned, { definition: def });
  return returned;
}

function moduleFunctions(
  file: string,
  name: string,
  indexes: ScopeResolutionIndexes,
): SymbolDefinition[] {
  const moduleId = indexes.moduleScopes.get(file);
  if (moduleId === undefined) return [];
  const refs = indexes.scopeTree.getScope(moduleId)?.bindings.get(name) ?? [];
  return refs
    .filter((ref) => ref.origin === 'local' && ref.def.type === 'Function')
    .map((ref) => ref.def);
}

function packageFunction(
  qualifier: SyntaxNode,
  name: string,
  inScope: string,
  context: GoExpressionTypeContext,
): SymbolDefinition | undefined {
  if (qualifier.type !== 'identifier' || !isExportedGoName(name)) return undefined;
  const { indexes } = context;
  const claim = lookupNameClaim(inScope, qualifier.text, indexes, {
    position: positionOf(qualifier),
  });
  const definitions: SymbolDefinition[] = [];
  for (const edge of claim.imports) {
    if (edge.kind !== 'namespace') continue;
    for (const file of importEdgeFiles(edge, indexes.imports)) {
      definitions.push(...moduleFunctions(file, name, indexes));
    }
  }
  return oneDefinition(definitions);
}

// Neither a cyclic alias in incomplete input nor a deeply nested expression
// should exhaust the stack while inferring a type.
const MAX_EXPRESSION_STEPS = 64;

function visitExpression(node: SyntaxNode, seen: Set<number>): boolean {
  if (seen.has(node.id) || seen.size >= MAX_EXPRESSION_STEPS) return false;
  seen.add(node.id);
  return true;
}

function selectorType(
  selector: SyntaxNode,
  inScope: string,
  context: GoExpressionTypeContext,
  invoked: boolean,
  seen: Set<number>,
): TypeRef | undefined {
  const operand = selector.childForFieldName('operand');
  const name = selector.childForFieldName('field')?.text;
  if (!operand || !name) return undefined;
  const receiver = goRangeExpressionType(operand, inScope, context, seen);
  if (!receiver) {
    const target = invoked && packageFunction(operand, name, inScope, context);
    return target ? definitionType(target, context, true) : undefined;
  }
  const qualified = classOfQualifiedTypeSpelling(
    receiver,
    context.indexes,
    goQualifiedTypeLookupSpelling,
    {},
    undefined,
  );
  if (qualified === null) return undefined;
  const owner =
    qualified ??
    findClassBindingInScope(
      receiver.declaredAtScope,
      receiver.rawName.replace(/^\*+/, ''),
      context.indexes,
    );
  if (!owner || !context.model) return undefined;
  const registry = invoked ? context.model.methods : context.model.fields;
  const target = oneDefinition(registry.lookupAllByOwner(owner.nodeId, name));
  return target && definitionType(target, context, invoked);
}

function localCallableType(
  def: SymbolDefinition,
  context: GoExpressionTypeContext,
  seen: Set<number>,
  arity: number | undefined,
): TypeRef | undefined {
  if (def.filePath !== context.file.filePath || !def.nameRange) return undefined;
  const identifier = nodeAt(context.root, def.nameRange);
  const writtenType = identifier.parent?.childForFieldName('type');
  if (writtenType?.type === 'function_type') {
    const scope = context.scopeOf(writtenType);
    return (
      scope && declaredType(resultAtArity(computeGoDeclarationArity(writtenType), arity), scope.id)
    );
  }
  const source = callableInitializer(context.file, def.nameRange);
  if (!source) return undefined;
  const initializer = nodeAt(context.root, source);
  const scope = context.scopeOf(initializer);
  const result = scope && callableType(initializer, scope.id, context, seen, arity);
  return result && { ...result, source: 'assignment-inferred' };
}

function callableType(
  node: SyntaxNode,
  inScope: string,
  context: GoExpressionTypeContext,
  seen: Set<number>,
  arity: number | undefined,
): TypeRef | undefined {
  const fn = unwrapTransparentReceiver(node);
  if (!visitExpression(fn, seen)) return undefined;
  if (fn.type === 'selector_expression') return selectorType(fn, inScope, context, true, seen);
  if (fn.type === 'func_literal' || fn.type === 'function_type')
    return declaredType(resultAtArity(computeGoDeclarationArity(fn), arity), inScope);
  if (fn.type !== 'identifier') return undefined;
  const claim = lookupNameClaim(inScope, fn.text, context.indexes, { position: positionOf(fn) });
  if (!claim.scope) return undefined;
  const result = parameterResult(claim.scope, fn.text, context, arity);
  if (result) return declaredType(result, claim.scope.id, 'parameter-annotation');
  // Go methods and package functions occupy separate namespaces. The module
  // may expose both declarations under one spelling.
  const def = oneDefinition(
    claim.bindings.map((binding) => binding.def).filter((d) => d.type !== 'Method'),
  );
  if (!def) return undefined;
  if (def.type === 'Function' && def.returnType) {
    return resultAtArity(def, arity) === undefined ? undefined : definitionType(def, context, true);
  }
  return localCallableType(def, context, seen, arity);
}

export function goRangeExpressionType(
  node: SyntaxNode,
  inScope: string,
  context: GoExpressionTypeContext,
  seen: Set<number> = new Set(),
): TypeRef | undefined {
  const expr = unwrapTransparentReceiver(node);
  if (!visitExpression(expr, seen)) return undefined;
  if (expr.type === 'identifier')
    return findReceiverTypeBinding(inScope, expr.text, context.indexes, {
      position: positionOf(expr),
    });
  if (expr.type === 'selector_expression') return selectorType(expr, inScope, context, false, seen);
  if (expr.type !== 'call_expression') return undefined;
  return goCallResultType(expr, inScope, context, seen);
}

const INDEXED_COLLECTIONS = new Set(['array_type', 'slice_type', 'map_type']);

function declaredIndexedSignature(node: SyntaxNode, name: string): SyntaxNode | undefined {
  let type = node.childForFieldName('type') ?? node.parent?.childForFieldName('type');
  for (const list of [node.childForFieldName('parameters'), node.childForFieldName('result')]) {
    const parameter = list?.namedChildren.find((p) =>
      p.childrenForFieldName('name').some((id) => id.text === name),
    );
    if (parameter) type = parameter.childForFieldName('type');
  }
  if (!type || !INDEXED_COLLECTIONS.has(type.type)) return undefined;
  const element = type.childForFieldName('element') ?? type.childForFieldName('value');
  return element?.type === 'function_type' ? element : undefined;
}

function indexedValueResult(
  base: SyntaxNode,
  inScope: string,
  context: GoExpressionTypeContext,
  arity: number | undefined,
): TypeRef | undefined {
  if (base.type !== 'identifier') return undefined;
  const binding = findReceiverTypeBinding(inScope, base.text, context.indexes, {
    position: positionOf(base),
  });
  if (
    !binding?.bindingRange ||
    binding.source === 'return-annotation' ||
    context.indexes.scopeTree.getScope(binding.declaredAtScope)?.filePath !== context.file.filePath
  )
    return undefined;
  const signature = declaredIndexedSignature(nodeAt(context.root, binding.bindingRange), base.text);
  if (!signature) return undefined;
  const result = resultAtArity(computeGoDeclarationArity(signature), arity);
  const type = declaredType(result, binding.declaredAtScope, binding.source);
  return type && { ...type, lookupPosition: positionOf(signature) };
}

function possibleIndexType(
  index: SyntaxNode,
  inScope: string,
  context: GoExpressionTypeContext,
): boolean {
  const qualified = index.type === 'selector_expression';
  const name = qualified ? index.childForFieldName('operand') : index;
  if (name?.type !== 'identifier') return false;
  const claim = lookupNameClaim(inScope, name.text, context.indexes, {
    position: positionOf(name),
    purpose: 'value',
  });
  if (qualified) return claim.imports.some((entry) => entry.kind === 'namespace');
  if (claim.status === 'blocked' || claim.claims.some((entry) => entry.purpose === 'value'))
    return false;
  if (claim.bindings.length) return claim.bindings.every(({ def }) => isClassLike(def.type));
  return !claim.typeBinding && !claim.scope?.lexicalNames?.has(name.text);
}

function callArity(call: SyntaxNode): number | undefined {
  const args = call
    .childForFieldName('arguments')
    ?.namedChildren.filter((arg) => arg.type !== 'comment');
  // A single call can supply several positional arguments in Go.
  return args?.length === 1 && args[0]?.type === 'call_expression' ? undefined : args?.length;
}

/** A single identifier between brackets can index a value or instantiate a function.
 * The range pass validates a selected function's signature before using its result. */
export function goRangeProducerType(
  node: SyntaxNode,
  inScope: string,
  context: GoExpressionTypeContext,
): TypeRef | undefined {
  const call = unwrapTransparentReceiver(node);
  const indexed = call.type === 'call_expression' ? call.childForFieldName('function') : undefined;
  if (indexed?.type !== 'index_expression') return goRangeExpressionType(call, inScope, context);
  const base = indexed.childForFieldName('operand');
  const index = indexed.childForFieldName('index');
  if (!base || !index) return undefined;
  const arity = callArity(call);
  const value = indexedValueResult(base, inScope, context, arity);
  if (value) return value;
  if (!possibleIndexType(index, inScope, context)) return undefined;
  const result = callableType(base, inScope, context, new Set(), arity);
  const selected = result && selectedReturns.get(result);
  if (!result || !selected) return undefined;
  selectedReturns.set(result, {
    definition: selected.definition,
    node: call,
    inScope,
    arity,
    indexArgument: index,
  });
  return result;
}

/** The selected callable's result spelling, including every slot of a result list. */
export function goCallResultType(
  call: SyntaxNode,
  inScope: string,
  context: GoExpressionTypeContext,
  seen: Set<number> = new Set(),
): TypeRef | undefined {
  const fn = call.childForFieldName('function');
  if (fn === null) return undefined;
  const arity = callArity(call);
  const result = callableType(fn, inScope, context, seen, arity);
  const selected = result && selectedReturns.get(result);
  if (result && selected)
    selectedReturns.set(result, { definition: selected.definition, node: call, inScope, arity });
  return result;
}

/** A selector can use a function value's result after an explicit invocation. */
function invokedReceiver(node: SyntaxNode): SyntaxNode | undefined {
  const selector = node.type === 'call_expression' ? node.childForFieldName('function') : node;
  if (selector?.type !== 'selector_expression') return undefined;
  const operand = selector.childForFieldName('operand');
  if (operand === null) return undefined;
  const expression = unwrapTransparentReceiver(operand);
  if (expression.type !== 'call_expression') return undefined;
  const fn = expression.childForFieldName('function');
  const callee = fn && unwrapTransparentReceiver(fn);
  return callee?.type === 'identifier' || callee?.type === 'func_literal' ? expression : undefined;
}

function singleValueResult(call: SyntaxNode, scope: Scope, context: GoExpressionTypeContext) {
  const result = goCallResultType(call, scope.id, context);
  if (!result || result.source === 'return-annotation') return undefined;
  const spelling = result.declaredSpelling ?? result.rawName;
  if (spelling.startsWith('(') && splitTopLevelGoList(spelling.slice(1, -1)).length > 1)
    return undefined;
  return result;
}

/** Like an indexed expression, an invoked callback can have a type without
 * a selected target. Constrain that fact to the source occurrence. Another
 * invocation of the same spelling can see a different declaration. */
export function bindGoInvokedReceivers(context: GoExpressionTypeContext): void {
  const occurrences = new Map<Scope, Map<string, TypeBindingTakeover[]>>();
  const seen = new Set<number>();
  for (const site of context.file.referenceSites) {
    const spelling = site.explicitReceiver?.name;
    if (!spelling?.endsWith(')')) continue;
    const call = invokedReceiver(nodeAt(context.root, site.atRange));
    if (!call || seen.has(call.id)) continue;
    seen.add(call.id);
    const scope = context.indexes.scopeTree.getScope(site.inScope);
    if (!scope) continue;
    const type = singleValueResult(call, scope, context);
    if (!type) continue;
    const byName = occurrences.get(scope) ?? new Map<string, TypeBindingTakeover[]>();
    const locations = byName.get(spelling) ?? [];
    locations.push({
      from: site.atRange,
      until: { startLine: call.endPosition.row + 1, startCol: call.endPosition.column },
      declaration: site.atRange,
      type,
    });
    byName.set(spelling, locations);
    occurrences.set(scope, byName);
  }
  for (const [scope, expressions] of occurrences) {
    const writable = scope as { typeBindingTakeovers?: Scope['typeBindingTakeovers'] };
    writable.typeBindingTakeovers = new Map([
      ...(scope.typeBindingTakeovers ?? []),
      ...expressions,
    ]);
  }
}
