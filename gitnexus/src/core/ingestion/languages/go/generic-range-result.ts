import type { SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { unwrapTransparentReceiver } from '../../utils/call-analysis.js';
import { computeGoDeclarationArity, type GoArityMetadata } from './arity-metadata.js';
import { goArityCompatibility } from './arity.js';
import {
  goRangeProducerType,
  goSelectedCallForResult,
  type GoExpressionTypeContext,
  type GoSelectedReturnCall,
} from './expression-types.js';
import { canonicalGoTypeSpelling } from './interpret.js';
import {
  goRangeTypeChild,
  goRangeTypeParameters,
  instantiateGoRangeType,
  rangeTypeApplication,
  rangeTypeAt,
  type GoRangeTemplate,
  type GoRangeType,
} from './instantiated-range.js';

interface ResultTemplate extends GoRangeTemplate {
  readonly arity: GoArityMetadata;
  readonly method: boolean;
}

const GO_CALLABLE_DECLARATIONS = new Set([
  'function_declaration',
  'method_declaration',
  'method_elem',
]);

function selectedDeclaration(def: SymbolDefinition, context: GoExpressionTypeContext) {
  const range = def.nameRange ?? def.declarationRange;
  if (!range) return undefined;
  let node: SyntaxNode | null = context.root.namedDescendantForPosition(
    { row: range.startLine - 1, column: range.startCol },
    { row: range.endLine - 1, column: range.endCol },
  );
  while (node && !GO_CALLABLE_DECLARATIONS.has(node.type)) node = node.parent;
  return node ?? undefined;
}

function singleResult(result: SyntaxNode | null): SyntaxNode | undefined {
  if (!result) return undefined;
  if (result.type !== 'parameter_list') return result;
  const declarations = result.namedChildren.filter(
    (child) => child.type === 'parameter_declaration',
  );
  const slot = declarations[0];
  if (!slot || declarations.length !== 1 || slot.childrenForFieldName('name').length > 1)
    return undefined;
  return slot.childForFieldName('type') ?? undefined;
}

function signatureFor(
  declaration: SyntaxNode,
  methodParameters: (method: SyntaxNode) => readonly string[],
): ResultTemplate | null | undefined {
  const method = declaration.type !== 'function_declaration';
  const typeOwner = declaration.type === 'method_elem' ? declaration.parent?.parent : declaration;
  const parameters =
    declaration.type === 'method_declaration'
      ? methodParameters(declaration)
      : goRangeTypeParameters(typeOwner?.childForFieldName('type_parameters') ?? null);
  if (!parameters.length) return null;
  const underlying = singleResult(declaration.childForFieldName('result'));
  if (!underlying) return undefined;
  return { parameters, underlying, method, arity: computeGoDeclarationArity(declaration) };
}

function argumentType(
  node: SyntaxNode,
  call: GoSelectedReturnCall,
  context: GoExpressionTypeContext,
  origin: TypeRef,
): TypeRef | undefined {
  const expr = unwrapTransparentReceiver(node);
  if (expr.type === 'composite_literal') {
    const type = expr.childForFieldName('type');
    return type ? rangeTypeAt(canonicalGoTypeSpelling(type.text), origin) : undefined;
  }
  return goRangeProducerType(expr, call.inScope, context);
}

function argumentOrigin(call: GoSelectedReturnCall, returned: TypeRef): TypeRef {
  return {
    ...returned,
    declaredAtScope: call.inScope,
    lookupPosition: {
      startLine: call.node.startPosition.row + 1,
      startCol: call.node.startPosition.column,
    },
  };
}

function explicitArguments(signature: ResultTemplate, call: GoSelectedReturnCall, origin: TypeRef) {
  const bounds = new Map<string, TypeRef>();
  const written =
    call.node
      .childForFieldName('type_arguments')
      ?.namedChildren.filter((child) => child.type === 'type_elem')
      .map(goRangeTypeChild) ?? [];
  const entries = call.indexArgument ? [call.indexArgument] : written;
  if (entries.length > signature.parameters.length) return undefined;
  for (const [index, type] of entries.entries()) {
    const name = signature.parameters[index];
    if (!name || !type) return undefined;
    bounds.set(name, rangeTypeAt(canonicalGoTypeSpelling(type.text), origin));
  }
  return bounds;
}

type ArgumentType = (node: SyntaxNode) => TypeRef | undefined;

function receiverArguments(
  signature: ResultTemplate,
  call: GoSelectedReturnCall,
  typeOf: ArgumentType,
) {
  const operand = call.node.childForFieldName('function')?.childForFieldName('operand');
  const owner = operand && typeOf(operand);
  if (!owner) return undefined;
  const actuals = rangeTypeApplication(owner.declaredSpelling ?? owner.rawName).arguments;
  if (actuals?.length !== signature.parameters.length) return undefined;
  const bounds = new Map<string, TypeRef>();
  for (const [index, spelling] of actuals.entries()) {
    const name = signature.parameters[index];
    if (!name) return undefined;
    bounds.set(name, rangeTypeAt(spelling, owner));
  }
  return bounds;
}

function bindArgument(bounds: Map<string, TypeRef>, parameter: string, actual: TypeRef) {
  const existing = bounds.get(parameter);
  if (!existing) {
    bounds.set(parameter, actual);
    return true;
  }
  return (
    existing.declaredAtScope === actual.declaredAtScope &&
    (existing.declaredSpelling ?? existing.rawName) === (actual.declaredSpelling ?? actual.rawName)
  );
}

function inferArguments(
  signature: ResultTemplate,
  call: GoSelectedReturnCall,
  origin: TypeRef,
  typeOf: ArgumentType,
) {
  const bounds = signature.method
    ? receiverArguments(signature, call, typeOf)
    : explicitArguments(signature, call, origin);
  if (!bounds) return undefined;
  const values =
    call.node
      .childForFieldName('arguments')
      ?.namedChildren.filter((child) => child.type !== 'comment') ?? [];
  if (
    call.arity !== undefined &&
    goArityCompatibility(signature.arity, { arity: call.arity }) === 'incompatible'
  )
    return undefined;
  const known = new Set(bounds.keys());
  const formals = new Set(signature.parameters);
  for (const [index, value] of values.entries()) {
    const parameter = signature.arity.parameterTypes?.[index];
    if (!parameter || known.has(parameter) || !formals.has(parameter)) continue;
    const actual = typeOf(value);
    if (actual && !bindArgument(bounds, parameter, actual)) return undefined;
  }
  const result: GoRangeType[] = [];
  for (const name of signature.parameters) {
    const actual = bounds.get(name);
    if (!actual) return undefined;
    result.push(actual);
  }
  return result;
}

/** A result such as Bag[T] belongs to the selected function. Only type arguments
 * from this invocation can instantiate its lexical type parameters. */
export class GoGenericRangeResults {
  private readonly signatures = new WeakMap<SymbolDefinition, ResultTemplate | null>();

  constructor(private readonly methodParameters: (method: SyntaxNode) => readonly string[]) {}

  resolve(
    call: GoSelectedReturnCall,
    returned: GoRangeType,
    current: GoExpressionTypeContext,
    forFile: (file: string) => GoExpressionTypeContext | undefined,
    concrete: (argument: TypeRef) => boolean,
    depth = 0,
  ): GoRangeType | undefined {
    if (depth >= 64) return undefined;
    const def = call.definition;
    let signature = this.signatures.get(def);
    if (signature === undefined) {
      const target = def.filePath === current.file.filePath ? current : forFile(def.filePath);
      const declaration = target && selectedDeclaration(def, target);
      if (!declaration) return undefined;
      signature = signatureFor(declaration, this.methodParameters);
      if (signature === undefined) return undefined;
      this.signatures.set(def, signature);
    }
    if (signature === null)
      return call.indexArgument || call.node.childForFieldName('type_arguments')
        ? undefined
        : returned;
    const origin = argumentOrigin(call, returned);
    const typeOf: ArgumentType = (node) => {
      const type = argumentType(node, call, current, origin);
      if (!type) return undefined;
      const nested = goSelectedCallForResult(type);
      return nested ? this.resolve(nested, type, current, forFile, concrete, depth + 1) : type;
    };
    const argumentsAtCall = inferArguments(signature, call, origin, typeOf);
    if (!argumentsAtCall?.every(concrete)) return undefined;
    return instantiateGoRangeType(signature, argumentsAtCall, returned);
  }
}
