import {
  importEdgeFiles,
  nameClaimsFor,
  typeBindingTakeoverAt,
  type Scope,
  type SourcePosition,
  type TypeRef,
} from 'gitnexus-shared';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { unwrapTransparentReceiver } from '../../utils/call-analysis.js';
import { goArityCompatibility } from './arity.js';
import {
  goCallResultType,
  goRangeExpressionType,
  goSelectedCallForResult,
  type GoExpressionTypeContext,
} from './expression-types.js';
import { splitTopLevelGoList } from './generic-type-parameters.js';
import { rangeTypeAt } from './instantiated-range.js';
import { canonicalGoTypeSpelling, goMapTypeParts, normalizeGoTypeName } from './interpret.js';
import type { GoNamedRangeTypes } from './named-range-types.js';
import { receivedElement } from './select-receive.js';
import type { GoVarInitializers } from './type-binding.js';

const COMMA_OK_EXPRESSIONS = new Set(['index_expression', 'unary_expression']);

function declarationOwnsName(
  spec: SyntaxNode,
  scope: Scope,
  name: SyntaxNode,
  end: SourcePosition,
): boolean {
  if (name.type !== 'identifier' || name.text === '_') return false;
  if (spec.type !== 'short_var_declaration') return true;
  const atEnd = (position?: SourcePosition) =>
    position?.startLine === end.startLine && position.startCol === end.startCol;
  return (
    nameClaimsFor(scope, name.text).some(
      (claim) => claim.kind === 'binding' && atEnd(claim.availableFrom),
    ) || atEnd(typeBindingTakeoverAt(scope, name.text, end)?.from)
  );
}

/** Capture-time factory facts use the callable spelling until its result is known.
 * Retain an unavailable package's qualifier so a local type cannot stand in for its result. */
function externalPackageFactory(
  selector: SyntaxNode,
  scope: Scope,
  context: GoExpressionTypeContext,
): TypeRef | undefined {
  const qualifier = selector.childForFieldName('operand');
  const name = selector.childForFieldName('field');
  if (qualifier?.type !== 'identifier' || !name) return undefined;
  const position = {
    startLine: qualifier.startPosition.row + 1,
    startCol: qualifier.startPosition.column,
  };
  const { imports } = lookupNameClaim(scope.id, qualifier.text, context.indexes, { position });
  if (
    !imports.length ||
    !imports.every(
      (edge) => edge.kind === 'namespace' && !importEdgeFiles(edge, context.indexes.imports).length,
    )
  )
    return undefined;
  return {
    rawName: name.text,
    declaredSpelling: `${qualifier.text}.${name.text}`,
    declaredAtScope: scope.id,
    source: 'constructor-inferred',
  };
}

export interface GoInitializerType extends TypeRef {
  /** The selected method has a result, but its type parameters are still open. */
  readonly openGoResult?: true;
}

function methodResultType(
  value: SyntaxNode,
  scope: Scope,
  context: GoExpressionTypeContext,
  namedTypes: GoNamedRangeTypes,
): GoInitializerType | undefined {
  const callee = value.childForFieldName('function');
  const fn = callee && unwrapTransparentReceiver(callee);
  if (fn?.type !== 'selector_expression') return undefined;
  const result = goCallResultType(value, scope.id, context);
  if (!result) return externalPackageFactory(fn, scope, context);
  const selected = goSelectedCallForResult(result);
  if (
    selected?.arity !== undefined &&
    goArityCompatibility(selected.definition, { arity: selected.arity }) === 'incompatible'
  )
    return undefined;
  const spelling = result.declaredSpelling ?? result.rawName;
  if (spelling.startsWith('(') && splitTopLevelGoList(spelling.slice(1, -1)).length > 1)
    return undefined;
  // Keep a binding even when substitution fails. Otherwise the earlier
  // capture of Make's return annotation can resolve T in the package.
  return namedTypes.instantiateCallResult(result, context) ?? { ...result, openGoResult: true };
}

function mapElement(
  value: SyntaxNode,
  scope: Scope,
  context: GoExpressionTypeContext,
  namedTypes: GoNamedRangeTypes,
): TypeRef | undefined {
  const operand = value.childForFieldName('operand');
  const binding = operand && goRangeExpressionType(operand, scope.id, context);
  if (!binding) return undefined;
  const collection = namedTypes.resolve(
    binding,
    binding.declaredSpelling ?? binding.rawName,
    context,
  );
  if (!collection) return undefined;
  const parts = goMapTypeParts(collection.declaredSpelling ?? collection.rawName);
  if (!parts) return undefined;
  return collection.rangeVariables
    ? (collection.rangeVariables[1] ?? undefined)
    : rangeTypeAt(parts.value, collection);
}

function initializerType(
  value: SyntaxNode,
  scope: Scope,
  context: GoExpressionTypeContext,
  namedTypes: GoNamedRangeTypes,
): TypeRef | undefined {
  switch (value.type) {
    case 'identifier':
      return goRangeExpressionType(value, scope.id, context);
    case 'call_expression':
      return methodResultType(value, scope, context, namedTypes);
    case 'index_expression':
      return mapElement(value, scope, context, namedTypes);
    case 'unary_expression':
      return receivedElement(value, scope, context, namedTypes);
    case 'composite_literal': {
      const written = value.childForFieldName('type')?.text;
      if (!written) return undefined;
      return {
        rawName: normalizeGoTypeName(written),
        declaredSpelling: canonicalGoTypeSpelling(written),
        declaredAtScope: scope.id,
        lookupPosition: {
          startLine: value.startPosition.row + 1,
          startCol: value.startPosition.column,
        },
        source: 'constructor-inferred',
      };
    }
    default:
      return undefined;
  }
}

/** A receiver in a declaration initializer belongs to the enclosing scope until
 * the declaration ends. Evaluate all RHS values before installing the names. */
export function goInitializerValues(
  spec: SyntaxNode,
  values: GoVarInitializers,
  scope: Scope,
  context: GoExpressionTypeContext,
  namedTypes: GoNamedRangeTypes,
): ReadonlyMap<string, TypeRef> {
  const known = new Map<string, TypeRef>();
  if (spec.childForFieldName('type') || scope.kind === 'Module') return known;
  const declaration = syntheticCapture('', spec, '').range;
  const end = { startLine: declaration.endLine, startCol: declaration.endCol };
  const commaOk = values.names.length === 2 && values.values.length === 1;
  if (!commaOk && values.names.length !== values.values.length) return known;
  for (const [index, name] of values.names.entries()) {
    const value = values.values[index];
    if (!value || !declarationOwnsName(spec, scope, name, end)) continue;
    const rhs = unwrapTransparentReceiver(value);
    if (commaOk && !COMMA_OK_EXPRESSIONS.has(rhs.type)) continue;
    const type = initializerType(rhs, scope, context, namedTypes);
    if (type)
      known.set(name.text, { ...type, source: 'assignment-inferred', bindingRange: declaration });
  }
  return known;
}
