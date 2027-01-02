import type {
  ParameterTypeClass,
  ReferenceSite,
  SourcePosition,
  SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { sourceRangeKey, type SyntaxNode } from '../../utils/ast-helpers.js';

type KnownCv = Exclude<ParameterTypeClass['cv'], 'unknown'>;
type Category = NonNullable<ParameterTypeClass['valueCategory']>;

/** A member's trailing cv/ref qualifiers, or the cv and value category of its receiver. */
export interface CppImplicitObject {
  readonly cv: KnownCv;
  readonly category?: Category;
}

export interface CppMethodObject extends CppImplicitObject {
  readonly isConversionFunction?: true;
  readonly conditionalExplicit?: true;
  readonly restrictedAccess?: true;
  /** A trailing requires-clause can remove the member for some arguments. */
  readonly isConstrained?: true;
  readonly isProtected?: true;
  /** Static members can still have an access record, but no implicit object. */
  readonly isStatic?: true;
}

/** The object before an arrow can be a wrapper with its own operator->. A "const auto"
 * variable is const. The result of a call is const if the function says so, and so is
 * a decltype(auto) variable, which has exactly the type of its initializer. */
export type CppArrowObject = KnownCv | 'result' | 'exact';

export type CppFieldAccess = 'restricted' | 'mutable' | 'independent';

/** Per-file capture ranges survive worker transfer without retaining syntax trees. */
export interface CppImplicitObjectFacts {
  readonly methods: Record<string, CppMethodObject>;
  readonly receivers: Record<string, CppImplicitObject>;
  /** The pointer may be hidden behind a typedef in a different file. */
  arrows?: Record<string, CppArrowObject>;
  /** Only fields whose access or cv rules differ from a public data member. */
  fields?: Record<string, CppFieldAccess>;
  /** Non-public aliases and nested types need an access check at the use. */
  aliases?: Record<string, 'private' | 'protected'>;
}

const factsByFile = new Map<string, CppImplicitObjectFacts>();

export function clearCppImplicitObjects(): void {
  factsByFile.clear();
}

const CV_VALUES: readonly KnownCv[] = ['none', 'const', 'volatile', 'const volatile'];

/** The cv and the category of a captured object have known values. */
export function isCppImplicitObject(object: Partial<CppImplicitObject> | undefined): boolean {
  return (
    !!object &&
    (CV_VALUES as readonly unknown[]).includes(object.cv) &&
    [undefined, 'rvalue', 'lvalue'].includes(object.category)
  );
}

function isObjectTable(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value).every(
    (object) =>
      isCppImplicitObject(object) &&
      (object.isConversionFunction === undefined || object.isConversionFunction === true) &&
      (object.conditionalExplicit === undefined || object.conditionalExplicit === true) &&
      (object.restrictedAccess === undefined || object.restrictedAccess === true) &&
      (object.isConstrained === undefined || object.isConstrained === true) &&
      (object.isProtected === undefined || object.isProtected === true) &&
      (object.isStatic === undefined || object.isStatic === true),
  );
}

function validSiteValues(sites: unknown, allowed: readonly unknown[]): boolean {
  return (
    sites === undefined ||
    (sites !== null &&
      typeof sites === 'object' &&
      !Array.isArray(sites) &&
      Object.values(sites).every((value) => allowed.includes(value)))
  );
}

function validArrowSites(sites: unknown): boolean {
  return validSiteValues(sites, [...CV_VALUES, 'result', 'exact'] satisfies CppArrowObject[]);
}

export function setCppImplicitObjects(file: string, facts?: CppImplicitObjectFacts): void {
  if (
    facts &&
    isObjectTable(facts.methods) &&
    isObjectTable(facts.receivers) &&
    validArrowSites(facts.arrows) &&
    validSiteValues(facts.fields, ['restricted', 'mutable', 'independent']) &&
    validSiteValues(facts.aliases, ['private', 'protected']) &&
    (Object.keys(facts.methods).length ||
      Object.keys(facts.receivers).length ||
      facts.arrows ||
      facts.fields ||
      facts.aliases)
  ) {
    factsByFile.set(file, facts);
  } else {
    factsByFile.delete(file);
  }
}

export function cppImplicitObjectFacts(file: string): CppImplicitObjectFacts | undefined {
  return factsByFile.get(file);
}

export function cppReceiverUsesArrow(file: string, site: ReferenceSite): boolean {
  return factsByFile.get(file)?.arrows?.[sourceRangeKey(site.atRange)] !== undefined;
}

export function cppArrowObject(file: string, site: ReferenceSite): CppArrowObject | undefined {
  return factsByFile.get(file)?.arrows?.[sourceRangeKey(site.atRange)];
}

export function cppFieldAccess(def: SymbolDefinition): CppFieldAccess | undefined {
  if (def.nameRange) return factsByFile.get(def.filePath)?.fields?.[sourceRangeKey(def.nameRange)];
}

export function cppAliasAccess(def: SymbolDefinition) {
  if (!def.ownerId || !def.nameRange) return;
  return factsByFile.get(def.filePath)?.aliases?.[sourceRangeKey(def.nameRange)];
}

export function cppMethodObject(def: SymbolDefinition): CppMethodObject | undefined {
  return (
    def.declarationRange &&
    factsByFile.get(def.filePath)?.methods[sourceRangeKey(def.declarationRange)]
  );
}

// The final subscript and the member lookup share the call's source position.
// Unlike capture facts this depends on template substitution in the current
// workspace, so recompute it on a warm parse instead of serializing it.
const subscriptObjects = new WeakMap<SourcePosition, CppImplicitObject>();

export function recordCppSubscriptObject(at: SourcePosition, object: string): void {
  subscriptObjects.set(at, {
    cv: cvOf(/\bconst\b/u.test(object), /\bvolatile\b/u.test(object)),
    category: 'rvalue',
  });
}

// A type alias may add cv to the object written at a call site. This is
// resolved workspace evidence, so keep it out of the cached parse.
const aliasObjects = new WeakMap<
  ScopeResolutionIndexes,
  WeakMap<SourcePosition, CppImplicitObject>
>();

export function combineCppCv(left: KnownCv, right: KnownCv): KnownCv {
  if (left === right || left === 'none') return right;
  return right === 'none' ? left : 'const volatile';
}

export function recordCppAliasObject(
  scopes: ScopeResolutionIndexes,
  at: SourcePosition,
  object: CppImplicitObject,
): void {
  let objects = aliasObjects.get(scopes);
  if (!objects) {
    objects = new WeakMap();
    aliasObjects.set(scopes, objects);
  }
  objects.set(at, object);
}

export function cppCallObject(
  file: string | undefined,
  site: ReferenceSite,
  scopes?: ScopeResolutionIndexes,
): CppImplicitObject | undefined {
  const subscript = subscriptObjects.get(site.atRange);
  const alias = scopes && aliasObjects.get(scopes)?.get(site.atRange);
  if (subscript && alias) return { ...subscript, cv: combineCppCv(subscript.cv, alias.cv) };
  return (
    subscript ??
    alias ??
    (file === undefined
      ? undefined
      : factsByFile.get(file)?.receivers[sourceRangeKey(site.atRange)])
  );
}

function cvOf(isConst: boolean, isVolatile: boolean): KnownCv {
  if (isConst && isVolatile) return 'const volatile';
  if (isConst) return 'const';
  return isVolatile ? 'volatile' : 'none';
}

function refQualifierCategory(text: string): Category | undefined {
  if (text === '&') return 'lvalue';
  if (text === '&&') return 'rvalue';
  return undefined;
}

export function cppMethodQualifiers(declarator: SyntaxNode): CppImplicitObject {
  const qualifiers = new Set<string>();
  let category: Category | undefined;
  for (const child of declarator.namedChildren) {
    if (child?.type === 'type_qualifier') {
      qualifiers.add(child.text);
    } else if (child?.type === 'ref_qualifier') {
      category = refQualifierCategory(child.text) ?? category;
    }
  }
  const cv = cvOf(qualifiers.has('const'), qualifiers.has('volatile'));
  return { cv, ...(category && { category }) };
}

/** An ordinary or const-only method already has a graph discriminator. */
export function cppReceiverQualifier(object?: CppImplicitObject): string | undefined {
  if (!object || (!object.category && !object.cv.includes('volatile'))) return undefined;
  return [object.cv, object.category].filter(Boolean).join('-');
}

function includesCv(target: KnownCv, source: KnownCv): boolean {
  return target === source || source === 'none' || target === 'const volatile';
}

export function cppObjectCanBind(
  method: CppMethodObject | undefined,
  receiver: CppImplicitObject | undefined,
): boolean {
  if (!method || method.isStatic || !receiver) return true;
  if (!includesCv(method.cv, receiver.cv)) return false;
  if (!method.category || !receiver.category || method.category === receiver.category) return true;
  // An explicitly lvalue-qualified const member can bind a temporary through const X&. A
  // `const volatile &` member cannot: g++ rejects `Object{}.only()` as discarding qualifiers.
  return method.category === 'lvalue' && method.cv === 'const';
}

/** Check the implicit argument before accepting a winner found from its explicit arguments. */
export function cppObjectNoWorse(
  selected: CppMethodObject | undefined,
  other: CppMethodObject | undefined,
  receiver: CppImplicitObject | undefined,
): boolean {
  if (!selected || !other || selected.isStatic || other.isStatic) return true;
  if (!includesCv(other.cv, selected.cv)) return false;
  return !(
    receiver?.category === 'rvalue' &&
    selected.category === 'lvalue' &&
    other.category === 'rvalue'
  );
}
