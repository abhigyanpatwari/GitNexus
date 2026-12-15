import { containsRange } from '../rename-tree-sitter.js';
import { declarationPosition } from './package-facts.js';
import type { BindingRef, Range, ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { UnqualifiedCallResolution } from '../../scope-resolution/contract/scope-resolver.js';
import { narrowOverloads } from '../../scope-resolution/passes/overload-narrowing.js';
import { isClassLike, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  isKotlinFunInterface,
  kotlinParameterBinding,
  type KotlinParameter,
} from './arity-metadata.js';
import { canonicalName } from './identifiers.js';
import { BASIC_TYPES, kotlinCallRank, kotlinOverloadArguments } from './conversion-rank.js';
import { extensionReceiverNode } from './receiver-binding.js';
import { kotlinMethodConfig } from '../../method-extractors/configs/jvm.js';
import {
  acceptsArgumentNames,
  acceptsSpread,
  suppliesRequiredParameters,
  kotlinArityCompatibility,
} from './arity.js';

type ConstructorArity = {
  readonly min: number;
  readonly invokeAt?: string;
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

function isCompanionInvoke(member: SyntaxNode): boolean {
  if (member.type !== 'function_declaration' || extensionReceiverNode(member)) return false;
  if (canonicalName(kotlinMethodConfig.extractName?.(member) ?? '') !== 'invoke') return false;
  const modifiers = member.namedChildren.find((child) => child.type === 'modifiers');
  return modifiers?.namedChildren.some((modifier) => modifier.text === 'operator') ?? false;
}

function companionArities(body: SyntaxNode | undefined): ConstructorArity[] | undefined {
  const companion = body?.namedChildren.find((child) => child.type === 'companion_object');
  // Inherited or delegated invoke signatures need information from other classes.
  if (companion?.namedChildren.some((child) => child.type === 'delegation_specifier')) return;
  const members = companion?.namedChildren.find((child) => child.type === 'class_body');
  return (members?.namedChildren ?? []).filter(isCompanionInvoke).map((fn) => ({
    ...constructorArity(fn, kotlinMethodConfig.extractParameters?.(fn) ?? []),
    invokeAt: `${fn.startPosition.row + 1}:${fn.startPosition.column}`,
  }));
}

function captureKotlinClassifier(node: SyntaxNode): readonly ConstructorArity[] | undefined {
  if (node.type !== 'class_declaration' || node.parent?.type !== 'source_file' || node.hasError)
    return;
  const body = node.namedChildren.find(
    (child) => child.type === 'class_body' || child.type === 'enum_class_body',
  );
  const companion = companionArities(body);
  if (!companion) return;
  // Enum entries alone can call their constructor. An enum companion can
  // still supply invoke. Annotation classes have callable constructors.
  if (node.children.some((child) => child.type === 'enum')) return companion;
  const modifiers = node.namedChildren.find((child) => child.type === 'modifiers')?.text ?? '';
  if (node.children.some((child) => child.type === 'interface')) {
    if (isKotlinFunInterface(node))
      companion.push({ min: 1, max: 1, names: ['function'], sam: true });
    return companion;
  }
  // Kotlin still selects matching abstract constructors and then diagnoses
  // instantiation. An inapplicable abstract signature permits a lower-tier factory.
  if (/\bsealed\b/u.test(modifiers)) return;
  const primary = node.namedChildren.find((child) => child.type === 'primary_constructor');
  const secondary =
    body?.namedChildren.filter((child) => child.type === 'secondary_constructor') ?? [];
  const arities = secondary.map((ctor) =>
    constructorArity(ctor, kotlinMethodConfig.extractParameters?.(ctor) ?? []),
  );
  if (primary) arities.push(constructorArity(primary, primaryParameters(primary)));
  else if (!secondary.length) arities.push({ min: 0, max: 0, names: [] });
  return arities.concat(companion);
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
  return applicableShapes(def, site, file)?.length === 0;
}

function applicableShapes(def: SymbolDefinition, site: ReferenceSite, file: string) {
  const arity = site.arity;
  if (!isClassLike(def.type) || !def.nameRange || arity === undefined) return;
  const shapes = classifiers.get(def.filePath)?.get(declarationPosition(def.nameRange));
  // Missing metadata leaves construction possible. An ordinary interface
  // with no companion invoke has zero callable shapes, so an imported
  // factory of the same name can still be called.
  if (!shapes?.length) return shapes;
  const outsideClass =
    file !== def.filePath ||
    (def.declarationRange !== undefined && !containsRange(def.declarationRange, site.atRange));
  return shapes.filter(
    (shape) => !(shape.isPrivate && outsideClass) && !excludesConstructorShape(shape, site, arity),
  );
}

function hasScalarArgument(site: ReferenceSite): boolean {
  if (site.singleScalarLiteral) return true;
  const type = site.argumentTypes?.[0];
  return type === 'kotlin.Int' || (!!type && BASIC_TYPES.has(type.replace(/\?$/, '')));
}

function excludesConstructorShape(
  shape: ConstructorArity,
  site: ReferenceSite,
  arity: number,
): boolean {
  const { min, max, names, sam, variadic } = shape;
  return (
    !acceptsArgumentNames(names, site.namedArguments) ||
    (sam === true && hasScalarArgument(site)) ||
    arity - (site.spreadArguments?.count ?? 0) < min ||
    (max !== undefined && (site.spreadArguments !== undefined || arity > max)) ||
    (variadic !== undefined &&
      site.spreadArguments !== undefined &&
      !acceptsSpread(site.spreadArguments, variadic)) ||
    !suppliesRequiredParameters(site, arity, names, shape.requiredNames, variadic?.index)
  );
}

type FileFactories = Map<string, Map<string, BindingRef[]>>;
// Refining arguments replaces the indexes object. Keep fallback factories
// with the same per-workspace map as the other wildcard bindings.
const factories = new WeakMap<ScopeResolutionIndexes['bindingAugmentations'], FileFactories>();

/** Candidates below a classifier are visible only after that call's arguments rule it out. */
export function startKotlinClassifierFactories(indexes: ScopeResolutionIndexes): FileFactories {
  const files: FileFactories = new Map();
  factories.set(indexes.bindingAugmentations, files);
  return files;
}

export function resolveKotlinClassifierFactory(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): UnqualifiedCallResolution | undefined {
  const files = factories.get(scopes.bindingAugmentations);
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
  if (claim.scope?.kind !== 'Module' || !claim.bindings.length) return;
  const invokes = companionCandidates(claim.bindings, site, file, scopes);
  if (!invokes) return;
  if (invokes.length) {
    const selected = selectFactory(invokes, site);
    if (selected.kind === 'resolved') {
      // The written name denotes the classifier, not a rename of invoke.
      return {
        kind: 'implementation',
        definition: selected.definition,
        commonReturnSource: selected.definition,
        candidateIds: claim.bindings.map(({ def }) => def.nodeId),
      };
    }
    if (selected.kind !== 'inapplicable') return selected;
  }
  return selectFactory(
    candidates.map((ref) => ref.def),
    site,
  );
}

// A possible constructor or missing declaration keeps the classifier in
// control. Only proven operator methods compete before package-star factories.
function companionCandidates(
  bindings: readonly BindingRef[],
  site: ReferenceSite,
  file: string,
  scopes: ScopeResolutionIndexes,
) {
  const methods = new Map<string, SymbolDefinition>();
  for (const { def } of bindings) {
    const shapes = applicableShapes(def, site, file);
    if (!shapes || shapes.some((shape) => !shape.invokeAt)) return;
    if (!shapes.length) continue;
    const positions = new Set(shapes.map((shape) => shape.invokeAt));
    for (const id of scopes.qualifiedNames.get(def.qualifiedName + '.invoke')) {
      const method = scopes.defs.get(id);
      if (method?.ownerId !== def.nodeId || !method.declarationRange) continue;
      if (positions.delete(declarationPosition(method.declarationRange))) methods.set(id, method);
    }
    if (positions.size) return;
  }
  return [...methods.values()];
}

function selectFactory(
  candidates: readonly SymbolDefinition[],
  site: ReferenceSite,
): UnqualifiedCallResolution {
  const arity = (def: SymbolDefinition) => kotlinArityCompatibility(def, site);
  const eligible = candidates.filter((def) => arity(def) !== 'incompatible');
  const args = kotlinOverloadArguments(eligible, site);
  const { candidates: narrowed, unresolved } = narrowOverloads(eligible, site.arity, args, {
    providerArity: arity,
    conversionRankFn: kotlinCallRank(site),
    incompatibleConversionsAreFinal: true,
  });
  // An opaque slot cannot decide an overload. Arity alone may already
  // identify a single factory, unless a known conversion rules it out.
  if (unresolved && eligible.length > 1)
    return { kind: 'unknown', candidateIds: narrowed.map((def) => def.nodeId) };
  if (narrowed.length === 1) return { kind: 'resolved', definition: narrowed[0] };
  return {
    kind: narrowed.length ? 'ambiguous' : 'inapplicable',
    candidateIds: (narrowed.length ? narrowed : candidates).map((def) => def.nodeId),
  };
}
