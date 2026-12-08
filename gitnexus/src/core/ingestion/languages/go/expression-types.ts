import {
  importEdgeFiles,
  type ParsedFile,
  type Range,
  type Scope,
  type SymbolDefinition,
  type TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { classOfQualifiedTypeSpelling } from '../../scope-resolution/passes/compound-receiver.js';
import {
  findClassBindingInScope,
  findReceiverTypeBinding,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { sourceRangeKey, type SyntaxNode } from '../../utils/ast-helpers.js';
import { unwrapTransparentReceiver } from '../../utils/call-analysis.js';
import { computeGoDeclarationArity } from './arity-metadata.js';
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

const signatures = new WeakMap<Scope, ReadonlyMap<string, string>>();

function parameterResult(
  scope: Scope,
  name: string,
  context: GoExpressionTypeContext,
): string | undefined {
  if (scope.kind !== 'Function' || scope.filePath !== context.file.filePath) return undefined;
  const cached = signatures.get(scope);
  if (cached) return cached.get(name);
  const fn = nodeAt(context.root, scope.range);
  const returns = new Map<string, string>();
  for (const list of [fn.childForFieldName('parameters'), fn.childForFieldName('result')]) {
    for (const param of list?.namedChildren ?? []) {
      const signature = param.childForFieldName('type');
      if (signature?.type !== 'function_type') continue;
      const result = computeGoDeclarationArity(signature).returnType;
      if (result === undefined) continue;
      for (const identifier of param.childrenForFieldName('name'))
        returns.set(identifier.text, result);
    }
  }
  signatures.set(scope, returns);
  return returns.get(name);
}

function definitionType(
  def: SymbolDefinition,
  context: GoExpressionTypeContext,
  invoked: boolean,
): TypeRef | undefined {
  const origin = context.indexes.moduleScopes.get(def.filePath);
  if (origin === undefined) return undefined;
  return invoked
    ? declaredType(def.returnType, origin, 'return-annotation')
    : declaredType(def.declaredType, origin);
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
): TypeRef | undefined {
  if (def.filePath !== context.file.filePath || !def.nameRange) return undefined;
  const identifier = nodeAt(context.root, def.nameRange);
  const writtenType = identifier.parent?.childForFieldName('type');
  if (writtenType?.type === 'function_type') {
    const scope = context.scopeOf(writtenType);
    return scope && declaredType(computeGoDeclarationArity(writtenType).returnType, scope.id);
  }
  const source = callableInitializer(context.file, def.nameRange);
  if (!source) return undefined;
  const initializer = nodeAt(context.root, source);
  const scope = context.scopeOf(initializer);
  const result = scope && callableType(initializer, scope.id, context, seen);
  return result && { ...result, source: 'assignment-inferred' };
}

function callableType(
  node: SyntaxNode,
  inScope: string,
  context: GoExpressionTypeContext,
  seen: Set<number>,
): TypeRef | undefined {
  const fn = unwrapTransparentReceiver(node);
  if (!visitExpression(fn, seen)) return undefined;
  if (fn.type === 'selector_expression') return selectorType(fn, inScope, context, true, seen);
  if (fn.type === 'func_literal' || fn.type === 'function_type')
    return declaredType(computeGoDeclarationArity(fn).returnType, inScope);
  if (fn.type !== 'identifier') return undefined;
  const claim = lookupNameClaim(inScope, fn.text, context.indexes, { position: positionOf(fn) });
  if (!claim.scope) return undefined;
  const result = parameterResult(claim.scope, fn.text, context);
  if (result) return declaredType(result, claim.scope.id, 'parameter-annotation');
  // Go methods and package functions occupy separate namespaces. The module
  // may expose both declarations under one spelling.
  const def = oneDefinition(
    claim.bindings.map((binding) => binding.def).filter((d) => d.type !== 'Method'),
  );
  if (!def) return undefined;
  if (def.type === 'Function' && def.returnType) return definitionType(def, context, true);
  return localCallableType(def, context, seen);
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

/** The selected callable's result spelling, including every slot of a result list. */
export function goCallResultType(
  call: SyntaxNode,
  inScope: string,
  context: GoExpressionTypeContext,
  seen: Set<number> = new Set(),
): TypeRef | undefined {
  const fn = call.childForFieldName('function');
  return fn === null ? undefined : callableType(fn, inScope, context, seen);
}
