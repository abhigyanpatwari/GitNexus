/** What the workspace declares under the name of a type, seen from the place that
 * writes the name. A name with several possible meanings stays unknown. */
import type {
  Callsite,
  ConstraintContext,
  ParameterTypeClass,
  ParsedFile,
  ReferenceSite,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  bindsTypeParameter,
  findReceiverTypeBinding,
} from '../../scope-resolution/scope/walkers.js';
import { classifyCppParameterType } from './arity-metadata.js';
import { combineCppCv } from './implicit-object.js';
import { enclosingNamespaces } from './inline-namespaces.js';
import { CPP_FUNDAMENTAL_POINTEE } from './interpret.js';
import { classifyType, type TypeClass } from './type-classifier.js';

interface DeclaredType {
  readonly path: string;
  readonly typeClass: TypeClass;
  /** The type behind an alias, empty for an alias template. */
  readonly target?: string;
  /** Where that type is written. */
  readonly use?: TypeUse;
}

export interface CppKnownType {
  readonly shape: ParameterTypeClass;
  readonly typeClass: TypeClass;
  /** Every spelling of this type has the same shape. */
  readonly isExact: boolean;
  /** Written as std::size_t or similar, whose shape is that of int. */
  readonly isNormalized: boolean;
}

/** Where a type is written: at the call, or where a named argument is declared. */
interface TypeUse {
  readonly scope: ScopeId;
  readonly at?: TypeRef['lookupPosition'];
  readonly spelling?: string;
}

type CppTypeSite = Pick<ReferenceSite, 'inScope' | 'atRange' | 'argumentDetails'>;

/** Ordinary lookup of a type name. Undefined if it finds nothing there. */
type FindType = (
  name: string,
  use: TypeUse,
  scopes: ScopeResolutionIndexes,
) => SymbolDefinition | null | undefined;

let lookup: { scopes: WeakRef<ScopeResolutionIndexes>; find: FindType } | undefined;

/** Overload narrowing passes on the argument types of a call, but not the call. */
const callsByArguments = new WeakMap<readonly ParameterTypeClass[], ReferenceSite>();

const aliasScopes = new WeakMap<SymbolDefinition, ScopeId>();

/** By full path. */
const declaredTypes = new Map<string, DeclaredType[]>();
/** The full paths for each last component. */
const pathsByName = new Map<string, Set<string>>();
/** Whether some other type could be meant by a name, for each name asked. */
const otherTypes = new Map<string, boolean>();
const parameterNames = new Set<string>();
const declaredTraits = new Set<string>();
/** The project's enable_if and enable_if_t by full path. True if a false condition removes
 * the overload. */
const enableIfs = new Map<string, boolean>();
/** The paths of each class enable_if that has a type for every condition. */
const unconditional = new Set<string>();
/** Aliases such as "using decay_t = Box<T>", which only share the name of a standard one. */
const otherTransformations = new Set<string>();

const TRANSFORMATION_ALIAS = /(?:^|\.)((?:decay|type_identity|(?:add|remove)_[a-z_]+)_t)$/;

const isAlias = ({ type }: SymbolDefinition) => type === 'Typedef' || type === 'TypeAlias';

function declaredType(def: SymbolDefinition): DeclaredType | undefined {
  const path = [def.namespacePrefix, def.qualifiedName]
    .filter(Boolean)
    .join('.')
    .replaceAll('.', '::');
  switch (def.type) {
    case 'Class':
    case 'Struct':
      return { path, typeClass: 'class' };
    case 'Enum':
      return { path, typeClass: 'enum' };
    case 'Union':
      return { path, typeClass: 'unknown' };
    case 'Typedef':
    case 'TypeAlias': {
      const target = def.typeParameters?.length ? '' : (def.declaredType ?? '');
      const scope = aliasScopes.get(def);
      const use = scope && { scope, at: def.declarationRange };
      return { path, typeClass: 'unknown', target, use };
    }
    default:
      return undefined;
  }
}

/** The classes that have a member "type". */
function classesWithType(files: readonly ParsedFile[]): ReadonlySet<string | undefined> {
  const members = files.flatMap(({ localDefs }) =>
    localDefs.filter(({ qualifiedName = '' }) => /(?:^|\.)enable_if\.type$/.test(qualifiedName)),
  );
  return new Set(members.map(({ ownerId }) => ownerId));
}

/** "using enable_if_t = T" accepts every condition, and so does a class enable_if
 * without a specialization, or with a type for every condition. */
function addEnableIf(def: SymbolDefinition, withType: ReadonlySet<string | undefined>) {
  const { namespacePrefix, qualifiedName = '', declaredType, templateArguments } = def;
  if (!/(?:^|\.)enable_if(?:_t)?$/.test(qualifiedName)) return;
  const path = namespacePrefix ? `${namespacePrefix}.${qualifiedName}` : qualifiedName;
  const before = enableIfs.get(path);
  const isStandard = isAlias(def)
    ? before !== false && /\benable_if/.test(declaredType ?? '')
    : before || !!templateArguments;
  if (!isAlias(def) && !templateArguments && withType.has(def.nodeId)) unconditional.add(path);
  enableIfs.set(path, isStandard && !unconditional.has(path));
}

function addTransformation(def: SymbolDefinition) {
  const { qualifiedName = '', declaredType = '' } = def;
  const name = isAlias(def) && TRANSFORMATION_ALIAS.exec(qualifiedName)?.[1];
  // "using decay_t = typename std::decay<T>::type" has the usual meaning.
  if (name && !/::\s*type$|_t\s*</.test(declaredType)) otherTransformations.add(name);
}

function addDeclaredType(def: SymbolDefinition) {
  const type = declaredType(def);
  if (!type) return;
  const name = type.path.slice(type.path.lastIndexOf(':') + 1);
  // C code often writes typedef struct S {…} S.
  if (type.target === name) return;
  const same = declaredTypes.get(type.path);
  if (same) same.push(type);
  else declaredTypes.set(type.path, [type]);
  pathsByName.set(name, (pathsByName.get(name) ?? new Set()).add(type.path));
}

export function indexCppWorkspaceTypes(files: readonly ParsedFile[]): void {
  declaredTypes.clear();
  pathsByName.clear();
  otherTypes.clear();
  parameterNames.clear();
  declaredTraits.clear();
  enableIfs.clear();
  unconditional.clear();
  otherTransformations.clear();
  lookup = undefined;
  const withType = classesWithType(files);
  for (const { id, ownedDefs } of files.flatMap(({ scopes }) => scopes))
    for (const def of ownedDefs) if (isAlias(def)) aliasScopes.set(def, id);
  for (const def of files.flatMap((file) => file.localDefs)) {
    const trait = /(?:^|\.)(is_\w+?)(?:_v)?$/.exec(def.qualifiedName ?? '')?.[1];
    if (trait) declaredTraits.add(trait);
    for (const { name } of def.typeParameters ?? []) parameterNames.add(name);
    addEnableIf(def, withType);
    addTransformation(def);
    addDeclaredType(def);
  }
}

/** Called once the scopes are complete. */
export function setCppTypeLookup(scopes: ScopeResolutionIndexes, find: FindType): void {
  lookup = { scopes: new WeakRef(scopes), find };
  for (const site of scopes.referenceSites)
    if (site.argumentTypeClasses) callsByArguments.set(site.argumentTypeClasses, site);
}

/** Whether some template of the project has a parameter of that name. */
export function isCppTemplateParameterName(name: string): boolean {
  return parameterNames.has(name);
}

/** Whether the project has its own trait of that name. */
export function cppDeclaresTrait(name: string): boolean {
  return declaredTraits.has(name.replace(/_v$/, ''));
}

/** Whether enable_if or enable_if_t has a meaning of its own in this namespace. */
export function cppRedefinesEnableIf(name: string, namespace = ''): boolean {
  const scopes = namespace.split('.');
  for (let depth = namespace ? scopes.length : 0; depth >= 0; depth--) {
    const isStandard = enableIfs.get([...scopes.slice(0, depth), name].join('.'));
    if (isStandard !== undefined) return !isStandard;
  }
  // A using directive can name the one of any other namespace.
  return [...enableIfs].some(([path, isStandard]) => !isStandard && path.endsWith('.' + name));
}

/** Whether the project gives a name such as decay_t a meaning of its own. */
export function cppRedefinesTransformation(name: string): boolean {
  return otherTransformations.has(name);
}

/** The call behind a constraint check. */
export function cppConstraintSite(
  callsite: Callsite & Partial<ReferenceSite>,
  { argumentTypeClasses }: ConstraintContext,
): CppTypeSite | undefined {
  const { inScope, atRange, argumentDetails } = callsite;
  if (inScope && atRange) return { inScope, atRange, argumentDetails };
  return argumentTypeClasses && callsByArguments.get(argumentTypeClasses);
}

/** The place whose names the type of an argument uses. Undefined if unknown. */
function typeUse(site: CppTypeSite | undefined, argument?: number): TypeUse | undefined {
  const scopes = lookup?.scopes.deref();
  if (!scopes || !site) return;
  const variable = argument === undefined ? undefined : site.argumentDetails?.[argument]?.lookup;
  if (!variable) return { scope: site.inScope, at: site.atRange };
  const position = site.atRange;
  const type = findReceiverTypeBinding(site.inScope, variable.name, scopes, { position });
  if (!type) return;
  const { declaredAtScope: scope, lookupPosition, bindingRange, declaredSpelling, rawName } = type;
  return { scope, at: lookupPosition ?? bindingRange, spelling: declaredSpelling ?? rawName };
}

/** A type of that name that the lookup did not find, e.g. proc::pid_t for pid_t. */
function hasOtherType(name: string): boolean {
  let known = otherTypes.get(name);
  if (known === undefined) {
    const paths = pathsByName.get(name.slice(name.lastIndexOf(':') + 1)) ?? [];
    known = [...paths].some((path) => path === name || path.endsWith('::' + name));
    otherTypes.set(name, known);
  }
  return known;
}

/** The declaration behind a name that is written in a namespace or class. Undefined
 * if it comes from elsewhere, null if it is not certain. */
function findDeclared(written: string, owner: string | undefined): DeclaredType | null | undefined {
  const name = written.replace(/^::/, '');
  const isGlobal = name !== written;
  let outer = isGlobal ? '' : (owner ?? '');
  for (;;) {
    const types = declaredTypes.get(outer ? `${outer}::${name}` : name);
    if (types) {
      const [first, ...others] = types;
      const agrees = ({ typeClass, target }: DeclaredType) =>
        typeClass === first.typeClass && target === first.target;
      return others.every(agrees) ? first : null;
    }
    if (!outer) break;
    outer = outer.slice(0, Math.max(outer.lastIndexOf('::'), 0));
  }
  return !isGlobal && hasOtherType(name) ? null : undefined;
}

/** The declaration of a name at the place that writes it, which can be in the class or
 * namespace `owner`. */
function findAt(
  name: string,
  use: TypeUse | undefined,
  owner?: string,
): DeclaredType | null | undefined {
  const scopes = lookup?.scopes.deref();
  if (!use || !scopes) return findDeclared(name, owner);
  const def = lookup?.find(name, use, scopes);
  if (def) return declaredType(def) ?? null;
  if (def === null) return null;
  const from = owner ?? enclosingNamespaces(scopes, use.scope, 'callable').join('::');
  return findDeclared(name, from);
}

/** Names that no lookup here can settle: a template parameter, and a member of an
 * instance, because a specialization can declare its own Box<int>::Item. */
function isOpenName(name: string, use: TypeUse | undefined): boolean {
  if (name.includes('<')) return true;
  // Only the first name of a path can be a parameter, and ::T never is one.
  const [first] = name.split('::');
  if (!parameterNames.has(first)) return false;
  const scopes = lookup?.scopes.deref();
  return !use || !scopes || bindsTypeParameter(use.scope, first, scopes);
}

// These aliases are integers on every platform.
const STANDARD_INTEGER = /^(?:std::)?(?:s?size|ptrdiff|u?int(?:(?:_fast|_least)?\d+|ptr|max))_t$/;

function standardTypeClass({ base, templateArguments }: ParameterTypeClass): TypeClass {
  if (base === 'string') return 'class';
  // std::conditional_t<…> and the other alias templates can name any type.
  if (templateArguments?.length)
    return base.startsWith('std::') && !base.endsWith('_t') ? 'class' : 'unknown';
  if (STANDARD_INTEGER.test(base)) return 'integral';
  if (base !== 'null' && !CPP_FUNDAMENTAL_POINTEE.test(base)) return 'unknown';
  if (/float|double/.test(base)) return 'floating';
  const named = classifyType(base);
  return named === 'class' ? 'integral' : named;
}

/** The shape of a written type. A reference to a pointer is a reference here. */
export function writtenCppShape(type: string): ParameterTypeClass {
  const shape = classifyCppParameterType(type, undefined, type);
  return { ...shape, indirection: shape.referenceKind ?? shape.indirection };
}

/** The shape of std::size_t is that of int, although the types differ. */
export function isCppNormalizedType(type: string): boolean {
  return /\w_t\b/.test(type);
}

const isReference = ({ indirection }: ParameterTypeClass) => indirection.endsWith('-ref');

/** Put the type behind an alias in the place of its name. */
function replaceAlias(shape: ParameterTypeClass, target: string): ParameterTypeClass | undefined {
  // Arrays, functions, constant pointers and pointers to members have no shape of their own.
  const isFunctionPointer = /^[^()]*\(\s*\*\s*\)\s*\([^()]*\)$/.test(target);
  if (!target || (!isFunctionPointer && /[[(]|::\s*\*|\*\s*(?:const|volatile)\b/.test(target)))
    return;
  const type = writtenCppShape(target);
  if (type.indirection === 'unknown' || type.cv === 'unknown' || shape.cv === 'unknown') return;
  if (isReference(type)) {
    if (shape.pointerDepth) return;
    // T& && is T&, and a const on the alias of a reference has no effect.
    const isLvalue = [shape, type].some(({ indirection }) => indirection === 'lvalue-ref');
    return { ...type, indirection: isLvalue ? 'lvalue-ref' : 'rvalue-ref' };
  }
  if (type.pointerDepth) {
    if (shape.pointerDepth) return;
    const indirection = isReference(shape) ? shape.indirection : type.indirection;
    return { ...type, indirection, pointerCv: shape.cv };
  }
  if (shape.pointerDepth && type.cv !== 'none') return;
  return {
    ...shape,
    base: type.base,
    typeIdentity: type.typeIdentity,
    templateArguments: type.templateArguments,
    cv: combineCppCv(type.cv, shape.cv),
  };
}

function typeName(shape: ParameterTypeClass): string {
  const spelling = shape.templateArguments ? shape.base : (shape.typeIdentity ?? shape.base);
  return spelling.replace(/^(?:struct|class|union|enum|typename)\s+/, '');
}

/** Find a written name at its use, or the target of an alias at the alias. */
function findNamed(name: string, written: TypeUse | undefined, alias: DeclaredType | undefined) {
  const use = alias ? alias.use : written;
  // The target of an alias can name a parameter of the class around the alias.
  if (isOpenName(name, use)) return null;
  const owner = alias?.path.slice(0, Math.max(alias.path.lastIndexOf('::'), 0));
  return findAt(name, use, owner);
}

/** Look through the aliases of a type. Undefined if its name is not certain. The
 * type of a deduced argument is written where that argument is declared. */
export function cppKnownType(
  written: ParameterTypeClass,
  site: CppTypeSite | undefined,
  argument?: number,
): CppKnownType | undefined {
  let shape = written;
  const use = typeUse(site, argument);
  let isNormalized = isCppNormalizedType(use?.spelling ?? '');
  let alias: DeclaredType | undefined;
  // An alias can be declared in terms of itself in broken code.
  for (let hops = 0; hops < 8; hops++) {
    if (shape.base.startsWith('enum:'))
      return { shape, typeClass: 'enum', isExact: false, isNormalized };
    const name = typeName(shape);
    const isBuiltin = CPP_FUNDAMENTAL_POINTEE.test(name);
    const found = isBuiltin ? undefined : findNamed(name, use, alias);
    if (found === null) return;
    if (!found) {
      const isExact = !isNormalized && isBuiltin;
      return { shape, typeClass: standardTypeClass(shape), isExact, isNormalized };
    }
    if (found.target === undefined) {
      const isExact = !shape.templateArguments;
      const known = { ...shape, base: found.path, typeIdentity: found.path };
      return { shape: known, typeClass: found.typeClass, isExact, isNormalized };
    }
    const next = replaceAlias(shape, found.target);
    if (!next) return;
    shape = next;
    alias = found;
    isNormalized ||= isCppNormalizedType(found.target);
  }
}
