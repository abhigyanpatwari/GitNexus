import { declarationPosition } from './package-facts.js';
import type { BindingRef, Range, ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { narrowOverloadCandidates } from '../../scope-resolution/passes/overload-narrowing.js';
import { isClassLike, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalName } from './identifiers.js';
import { computeKotlinArityMetadata } from './arity-metadata.js';
import { acceptsArgumentNames, acceptsSpread, kotlinArityCompatibility } from './arity.js';

type ConstructorArity = {
  readonly min: number;
  readonly names?: readonly string[];
  readonly sam?: true;
  readonly max?: number;
  readonly variadic?: { readonly index: number; readonly name: string };
};
export type KotlinClassifierEntry = readonly [
  position: string,
  arities: readonly ConstructorArity[],
];
const classifiers = new Map<string, ReadonlyMap<string, readonly ConstructorArity[]>>();

function primaryArity(primary: SyntaxNode): ConstructorArity {
  const params = primary.namedChildren.filter((child) => child.type === 'class_parameter');
  const variadic = (p: SyntaxNode) =>
    p.namedChildren.some(
      (child) =>
        child.type === 'modifiers' &&
        child.namedChildren.some((modifier) => modifier.text === 'vararg'),
    );
  const index = params.findIndex(variadic);
  const names = params.flatMap((param) => {
    const name = param.namedChildren.find((child) => child.type === 'simple_identifier');
    return name ? [canonicalName(name.text)] : [];
  });
  const variadicName = names.length === params.length ? names[index] : undefined;
  return {
    ...(names.length === params.length && { names }),
    ...(variadicName && { variadic: { index, name: variadicName } }),
    min: params.filter(
      (param, i) => i !== index && !param.children.some((child) => child.type === '='),
    ).length,
    max: index >= 0 ? undefined : params.length,
  };
}

function captureKotlinClassifier(node: SyntaxNode): readonly ConstructorArity[] | undefined {
  if (node.type !== 'class_declaration' || node.parent?.type !== 'source_file' || node.hasError)
    return;
  const body = node.namedChildren.find((child) => child.type === 'class_body');
  // An object's invoke or a SAM constructor can make a classifier callable.
  // A companion can also inherit an invoke overload that its source does not declare.
  if (body?.namedChildren.some((child) => child.type === 'companion_object')) return;
  const modifiers = node.namedChildren.find((child) => child.type === 'modifiers')?.text ?? '';
  if (node.children.some((child) => child.type === 'interface')) {
    return node.children.some((child) => child.type === 'fun')
      ? [{ min: 1, max: 1, names: ['function'], sam: true }]
      : [];
  }
  if (/\b(?:abstract|sealed|annotation|enum)\b/u.test(modifiers)) return;
  const primary = node.namedChildren.find((child) => child.type === 'primary_constructor');
  const secondary =
    body?.namedChildren.filter((child) => child.type === 'secondary_constructor') ?? [];
  const arities: ConstructorArity[] = secondary.map((ctor) => {
    const facts = computeKotlinArityMetadata(ctor);
    return {
      min: facts.requiredParameterCount ?? 0,
      max: facts.parameterCount,
      names: facts.parameterNames ?? [],
      variadic: facts.variadicParameter,
    };
  });
  if (primary) arities.push(primaryArity(primary));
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

function excludesCall(def: SymbolDefinition, site: ReferenceSite): boolean {
  const arity = site.arity;
  if (!isClassLike(def.type) || !def.nameRange || arity === undefined) return false;
  const shapes = classifiers.get(def.filePath)?.get(declarationPosition(def.nameRange));
  return (
    shapes?.every(
      ({ min, max, names, sam, variadic }) =>
        !acceptsArgumentNames(names, site.namedArguments) ||
        (sam === true && site.singleScalarLiteral === true) ||
        arity - (site.spreadArguments?.count ?? 0) < min ||
        (max !== undefined && (site.spreadArguments !== undefined || arity > max)) ||
        (variadic !== undefined &&
          site.spreadArguments !== undefined &&
          !acceptsSpread(site.spreadArguments, variadic)),
    ) ?? false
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

export const resolveKotlinClassifierFactory: ScopeResolver['resolveUnqualifiedCall'] = (
  site,
  scopes,
) => {
  const files = factories.get(scopes);
  if (!files?.size) return;
  const file = scopes.scopeTree.getScope(site.inScope)?.filePath;
  const candidates = file === undefined ? undefined : files.get(file)?.get(site.name);
  if (!candidates?.length) return;
  const claim = lookupNameClaim(site.inScope, site.name, scopes, {
    position: site.atRange,
    purpose: 'value',
    callee: true,
  });
  if (
    claim.scope?.kind !== 'Module' ||
    !claim.bindings.length ||
    !claim.bindings.every((ref) => excludesCall(ref.def, site))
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
};
