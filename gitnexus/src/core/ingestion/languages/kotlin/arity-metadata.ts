import type { SymbolDefinition } from 'gitnexus-shared';
import type { ParameterInfo } from '../../method-types.js';
import { canonicalName, qualifiedKotlinInt } from './identifiers.js';
import { extensionReceiverNode, extensionReceiverType } from './receiver-binding.js';
import { kotlinNominalType } from './nullable-heritage.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { kotlinMethodConfig } from '../../method-extractors/configs/jvm.js';
import {
  declarationParameterTypes,
  memoizeDeclarationFact,
} from '../../method-extractors/declaration-facts.js';

type LambdaTypeResult = string | true | undefined;

/** Both keywords belong to the declaration. A method's fun token is inside its body. */
export function isKotlinFunInterface(node: SyntaxNode): boolean {
  return (
    node.type === 'class_declaration' &&
    node.children.some((child) => child.type === 'interface') &&
    node.children.some((child) => child.type === 'fun')
  );
}

export interface KotlinArityMetadata {
  readonly lambdaTailType?: LambdaTypeResult;
  readonly variadicParameter?: NonNullable<SymbolDefinition['variadicParameter']>;
  readonly parameterNames?: readonly string[];
  readonly requiredParameterNames?: readonly string[];
  readonly parameterCount: number | undefined;
  readonly requiredParameterCount: number | undefined;
  readonly parameterTypes: readonly string[] | undefined;
  readonly declaredParameterTypes?: readonly string[];
}

/** Preserve only the outer type. A function inside a generic argument does
 * not make its container callable. Nullable and grouped types keep the same shape. */
export function kotlinLambdaType(parent: SyntaxNode | undefined): LambdaTypeResult {
  let type = parent;
  while (type) {
    if (type.type === 'function_type') return true;
    if (type.type === 'user_type') {
      return type.namedChildren
        .filter((child) => child.type === 'type_identifier')
        .map((child) => canonicalName(child.text))
        .join('.');
    }
    type = type.namedChildren.find((child) =>
      ['function_type', 'nullable_type', 'parenthesized_type', 'user_type'].includes(child.type),
    );
  }
  return undefined;
}

function finalParameterType(fn: SyntaxNode): LambdaTypeResult {
  const parameters = fn.namedChildren.find((node) => node.type === 'function_value_parameters');
  let last = parameters?.lastNamedChild;
  while (last && last.type !== 'parameter') last = last.previousNamedSibling;
  return kotlinLambdaType(last ?? undefined);
}

function variadicFacts(
  params: readonly Readonly<ParameterInfo>[],
  index: number,
  type: LambdaTypeResult,
) {
  const parameter = { index, name: canonicalName(params[index].name) };
  const tails = params.slice(index + 1);
  const last = tails.at(-1);
  if (!last) return { variadicParameter: parameter };
  const requiredAfter = tails
    .filter((part) => !part.isOptional)
    .map((part) => canonicalName(part.name));
  return {
    variadicParameter: {
      ...parameter,
      ...(requiredAfter.length > 0 && { requiredAfter }),
      trailingLambdaName: type === true ? canonicalName(last.name) : undefined,
    },
  };
}

export type KotlinParameter = Pick<ParameterInfo, 'name' | 'isOptional' | 'isVariadic'>;

/** Record which labels are required when a default or vararg makes a count
 * alone insufficient to check an invocation. */
export function kotlinParameterBinding(params: readonly KotlinParameter[]) {
  const parameterNames =
    params.length && params.every((part) => part.name)
      ? params.map((part) => canonicalName(part.name))
      : undefined;
  const required = params.filter((part) => !part.isOptional && !part.isVariadic);
  const requiredParameterNames =
    parameterNames && required.length > 0 && required.length < params.length
      ? required.map((part) => canonicalName(part.name))
      : undefined;
  return { parameterNames, requiredParameterNames, requiredParameterCount: required.length };
}

// A local Int and kotlin.Int can coexist in one overload set. Use the raw
// JVM fact to keep the same qualified type in structure and scope resolution.
export const kotlinParameters = memoizeDeclarationFact((node) => {
  const params = kotlinMethodConfig.extractParameters(node);
  if (!params.some((p) => p.rawType?.startsWith('kotlin'))) return params;
  return params.map((p) => {
    const type = qualifiedKotlinInt(p.rawType);
    return type ? { ...p, type, rawType: type } : p;
  });
});

export function computeKotlinArityMetadata(fnNode: SyntaxNode): KotlinArityMetadata {
  const params = kotlinParameters(fnNode);
  const variadicIndex = params.findIndex((param) => param.isVariadic);
  const hasVararg = variadicIndex >= 0;
  const lambdaTailType =
    params.length && variadicIndex !== params.length - 1 ? finalParameterType(fnNode) : undefined;
  let parameterTypes = declarationParameterTypes(params);
  if (hasVararg) parameterTypes = [...parameterTypes, 'vararg'];

  // Keep each position: an opaque callback must not erase a nullable nominal sibling.
  const declaredParameterTypes =
    !hasVararg &&
    params.some((p) => p.rawType?.endsWith('?') && kotlinNominalType(p.rawType) !== null) &&
    params.every((p) => p.rawType)
      ? params.map((p) => p.rawType!)
      : undefined;
  return {
    declaredParameterTypes,
    lambdaTailType,
    ...kotlinParameterBinding(params),
    ...(hasVararg ? variadicFacts(params, variadicIndex, lambdaTailType) : {}),
    parameterCount: hasVararg ? undefined : params.length,
    parameterTypes: parameterTypes.length > 0 ? parameterTypes : undefined,
  };
}

/** Extension receivers participate in overload identity without adding an argument. */
export function kotlinExtensionIdSuffix(node: SyntaxNode, arity: number): string | undefined {
  const receiver = extensionReceiverType(node);
  if (!receiver) return;
  const types = computeKotlinArityMetadata(node).parameterTypes;
  const owner = kotlinNominalType(receiver) ?? receiver.trim();
  return `#${arity}${types?.length ? '~' + types.join(',') : ''}~receiver:${owner}`;
}

// Open arity normally leaves a variadic member unsuffixed. Split only
// same-name variadic members of one class, preserving existing unique IDs.
const variadicNames = new WeakMap<SyntaxNode['tree'], Map<number, ReadonlySet<string>>>();

function overloadedVariadicNames(body: SyntaxNode): ReadonlySet<string> {
  let classes = variadicNames.get(body.tree);
  if (!classes) {
    classes = new Map();
    variadicNames.set(body.tree, classes);
  }
  const cached = classes.get(body.id);
  if (cached) return cached;
  const seen = new Set<string>();
  const overloaded = new Set<string>();
  for (const member of body.namedChildren) {
    if (member.type !== 'function_declaration' || extensionReceiverNode(member)) continue;
    const params = kotlinParameters(member);
    if (!params.some((p) => p.isVariadic)) continue;
    const name = kotlinMethodConfig.extractName?.(member);
    if (!name) continue;
    if (seen.has(name)) overloaded.add(name);
    seen.add(name);
  }
  classes.set(body.id, overloaded);
  return overloaded;
}

export function kotlinMethodIdSuffix(node: SyntaxNode, arity: number): string | undefined {
  const extension = kotlinExtensionIdSuffix(node, arity);
  if (extension || node.parent?.type !== 'class_body' || node.type !== 'function_declaration')
    return extension;
  const params = kotlinParameters(node);
  if (!params.some((p) => p.isVariadic)) return;
  const name = kotlinMethodConfig.extractName?.(node);
  if (!name || !overloadedVariadicNames(node.parent).has(name)) return;
  const types = params.map((p) => (p.rawType ?? p.type ?? '?') + (p.isVariadic ? '...' : ''));
  return `#${arity}~${types.join(',')}`;
}
