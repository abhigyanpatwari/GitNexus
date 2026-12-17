import { containsRange } from '../rename-tree-sitter.js';
import { declarationPosition } from './package-facts.js';
import {
  makeScopeId,
  type BindingRef,
  type Range,
  type ReferenceSite,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { UnqualifiedCallResolution } from '../../scope-resolution/contract/scope-resolver.js';
import { narrowOverloads } from '../../scope-resolution/passes/overload-narrowing.js';
import {
  findClassBindingInScope,
  isClassLike,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { typeChild } from './argument-types.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  isKotlinFunInterface,
  kotlinParameterBinding,
  kotlinParameters,
  type KotlinParameter,
} from './arity-metadata.js';
import { canonicalName } from './identifiers.js';
import {
  BASIC_TYPES,
  isKotlinLambda,
  kotlinCallParameterTypes,
  kotlinCallRank,
  kotlinNamedArgumentTypes,
  kotlinOverloadArguments,
  kotlinParameterRank,
} from './conversion-rank.js';
import { nonCallableTypes } from './lambda-types.js';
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
  readonly parameterTypes?: readonly string[];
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
  /** true for a root, names for nominal bases, absent for unknown/function types. */
  nominalBases?: true | readonly string[],
];
const classifiers = new Map<string, ReadonlyMap<string, KotlinClassifierEntry>>();

function constructorArity(
  ctor: SyntaxNode,
  params: readonly (KotlinParameter & { rawType?: string | null })[],
  compareTypes = false,
): ConstructorArity {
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
    ...(compareTypes && params.length && { parameterTypes: params.map((p) => p.rawType ?? '') }),
    names: params.length ? parameterNames : [],
    requiredNames: requiredParameterNames,
    ...(variadicName && { variadic: { index, name: variadicName } }),
    min: requiredParameterCount,
    max: index >= 0 ? undefined : params.length,
  };
}

function primaryParameters(primary: SyntaxNode, compareTypes: boolean) {
  return primary.namedChildren
    .filter((child) => child.type === 'class_parameter')
    .map((param) => ({
      name: param.namedChildren.find((child) => child.type === 'simple_identifier')?.text ?? '',
      rawType: compareTypes ? typeChild(param)?.text : undefined,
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

export function kotlinCompanionReturnType(fn: SyntaxNode) {
  if (fn.parent?.parent?.type === 'companion_object' && isCompanionInvoke(fn))
    return kotlinMethodConfig.extractReturnType?.(fn);
}

/** Explicit return annotation on a function declaration, when present. */
export function kotlinDeclaredReturnType(fn: SyntaxNode): string | undefined {
  return kotlinCompanionReturnType(fn) ?? kotlinMethodConfig.extractReturnType?.(fn);
}

function companionArities(body: SyntaxNode | undefined): ConstructorArity[] | undefined {
  const companion = body?.namedChildren.find((child) => child.type === 'companion_object');
  // Inherited or delegated invoke signatures need information from other classes.
  if (companion?.namedChildren.some((child) => child.type === 'delegation_specifier')) return;
  const members = companion?.namedChildren.find((child) => child.type === 'class_body');
  return (members?.namedChildren ?? []).filter(isCompanionInvoke).map((fn) => ({
    ...constructorArity(fn, kotlinParameters(fn), true),
    invokeAt: `${fn.startPosition.row + 1}:${fn.startPosition.column}`,
  }));
}

function captureKotlinClassifier(node: SyntaxNode): readonly ConstructorArity[] | undefined {
  const nested = node.parent?.type === 'class_body';
  if (
    node.type !== 'class_declaration' ||
    (!nested && node.parent?.type !== 'source_file') ||
    node.hasError
  )
    return;
  const body = node.namedChildren.find(
    (child) => child.type === 'class_body' || child.type === 'enum_class_body',
  );
  const companion = companionArities(body);
  if (!companion) return;
  // Enum entries alone can call their constructor. An enum companion can
  // still supply invoke. Annotation classes have callable constructors.
  if (node.children.some((child) => child.type === 'enum')) return companion;
  if (node.children.some((child) => child.type === 'interface')) {
    if (isKotlinFunInterface(node))
      companion.push({ min: 1, max: 1, names: ['function'], sam: true });
    return companion;
  }
  // A sealed constructor is only available for delegation. Kotlin still
  // selects ordinary abstract constructors before diagnosing instantiation.
  const modifiers = node.namedChildren.find((child) => child.type === 'modifiers');
  if (modifiers?.namedChildren.some((m) => m.type === 'class_modifier' && m.text === 'sealed'))
    return companion;
  const primary = node.namedChildren.find((child) => child.type === 'primary_constructor');
  const secondary =
    body?.namedChildren.filter((child) => child.type === 'secondary_constructor') ?? [];
  // A top-level constructor can share its name with a package function.
  // Nested classifiers only compete here when their companion has invoke.
  const compareTypes = !nested || companion.length > 0;
  const arities = secondary.map((ctor) =>
    constructorArity(ctor, kotlinParameters(ctor), compareTypes),
  );
  if (primary)
    arities.push(constructorArity(primary, primaryParameters(primary, compareTypes), compareTypes));
  else if (!secondary.length) arities.push({ min: 0, max: 0, names: [] });
  return arities.concat(companion);
}

function nominalBases(node: SyntaxNode): true | string[] | undefined {
  const names: string[] = [];
  for (const base of node.namedChildren) {
    if (base.type !== 'delegation_specifier') continue;
    const spec = base.firstNamedChild;
    if (
      spec?.type !== 'user_type' &&
      spec?.type !== 'constructor_invocation' &&
      spec?.type !== 'explicit_delegation'
    )
      return;
    const type = spec?.type === 'user_type' ? spec : spec?.firstNamedChild;
    if (type?.type !== 'user_type') return;
    const parts = type.namedChildren.filter((part) => part.type === 'type_identifier');
    if (parts.length === 0) return;
    names.push(parts.map((part) => canonicalName(part.text)).join('.'));
  }
  return names.length ? names : true;
}

export function collectKotlinClassifier(
  entries: KotlinClassifierEntry[],
  node: SyntaxNode | undefined,
  range: Range | undefined,
): void {
  if (!node || !range) return;
  const arities = captureKotlinClassifier(node);
  if (arities === undefined) return;
  const position = declarationPosition(range);
  const bases = nominalBases(node);
  entries.push(bases ? [position, arities, bases] : [position, arities]);
}

export function setKotlinClassifierEntries(
  file: string,
  entries: readonly KotlinClassifierEntry[],
): void {
  if (entries.length) classifiers.set(file, new Map(entries.map((entry) => [entry[0], entry])));
  else classifiers.delete(file);
}

export function getKotlinClassifierEntries(file: string): KotlinClassifierEntry[] {
  return [...(classifiers.get(file)?.values() ?? [])];
}

export function clearKotlinClassifierEntries(): void {
  classifiers.clear();
}

function classifierEntry(def: SymbolDefinition) {
  return def.nameRange && classifiers.get(def.filePath)?.get(declarationPosition(def.nameRange));
}

export function excludesCall(
  def: SymbolDefinition,
  site: ReferenceSite,
  file: string,
  scopes: ScopeResolutionIndexes,
): boolean {
  return applicableShapes(def, site, file, scopes)?.length === 0;
}

function applicableShapes(
  def: SymbolDefinition,
  site: ReferenceSite,
  file: string,
  scopes: ScopeResolutionIndexes,
) {
  const arity = site.arity;
  if (!isClassLike(def.type) || !def.nameRange || arity === undefined) return;
  const shapes = classifierEntry(def)?.[1];
  // Missing metadata leaves construction possible. An ordinary interface
  // with no companion invoke has zero callable shapes, so an imported
  // factory of the same name can still be called.
  if (!shapes?.length) return shapes;
  const outsideClass =
    file !== def.filePath ||
    (def.declarationRange !== undefined && !containsRange(def.declarationRange, site.atRange));
  return shapes.filter(
    (shape) =>
      !(shape.isPrivate && outsideClass) &&
      !excludesConstructorShape(shape, site, arity) &&
      !(shape.sam && excludesFunctionValue(site, scopes)),
  );
}

// SAM constructors take a function value. Keep unknown aliases, callable
// subclasses, function references and lambdas in the classifier tier.
function excludesFunctionValue(site: ReferenceSite, scopes: ScopeResolutionIndexes): boolean {
  if (hasScalarArgument(site)) return true;
  const name = site.argumentTypes?.[0]?.replace(/\?$/, '');
  if (!name || isKotlinLambda(name)) return false;
  const claim = lookupNameClaim(site.inScope, name, scopes, {
    position: site.atRange,
    purpose: 'type',
  });
  if (claim.status === 'absent') return nonCallableTypes.has(name);
  if (claim.status !== 'resolved' || claim.bindings.length !== 1) return false;
  const { def } = claim.bindings[0];
  return def.type === 'Class' && onlyNominalBases(def, scopes);
}

// A subclass can inherit a function type. Prove every path from its
// declaration, keeping SAMs possible if even one base is unknown.
function onlyNominalBases(root: SymbolDefinition, scopes: ScopeResolutionIndexes): boolean {
  const pending = [root];
  const seen = new Set<string>();
  for (const def of pending) {
    if (seen.has(def.nodeId)) continue;
    seen.add(def.nodeId);
    const bases = classifierEntry(def)?.[2];
    if (!bases || !def.declarationRange) return false;
    if (bases === true) continue;
    const scope = makeScopeId({
      filePath: def.filePath,
      range: def.declarationRange,
      kind: 'Class',
    });
    for (const name of bases) {
      const parent = findClassBindingInScope(scope, name, scopes, undefined, {
        purpose: 'type',
        uniqueQualifiedNameFallback: false,
      });
      if (!parent) return false;
      pending.push(parent);
    }
  }
  return true;
}

function hasScalarArgument(site: ReferenceSite): boolean {
  if (site.singleScalarLiteral) return true;
  const type = site.argumentTypes?.[0];
  return type === 'kotlin.Int' || (!!type && BASIC_TYPES.has(type.replace(/\?$/, '')));
}

function incompatibleConstructorArguments(shape: ConstructorArity, site: ReferenceSite): boolean {
  const { parameterTypes, names, variadic } = shape;
  const named = kotlinNamedArgumentTypes(site);
  const args = site.namedArguments?.length ? named : site.argumentTypes;
  if (!parameterTypes || !names || !args?.length) return false;
  const parameters = kotlinCallParameterTypes(site, args, parameterTypes, names, variadic);
  return args.some(
    (arg, i) => !!arg && !!parameters[i] && kotlinParameterRank(arg, parameters[i]) === Infinity,
  );
}

function excludesConstructorShape(
  shape: ConstructorArity,
  site: ReferenceSite,
  arity: number,
): boolean {
  const { min, max, names, variadic } = shape;
  const lastParameterIndex = (names?.length ?? 0) - 1;
  return (
    !acceptsArgumentNames(names, site.namedArguments) ||
    // A lambda outside parentheses must fill a non-variadic final slot.
    (site.hasTrailingLambda && variadic?.index === lastParameterIndex) ||
    incompatibleConstructorArguments(shape, site) ||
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
  const companion = resolveKotlinCompanionCall(claim.bindings, site, file, scopes);
  if (companion?.kind !== 'inapplicable') return companion;
  return selectFactory(
    candidates.map((ref) => ref.def),
    site,
  );
}

export function resolveKotlinCompanionCall(
  bindings: readonly BindingRef[],
  site: ReferenceSite,
  file: string,
  scopes: ScopeResolutionIndexes,
): UnqualifiedCallResolution | undefined {
  const invokes = companionCandidates(bindings, site, file, scopes);
  if (!invokes) return;
  if (!invokes.length)
    return { kind: 'inapplicable', candidateIds: bindings.map(({ def }) => def.nodeId) };
  const selected = selectFactory(invokes, site);
  if (selected.kind !== 'resolved') return selected;
  // The written name denotes the classifier, even when invoke runs.
  return {
    kind: 'implementation',
    definition: selected.definition,
    commonReturnSource: selected.definition,
    candidateIds: bindings.map(({ def }) => def.nodeId),
  };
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
    const shapes = applicableShapes(def, site, file, scopes);
    if (!shapes || shapes.some((shape) => !shape.invokeAt)) return;
    if (!shapes.length) continue;
    const matches = companionMethods(def, shapes, scopes);
    if (!matches) return;
    for (const method of matches) methods.set(method.nodeId, method);
  }
  return [...methods.values()];
}

function companionMethods(
  def: SymbolDefinition,
  shapes: readonly ConstructorArity[],
  scopes: ScopeResolutionIndexes,
) {
  const positions = new Set(shapes.map((shape) => shape.invokeAt));
  const methods: SymbolDefinition[] = [];
  for (const id of scopes.qualifiedNames.get(def.qualifiedName + '.invoke')) {
    const method = scopes.defs.get(id);
    if (method?.ownerId !== def.nodeId || !method.declarationRange) continue;
    if (positions.delete(declarationPosition(method.declarationRange))) methods.push(method);
  }
  if (!positions.size) return methods;
}

// A nested class may be called through an operator on its companion.
// The chosen method's return type belongs to its declaration scope.
export function kotlinNestedResult(
  def: SymbolDefinition,
  call: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  const file = scopes.scopeTree.getScope(call.inScope)?.filePath;
  if (!file) return;
  const shapes = applicableShapes(def, call, file, scopes);
  if (!shapes?.length) return;
  if (shapes.some((shape) => !shape.invokeAt)) return def;
  const methods = companionMethods(def, shapes, scopes);
  if (!methods?.length) return;
  const choice = selectFactory(methods, call);
  if (choice.kind !== 'resolved') return;
  const { filePath, declarationRange: range } = choice.definition;
  if (!range) return;
  const result = choice.definition.returnType;
  if (!result) return;
  const scope = makeScopeId({ filePath, range, kind: 'Function' });
  return findClassBindingInScope(scope, result, scopes, undefined, {
    purpose: 'type',
    uniqueQualifiedNameFallback: false,
  });
}

export function selectFactory(
  candidates: readonly SymbolDefinition[],
  site: ReferenceSite,
): UnqualifiedCallResolution {
  const arity = (def: SymbolDefinition) => kotlinArityCompatibility(def, site);
  const eligible = candidates.filter((def) => arity(def) !== 'incompatible');
  const named = kotlinNamedArgumentTypes(site);
  const args = kotlinOverloadArguments(eligible, site, named);
  const { candidates: narrowed, unresolved } = narrowOverloads(eligible, site.arity, args, {
    providerArity: arity,
    conversionRankFn: kotlinCallRank(site, named !== undefined),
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
