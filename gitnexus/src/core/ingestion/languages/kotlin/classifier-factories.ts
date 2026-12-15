import { containsRange } from '../rename-tree-sitter.js';
import { declarationPosition } from './package-facts.js';
import type { BindingRef, Range, ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { UnqualifiedCallResolution } from '../../scope-resolution/contract/scope-resolver.js';
import { narrowOverloadCandidates } from '../../scope-resolution/passes/overload-narrowing.js';
import { isClassLike, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { kotlinParameterBinding, type KotlinParameter } from './arity-metadata.js';
import { kotlinMethodConfig } from '../../method-extractors/configs/jvm.js';
import {
  acceptsArgumentNames,
  acceptsSpread,
  suppliesRequiredParameters,
  kotlinArityCompatibility,
} from './arity.js';

type ConstructorArity = {
  readonly min: number;
  readonly names?: readonly string[];
  readonly requiredNames?: readonly string[];
  readonly sam?: true;
  readonly isPrivate?: true;
  readonly max?: number;
  readonly variadic?: { readonly index: number; readonly name: string };
};
export type KotlinClassifierEntry = readonly [
  position: string,
  arities: readonly ConstructorArity[],
];
const classifiers = new Map<string, ReadonlyMap<string, readonly ConstructorArity[]>>();

function constructorArity(ctor: SyntaxNode, params: readonly KotlinParameter[]): ConstructorArity {
  const { parameterNames, requiredParameterNames, requiredParameterCount } =
    kotlinParameterBinding(params);
  const index = params.findIndex((param) => param.isVariadic);
  const variadicName = parameterNames?.[index];
  const isPrivate = ctor.namedChildren
    .find((child) => child.type === 'modifiers')
    ?.namedChildren.some(
      (modifier) => modifier.type === 'visibility_modifier' && modifier.text === 'private',
    );
  return {
    ...(isPrivate && { isPrivate: true }),
    names: params.length ? parameterNames : [],
    requiredNames: requiredParameterNames,
    ...(variadicName && { variadic: { index, name: variadicName } }),
    min: requiredParameterCount,
    max: index >= 0 ? undefined : params.length,
  };
}

function primaryParameters(primary: SyntaxNode): KotlinParameter[] {
  return primary.namedChildren
    .filter((child) => child.type === 'class_parameter')
    .map((param) => ({
      name: param.namedChildren.find((child) => child.type === 'simple_identifier')?.text ?? '',
      isOptional: param.children.some((child) => child.type === '='),
      isVariadic: param.namedChildren.some(
        (child) =>
          child.type === 'modifiers' &&
          child.namedChildren.some((modifier) => modifier.text === 'vararg'),
      ),
    }));
}

function captureKotlinClassifier(node: SyntaxNode): readonly ConstructorArity[] | undefined {
  if (node.type !== 'class_declaration' || node.parent?.type !== 'source_file' || node.hasError)
    return;
  const body = node.namedChildren.find((child) => child.type === 'class_body');
  // An object's invoke or a SAM constructor can make a classifier callable.
  // A companion can also inherit an invoke overload that its source does not declare.
  if (body?.namedChildren.some((child) => child.type === 'companion_object')) return;
  const modifiers = node.namedChildren.find((child) => child.type === 'modifiers')?.text ?? '';
  // The grammar exposes the declaration's `fun` keyword as a direct unnamed
  // child; the interface method itself remains nested inside class_body.
  if (node.children.some((child) => child.type === 'interface')) {
    return node.children.some((child) => child.type === 'fun')
      ? [{ min: 1, max: 1, names: ['function'], sam: true }]
      : [];
  }
  // Kotlin still selects matching abstract constructors and then diagnoses
  // instantiation. An inapplicable abstract signature permits a lower-tier factory.
  if (/\b(?:sealed|annotation|enum)\b/u.test(modifiers)) return;
  const primary = node.namedChildren.find((child) => child.type === 'primary_constructor');
  const secondary =
    body?.namedChildren.filter((child) => child.type === 'secondary_constructor') ?? [];
  const arities = secondary.map((ctor) =>
    constructorArity(ctor, kotlinMethodConfig.extractParameters?.(ctor) ?? []),
  );
  if (primary) arities.push(constructorArity(primary, primaryParameters(primary)));
  else if (!secondary.length) arities.push({ min: 0, max: 0, names: [] });
  return arities;
}

export function collectKotlinClassifier(
  entries: KotlinClassifierEntry[],
  node: SyntaxNode | undefined,
  range: Range | undefined,
): void {
  if (!node || !range) return;
  const arities = captureKotlinClassifier(node);
  if (arities !== undefined) entries.push([declarationPosition(range), arities]);
}

export function setKotlinClassifierEntries(
  file: string,
  entries: readonly KotlinClassifierEntry[],
): void {
  if (entries.length) classifiers.set(file, new Map(entries));
  else classifiers.delete(file);
}

export function getKotlinClassifierEntries(file: string): KotlinClassifierEntry[] {
  return [...(classifiers.get(file) ?? [])];
}

export function clearKotlinClassifierEntries(): void {
  classifiers.clear();
}

export function excludesCall(def: SymbolDefinition, site: ReferenceSite, file: string): boolean {
  const arity = site.arity;
  if (!isClassLike(def.type) || !def.nameRange || arity === undefined) return false;
  const shapes = classifiers.get(def.filePath)?.get(declarationPosition(def.nameRange));
  const outsideClass =
    file !== def.filePath ||
    (def.declarationRange !== undefined && !containsRange(def.declarationRange, site.atRange));
  return (
    shapes?.every(
      (shape) => (shape.isPrivate && outsideClass) || excludesConstructorShape(shape, site, arity),
    ) ?? false
  );
}

function excludesConstructorShape(
  shape: ConstructorArity,
  site: ReferenceSite,
  arity: number,
): boolean {
  const { min, max, names, sam, variadic } = shape;
  return (
    !acceptsArgumentNames(names, site.namedArguments) ||
    (sam === true && site.singleScalarLiteral === true) ||
    arity - (site.spreadArguments?.count ?? 0) < min ||
    (max !== undefined && (site.spreadArguments !== undefined || arity > max)) ||
    (variadic !== undefined &&
      site.spreadArguments !== undefined &&
      !acceptsSpread(site.spreadArguments, variadic)) ||
    !suppliesRequiredParameters(site, arity, names, shape.requiredNames, variadic?.index)
  );
}

type FileFactories = Map<string, Map<string, BindingRef[]>>;
const factories = new WeakMap<ScopeResolutionIndexes, FileFactories>();

/** Candidates below a classifier are visible only after that call's arguments rule it out. */
export function startKotlinClassifierFactories(indexes: ScopeResolutionIndexes): FileFactories {
  const files: FileFactories = new Map();
  factories.set(indexes, files);
  return files;
}

export function resolveKotlinClassifierFactory(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): UnqualifiedCallResolution | undefined {
  const files = factories.get(scopes);
  if (!files?.size) return;
  const file = scopes.scopeTree.getScope(site.inScope)?.filePath;
  if (file === undefined) return;
  const candidates = files.get(file)?.get(site.name);
  if (!candidates?.length) return;
  const claim = lookupNameClaim(site.inScope, site.name, scopes, {
    position: site.atRange,
    purpose: 'value',
    callee: true,
  });
  if (
    claim.scope?.kind !== 'Module' ||
    !claim.bindings.length ||
    !claim.bindings.every((ref) => excludesCall(ref.def, site, file))
  )
    return;
  const arity = (def: SymbolDefinition) => kotlinArityCompatibility(def, site);
  const eligible = candidates.map((ref) => ref.def).filter((def) => arity(def) !== 'incompatible');
  const narrowed = narrowOverloadCandidates(eligible, site.arity, site.argumentTypes, {
    providerArity: arity,
  });
  if (narrowed.length === 1) return { kind: 'resolved', definition: narrowed[0] };
  return {
    kind: narrowed.length ? 'ambiguous' : 'inapplicable',
    candidateIds: (narrowed.length ? narrowed : candidates.map((ref) => ref.def)).map(
      (def) => def.nodeId,
    ),
  };
}
