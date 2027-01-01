import type { NullableConstraints } from './nullable-heritage.js';
import {
  arrayCollections,
  type CollectionType,
  frameworkCollectionMember,
  stringInterfaces,
} from './constructor-collections.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { constructorOperand, type ConstructorTypeContext } from './constructor-conversions.js';
import { selectImportedConstructor, selectLiteralMethod } from './constructor-overload.js';
import { isCsharpNumericType } from './conversion-rank.js';
import {
  declaredValueMembers,
  declaredValueType,
  zeroArgumentOverload,
  frameworkFieldType,
  frameworkGuid,
  type ConstructorArgumentValue,
  type ConstructorValueLookup,
} from './constructor-value-names.js';
import {
  csharpArraySuffix,
  csharpParameterMode,
  csharpTupleElementTypes,
  renderCsharpHeritageType,
} from './heritage-type-shape.js';
import {
  CSHARP_PREDEFINED_TYPE_ALIASES,
  canonicalName,
  csharpSystemKeyword,
  isCsharpNativeInteger,
  isCsharpReservedTypeKeyword,
} from './identifiers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import {
  accessibleDeclaration,
  constructorRefusal,
  nonconstructibleType,
  primaryConstructorVisibility,
  type ConstructorAccess,
} from './constructor-access.js';
import { repoPath, type CsharpConstructorProjects } from './constructor-projects.js';
import type { CsharpResolutionConfig } from './resolution-config.js';
import type { CsharpParsedImport } from './interpret.js';
import type {
  ConstructorCallSite,
  QualifiedConstructorResult,
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import type {
  ParsedFile,
  ReferenceSite,
  ScopeId,
  SourcePosition,
  SymbolDefinition,
} from 'gitnexus-shared';
import { isOverloadableCallable } from '../../utils/callable-labels.js';
import { isClassLike } from '../../scope-resolution/scope/walkers.js';
import { compareCodeUnits } from '../../../../lib/utils.js';
import type { FrameworkSpan } from './variadic-overloads.js';

function isTypeDef(def: SymbolDefinition): boolean {
  return isClassLike(def.type) || def.type === 'Delegate';
}

/** Attach the lexical namespace to each class without changing its qualified-name index key. */
export function populateCsharpNamespacePrefixes(parsed: ParsedFile): void {
  for (const scope of new Set(csharpNameScopes(parsed).values())) {
    if (scope.kind === 'Class' && scope.def && scope.namespace)
      scope.def.namespacePrefix = scope.namespace;
  }
}

// An escaped segment remains part of its qualified name even when it spells an open type parameter.
const qualifiedNames =
  /[_\p{ID_Start}]\p{ID_Continue}*(?:\s*(?:\.|::)\s*@?[_\p{ID_Start}]\p{ID_Continue}*)*/gu;
const nullableQualifiedNames = new RegExp(qualifiedNames.source + String.raw`(?:\s*\?)?`, 'gu');

export function isStableCsharpTypeName(name: string): boolean {
  return /^global\s*::/u.test(name) || isCsharpReservedTypeKeyword(name);
}

// A rooted constructor can still contain a file-local alias. Check both the
// original type and each argument before comparing names across declarations.
function stableType(
  type: string,
  bindings?: ReadonlyMap<string, string | null>,
  shadowed?: ReadonlySet<string>,
): boolean {
  // Check complete type operands instead of guessing what a '?' annotates
  // from its preceding character. Tuple element labels and aliases cannot bind formals.
  return (
    renderCsharpHeritageType(type, (name) => {
      if (isStableCsharpTypeName(name)) return { name };
      const actual = shadowed?.has(name) ? undefined : bindings?.get(name);
      return actual !== undefined && (actual === null || stableType(actual)) ? { name } : undefined;
    }) !== undefined
  );
}

/** In a global-qualified signature, keep every qualified name as one token. */
export function csharpQualifiedHeritageTypePattern(
  type: string,
  bindings: ReadonlyMap<string, string | null>,
  shadowed?: ReadonlySet<string>,
): RegExp | undefined {
  return (type.includes('::') || (type.includes('[') && type.includes('?'))) &&
    stableType(type, bindings, shadowed)
    ? nullableQualifiedNames
    : undefined;
}

/** Labels share C# identifier syntax, but only type operands can name a formal. */
export const csharpTupleTypeOperands: NonNullable<ScopeResolver['heritageTypeOperands']> = (
  type,
  bindings,
  shadowed,
) => {
  if (!type.includes('(')) return undefined;
  const mode = csharpParameterMode.exec(type)?.[0] ?? '';
  const operand = type.slice(mode.length);
  const labels: { start: number; end: number }[] = [];
  const shape = renderCsharpHeritageType(operand, undefined, false, {
    visit(label, offset, length) {
      if (label !== undefined)
        labels.push({ start: mode.length + offset, end: mode.length + offset + length });
    },
  });
  if (!labels.length) return undefined;
  if (!shape) return [];
  if (operand.includes('::') && !stableType(operand, bindings, shadowed)) return [];
  labels.sort((a, b) => a.start - b.start);
  let at = 0;
  return [...type.matchAll(nullableQualifiedNames)].filter((match) => {
    while (at < labels.length && labels[at].end <= match.index) at++;
    return match.index >= mode.length && (at === labels.length || match.index < labels[at].start);
  });
};

export function csharpFrameworkTypeNeedsScope(type: string): boolean {
  if (type.includes('System')) {
    for (const name of type.matchAll(/\bSystem\s*\.\s*(\w+)/gu)) {
      if (
        name[1] === 'ValueTuple' ||
        name[1] === 'Nullable' ||
        csharpSystemKeyword('System.' + name[1])
      )
        return true;
    }
  }
  return false;
}

interface WrittenName {
  readonly alias?: string;
  readonly rooted: boolean;
  readonly path: string;
  readonly argumentsBySegment: ReadonlyMap<number, readonly string[]>;
}

function writtenSegment(segment: string): { name: string; args?: readonly string[] } {
  const open = segment.indexOf('<');
  if (open < 0) return { name: canonicalName(segment) };
  const list = segment.slice(open);
  const args = typeApplicationArguments(list) ?? [];
  // The shared argument splitter omits empty slots. An open or malformed
  // construction cannot match a declaration of a smaller arity.
  const complete =
    args.join(',').replaceAll(/\s/gu, '') === list.slice(1, -1).replaceAll(/\s/gu, '');
  const name = canonicalName(segment.slice(0, open).trimEnd()) + '`' + (complete ? args.length : 0);
  return { name, args };
}

/** Split only on dots outside <...>. Each declaring type has its own arity and arguments. */
function writtenCsharpTypePath(raw: string): WrittenName {
  const name = withoutTypeComments(raw).trim();
  const qualifier = /^(@?[\p{ID_Continue}\\]+)\s*::/u.exec(name);
  const segments: string[] = [];
  const argumentsBySegment = new Map<number, readonly string[]>();
  let start = qualifier?.[0].length ?? 0;
  const appendSegment = (end: number): void => {
    const segment = writtenSegment(name.slice(start, end).trim());
    if (segment.args) argumentsBySegment.set(segments.length, segment.args);
    segments.push(segment.name);
    start = end + 1;
  };
  let depth = 0;
  for (let i = start; i < name.length; i++) {
    const token = name[i];
    if (token === '<') depth++;
    else if (token === '>') depth--;
    else if (token === '.' && depth === 0) appendSegment(i);
  }
  appendSegment(name.length);
  return {
    rooted: qualifier?.[1] === 'global',
    alias: qualifier ? canonicalName(qualifier[1]) : undefined,
    path: segments.join('.'),
    argumentsBySegment,
  };
}

type Directive = CsharpParsedImport;
type Project = string | undefined;
interface Compilation {
  readonly owner: Project;
  readonly types: Map<string, SymbolDefinition[]>;
  readonly namespaces: Set<string>;
  readonly globals: DirectiveSite[];
}
// Only constructed-type evidence consults this reference. Normal source
// lookups continue to return source declarations exclusively.
const listDefinition: SymbolDefinition[] = [];
const frameworkLists: Compilation = {
  owner: undefined,
  types: new Map([['System.Collections.Generic.List`1', listDefinition]]),
  namespaces: new Set(['System', 'System.Collections', 'System.Collections.Generic']),
  globals: [],
};

const readOnlySpanDefinition: SymbolDefinition[] = [];
const spanDefinition: SymbolDefinition[] = [];
const frameworkSpans: Compilation = {
  owner: undefined,
  types: new Map([
    ['System.ReadOnlySpan`1', readOnlySpanDefinition],
    ['System.Span`1', spanDefinition],
  ]),
  namespaces: new Set(['System']),
  globals: [],
};

const funcDefinition: SymbolDefinition[] = [];
const actionDefinition: SymbolDefinition[] = [];
const frameworkDelegates: Compilation = {
  owner: undefined,
  types: new Map(),
  namespaces: new Set(['System']),
  globals: [],
};
for (let inputs = 1; inputs <= 16; inputs++) {
  frameworkDelegates.types.set('System.Func`' + (inputs + 1), funcDefinition);
  frameworkDelegates.types.set('System.Action`' + inputs, actionDefinition);
}

const runtimeTypeDefinition: SymbolDefinition[] = [];
const reflectionTypes: Compilation = {
  owner: undefined,
  types: new Map([['System.Type', runtimeTypeDefinition]]),
  namespaces: new Set(['System']),
  globals: [],
};

const exceptionDefinition: SymbolDefinition[] = [];
const systemExceptionDefinition: SymbolDefinition[] = [];
const argumentExceptionDefinition: SymbolDefinition[] = [];
const exceptionTypes: Compilation = {
  owner: undefined,
  types: new Map([
    ['System.Exception', exceptionDefinition],
    ['System.SystemException', systemExceptionDefinition],
    ['System.ArgumentException', argumentExceptionDefinition],
  ]),
  namespaces: new Set(['System']),
  globals: [],
};

const arrayInterfaces = new Set(
  ['IEnumerable', 'IReadOnlyCollection', 'IReadOnlyList', 'ICollection', 'IList'].map(
    (name) => 'System.Collections.Generic.' + name + '`1',
  ),
);
const frameworkPrimitives: Compilation = {
  owner: undefined,
  types: new Map(
    Array.from(
      [...CSHARP_PREDEFINED_TYPE_ALIASES.values(), 'Array', 'Enum', 'ValueType'],
      (name): [string, SymbolDefinition[]] => ['System.' + name, []],
    ),
  ),
  namespaces: new Set(['System', 'System.Collections', 'System.Collections.Generic']),
  globals: [],
};
for (const identity of [
  ...arrayInterfaces,
  ...arrayCollections,
  ...stringInterfaces.keys(),
  ...exceptionTypes.types.keys(),
])
  frameworkPrimitives.types.set(identity, []);

export interface DirectiveSite {
  readonly directive: Directive;
  readonly scope: NameScope;
}
interface NameSpace {
  readonly includeFrameworkCollections?: boolean;
  readonly includeFrameworkKeywords?: boolean;
  readonly local?: Compilation;
  readonly references: readonly Compilation[];
}
interface BoundName {
  readonly path: string;
  readonly space: NameSpace;
  /** A framework type bound after checking declarations, including through a using alias. */
  readonly predefinedType?: string;
  readonly frameworkCollection?: boolean;
  /** Absent for a namespace. Multiple declarations may form one partial type. */
  readonly types?: readonly SymbolDefinition[];
  readonly viaStaticImport?: boolean;
  readonly applications?: readonly TypeApplication[];
}

interface TypeApplication {
  readonly parts: readonly SymbolDefinition[];
  readonly args: readonly string[];
  readonly scope: NameScope;
  readonly insideDirective: boolean;
}

interface ValueMember {
  readonly target: BoundName;
  readonly declaration: SymbolDefinition;
}

interface ValueTypeSite {
  readonly declaration: NameScope;
  readonly project: Project;
  readonly caller: Project;
  readonly access: AccessSite;
  readonly substitutions: ReadonlyMap<string, string>;
}

/** An alias or a static directive can supply the unwritten beginning of the name. */
function bindTypeArguments(
  bound: BoundName | null | undefined,
  written: WrittenName,
  scope: NameScope,
  insideDirective: boolean,
): BoundName | null | undefined {
  if ((!bound?.types && !bound?.frameworkCollection) || !written.argumentsBySegment.size)
    return bound;
  const path = bound.path.split('.');
  const offset = path.length - written.path.split('.').length;
  const applications = [...(bound.applications ?? [])];
  for (const [segment, args] of written.argumentsBySegment) {
    const prefix = path.slice(0, offset + segment + 1).join('.');
    const parts = bound.space.local?.types.get(prefix) ?? [];
    applications.push({ parts, args, scope, insideDirective });
  }
  return { ...bound, applications };
}

/** Importing different constructions of one generic definition introduces distinct nested types. */
function sameConstruction(
  left: BoundName,
  right: BoundName,
  identityOf: (arg: string, app: TypeApplication) => string | undefined,
): boolean {
  if (left.types !== right.types) return false;
  const a = left.applications ?? [];
  const b = right.applications ?? [];
  return (
    a.length === b.length &&
    a.every((app, index) => {
      const other = b[index];
      if (app.parts !== other.parts || app.args.length !== other.args.length) return false;
      return app.args.every((arg, i) => {
        if (arg === other.args[i] && (app.scope === other.scope || stableType(arg))) return true;
        const identity = identityOf(arg, app);
        return identity !== undefined && identity === identityOf(other.args[i], other);
      });
    })
  );
}

const joinName = (prefix: string, name: string) => (prefix ? prefix + '.' + name : name);
const parentName = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('.')));

export interface NameScope {
  readonly path: string;
  readonly file: string;
  readonly parent?: NameScope;
  readonly kind: 'Class' | 'Namespace' | 'Module';
  readonly def?: SymbolDefinition;
  readonly namespace: string;
  readonly imports: DirectiveSite[];
}

const scopeCache = new WeakMap<ParsedFile, ReadonlyMap<ScopeId, NameScope>>();
const baseNameCache = new WeakMap<ParsedFile, Map<string, (string | undefined)[]>>();

type ParsedScope = ParsedFile['scopes'][number];

/** The namespace or type declaration that names this scope, when it has a qualified name. */
function declaredName(scope: ParsedScope): SymbolDefinition | undefined {
  if (scope.kind !== 'Namespace' && scope.kind !== 'Class') return undefined;
  const def = scope.ownedDefs.find((d) =>
    scope.kind === 'Namespace' ? d.type === 'Namespace' : isTypeDef(d),
  );
  return def?.qualifiedName ? def : undefined;
}

function classSegment(def: SymbolDefinition, qualifiedName: string): string {
  const name = canonicalName(qualifiedName.slice(qualifiedName.lastIndexOf('.') + 1));
  return def.typeParameters?.length ? name + '`' + def.typeParameters.length : name;
}

function declaredScope(
  parsed: ParsedFile,
  scope: ParsedScope,
  parent: NameScope,
  def: SymbolDefinition,
  qualifiedName: string,
): NameScope {
  const namespace = scope.kind === 'Namespace';
  const name = namespace
    ? writtenCsharpTypePath(qualifiedName).path
    : classSegment(def, qualifiedName);
  const path = joinName(parent.path, name);
  return {
    path,
    def,
    kind: namespace ? 'Namespace' : 'Class',
    parent,
    file: parsed.filePath,
    namespace: namespace ? path : parent.namespace,
    imports: [],
  };
}

export function csharpNameScopes(parsed: ParsedFile): ReadonlyMap<ScopeId, NameScope> {
  const cached = scopeCache.get(parsed);
  if (cached) return cached;
  const scopes = new Map<ScopeId, NameScope>();
  for (const scope of parsed.scopes) {
    if (scope.kind === 'Module') {
      scopes.set(scope.id, {
        kind: 'Module',
        path: '',
        namespace: '',
        file: parsed.filePath,
        imports: [],
      });
      continue;
    }
    const parent = scope.parent === null ? undefined : scopes.get(scope.parent);
    if (!parent) continue;
    const def = declaredName(scope);
    scopes.set(
      scope.id,
      def?.qualifiedName ? declaredScope(parsed, scope, parent, def, def.qualifiedName) : parent,
    );
  }
  for (const directive of parsed.parsedImports) {
    const scope = scopes.get(directive.declaredAtScope ?? parsed.moduleScope);
    if (scope) scope.imports.push({ directive, scope });
  }
  scopeCache.set(parsed, scopes);
  return scopes;
}

/** Rooted enclosing type for an implicit member lookup, including partial declarations. */
export function enclosingCsharpTypePath(file: ParsedFile, id: ScopeId): string | undefined {
  const scope = csharpNameScopes(file).get(id);
  return scope?.kind === 'Class' ? 'global::' + scope.path : undefined;
}

function constructorAtSite(
  site: ReferenceSite,
  call: ConstructorCallSite,
): SymbolDefinition | undefined {
  return call.scopes.scopeTree
    .getScope(site.inScope)
    ?.ownedDefs.find((def) => def.type === 'Constructor');
}

const delegationsByFile = new WeakMap<ParsedFile, ReadonlyMap<string, ReferenceSite>>();

function thisDelegations(
  file: ParsedFile,
  call: ConstructorCallSite,
): ReadonlyMap<string, ReferenceSite> {
  const cached = delegationsByFile.get(file);
  if (cached) return cached;
  const sites = new Map<string, ReferenceSite>();
  for (const site of file.referenceSites) {
    if (site.constructorInitializer !== 'self') continue;
    const from = constructorAtSite(site, call);
    if (from) sites.set(from.nodeId, site);
  }
  delegationsByFile.set(file, sites);
  return sites;
}

const creationsByFile = new WeakMap<ParsedFile, Map<string, ReferenceSite>>();

function constructionAt(file: ParsedFile, position: SourcePosition): ReferenceSite | undefined {
  let sites = creationsByFile.get(file);
  if (!sites) {
    sites = new Map();
    for (const site of file.referenceSites) {
      if (site.callForm === 'constructor' && !site.constructorInitializer)
        sites.set(site.atRange.startLine + ':' + site.atRange.startCol, site);
    }
    creationsByFile.set(file, sites);
  }
  return sites.get(position.startLine + ':' + position.startCol);
}

function writtenBaseName(site: ReferenceSite): string | undefined {
  if (site.kind !== 'inherits' || site.unresolvedInheritanceBase) return undefined;
  if (site.rawQualifiedName) return site.rawQualifiedName;
  if (site.typeArguments?.length) return undefined;
  const { nameRange, atRange } = site;
  // Older captures retain only the last identifier of a qualified base.
  if (
    nameRange?.startLine === atRange.startLine &&
    nameRange.startCol === atRange.startCol &&
    nameRange.endLine === atRange.endLine &&
    nameRange.endCol === atRange.endCol
  )
    return site.name;
  return undefined;
}

function declaredBaseNames(file: ParsedFile): ReadonlyMap<string, readonly (string | undefined)[]> {
  const cached = baseNameCache.get(file);
  if (cached) return cached;
  const bases = new Map<string, (string | undefined)[]>();
  const scopes = csharpNameScopes(file);
  for (const site of file.referenceSites) {
    if (site.kind !== 'inherits') continue;
    const scope = scopes.get(site.inScope);
    if (!scope?.def || scope.kind !== 'Class') continue;
    const name = writtenBaseName(site);
    const existing = bases.get(scope.def.nodeId);
    if (existing) existing.push(name);
    else bases.set(scope.def.nodeId, [name]);
  }
  baseNameCache.set(file, bases);
  return bases;
}

function member(space: NameSpace, path: string): BoundName | null | undefined {
  const local = space.local?.types.get(path);
  if (local) return { path, types: local, space: { local: space.local, references: [] } };
  let match: BoundName | undefined;
  for (const ref of space.references) {
    const types = ref.types.get(path);
    if (!types) continue;
    if (match) return null;
    match = { path, types, space: { local: ref, references: [] } };
  }
  if (match) return match;
  if (space.local?.namespaces.has(path) || space.references.some((ref) => ref.namespaces.has(path)))
    return { path, space };
  const predefinedType =
    space.includeFrameworkKeywords &&
    (csharpSystemKeyword(path) ?? (path === frameworkGuid ? path : undefined));
  if (predefinedType) return { path, space, predefinedType };
  const framework = space.includeFrameworkCollections && frameworkCollectionMember(path);
  if (framework) return { path, space, frameworkCollection: framework === 'type' };
  return undefined;
}

function descend(
  base: BoundName | null | undefined,
  names: readonly string[],
): BoundName | null | undefined {
  if (base?.predefinedType && names.length) return undefined;
  const applications = base?.applications;
  for (const name of names) {
    if (!base) return base;
    base = member(base.space, joinName(base.path, name));
  }
  return base && applications ? { ...base, applications } : base;
}

function addType(compilation: Compilation, path: string, def: SymbolDefinition): void {
  const parts = compilation.types.get(path);
  if (parts) parts.push(def);
  else compilation.types.set(path, [def]);
}

function addScope(compilation: Compilation, scope: NameScope): void {
  if (scope.kind === 'Class' && scope.def) {
    addType(compilation, scope.path, scope.def);
  } else if (scope.kind === 'Namespace') {
    for (let ns = scope.path; ns && !compilation.namespaces.has(ns); ns = parentName(ns))
      compilation.namespaces.add(ns);
  } else if (scope.kind === 'Module') {
    compilation.globals.push(...scope.imports.filter(({ directive }) => directive.global));
  }
}

/** One lexical lookup of a written name in one compilation. */
interface Query {
  readonly alias?: string;
  readonly head: string;
  readonly rest: readonly string[];
  readonly space: NameSpace;
  readonly owner: Project;
  readonly start: NameScope;
  readonly insideDirective: boolean;
  readonly access?: AccessSite;
}
type ValueQuery = Query & { readonly access: AccessSite };

interface AccessSite extends Omit<ConstructorAccess, 'sameAssembly' | 'baseInitializer'> {
  readonly compilation?: Compilation;
  readonly call: ConstructorCallSite;
}

const withoutArity = (path: string) => path.replace(/`\d+$/u, '');

/** Only an unqualified identifier of arity zero can be a lexical type formal. */
function typeParameterHead(spelling: string): string | undefined {
  const head = /^\s*(@?[\p{ID_Continue}\\]+)\s*(?=\.|$)/u.exec(spelling);
  return head ? canonicalName(head[1]) : undefined;
}

function enclosingTypeParameter(scope: NameScope, spelling: string): boolean {
  const name = typeParameterHead(spelling);
  if (!name) return false;
  for (let enclosing: NameScope | undefined = scope; enclosing; enclosing = enclosing.parent)
    if (enclosing.def?.typeParameters?.some((p) => canonicalName(p.name) === name)) return true;
  return false;
}

function accessDomain(bound: BoundName, access: AccessSite): ConstructorAccess {
  return {
    ...access,
    sameAssembly: bound.space.local === access.compilation,
    baseInitializer: access.call.site.constructorInitializer === 'base',
  };
}

function typeAccessible(bound: BoundName, access: AccessSite): boolean {
  const compilation = bound.space.local;
  const domain = accessDomain(bound, access);
  for (let path = bound.path; path && compilation?.types.has(path); path = parentName(path)) {
    const parts = compilation.types.get(path) ?? [];
    const parent = compilation.types.get(parentName(path)) ?? [];
    if (!accessibleDeclaration(parts, parent, domain)) return false;
  }
  return true;
}

/** A method or type formal hides an imported concrete type with the same spelling. */
function callTypeParameterOwner(
  { site, scopes }: ConstructorCallSite,
  name: string,
): SymbolDefinition | undefined {
  let scope = scopes.scopeTree.getScope(site.inScope);
  while (scope) {
    const owner =
      scope.kind === 'Function'
        ? scope.ownedDefs.find((def) => isOverloadableCallable(def.type))
        : declaredName(scope);
    if (owner?.typeParameters?.some((p) => canonicalName(p.name) === name)) return owner;
    scope = scope.parent === null ? undefined : scopes.scopeTree.getScope(scope.parent);
  }
  return undefined;
}

// Even a single constructor needs conversion checking here. Only a
// constant real value of zero implicitly converts to an enumeration.
function hasRealArgument(call: ConstructorCallSite | undefined): boolean {
  return (
    call?.site.argumentTypes?.some(
      (type) => type === 'float' || type === 'double' || type === 'decimal',
    ) === true
  );
}

/** Unlike byte and ushort, char does not accept even an in-range int
 * constant implicitly. A constructor's arity alone cannot prove the call. */
function hasCharacterParameter(
  parts: readonly SymbolDefinition[],
  call: ConstructorCallSite,
): boolean {
  return parts.some((part) =>
    call
      .constructorsOf(part)
      .some((ctor) =>
        (ctor.declaredParameterTypes ?? ctor.parameterTypes)?.some((type) =>
          /^(?:char|(?:global::)?System\.Char)\??$/u.test(type.replace(csharpParameterMode, '')),
        ),
      ),
  );
}

function isNumericParameter(type: string): boolean {
  const name = type
    .replace(csharpParameterMode, '')
    .replace(/\?$/u, '')
    .replace(/^global::/u, '');
  return isCsharpNumericType(csharpSystemKeyword(name) ?? name);
}

/** An arity match cannot choose between numeric overloads. Even an ordinary
 * constructor needs the declared parameter types and the argument's nullability. */
function needsNumericRanking(
  parts: readonly SymbolDefinition[],
  call: ConstructorCallSite,
): boolean {
  if (hasCharacterParameter(parts, call)) return true;
  let foundNumeric = false;
  for (const part of parts) {
    for (const ctor of call.constructorsOf(part)) {
      const parameters = ctor.declaredParameterTypes ?? ctor.parameterTypes;
      if (!parameters?.some(isNumericParameter)) continue;
      if (foundNumeric) return true;
      foundNumeric = true;
    }
  }
  return false;
}

function isTypeParameterCall(
  call: ConstructorCallSite,
  spelling = call.site.rawQualifiedName ? '' : call.site.name,
): boolean {
  const name = typeParameterHead(spelling);
  return !!name && !!callTypeParameterOwner(call, name);
}

/** A sole class constraint gives a type parameter an implicit reference conversion to object.
 * Additional bounds or partial declarations can supply more specific conversions. */
function classParameterIdentity(call: ConstructorCallSite, spelling: string): string | undefined {
  const name = canonicalName(spelling);
  const owner = callTypeParameterOwner(call, name);
  const bounds = owner?.templateConstraints as NullableConstraints | undefined;
  if (!owner || !bounds?.referenceParameters?.includes(name) || bounds.partial) return undefined;
  if (owner.valueNamespaceRestrictions?.includes('other generic constraints')) return undefined;
  return bounds.nominalBounds?.some((bound) => bound.parameter === name)
    ? undefined
    : owner.nodeId + ':' + name;
}

interface TypeArgument {
  readonly identity: string;
  readonly value: boolean;
  readonly nullableValue?: boolean;
  readonly declarations?: readonly SymbolDefinition[];
  /** A spelling that still identifies this argument from the construction site. */
  readonly substitution?: string;
}

interface ArgumentEvidence {
  readonly substitutions?: Map<string, string>;
  readonly bindings?: Map<string, TypeArgument>;
  readonly depth?: number;
  readonly elements?: TypeArgument[];
  readonly formal?: FormalArguments;
}

interface FormalArguments {
  readonly scope: NameScope;
  readonly bindings?: ReadonlyMap<string, TypeArgument>;
}

interface ArgumentLocation {
  readonly start: NameScope;
  readonly owner: Project;
  readonly access: AccessSite;
  readonly insideDirective: boolean;
  readonly formal?: FormalArguments;
}

interface ClosedConstructorType {
  readonly identity: string;
  readonly parts: readonly SymbolDefinition[];
  readonly directBases: readonly SymbolDefinition[];
}

const unresolvedTypeArgument = 'type argument is unresolved';

function frameworkArgument(identity: string): TypeArgument | string {
  if (identity === 'void') return unresolvedTypeArgument;
  // A resolved framework alias must keep its identity even if a contextual
  // keyword such as nint is shadowed at the construction site.
  const value = identity !== 'object' && identity !== 'string';
  if (identity === 'nint') return { identity, value, substitution: 'global::System.IntPtr' };
  if (identity === 'nuint') return { identity, value, substitution: 'global::System.UIntPtr' };
  const substitution = identity === frameworkGuid ? 'global::' + frameworkGuid : identity;
  return { identity, value, substitution };
}

function tupleTypeArgument(
  spelling: string,
  resolve: (element: string) => TypeArgument | string,
): TypeArgument | string {
  const elements = csharpTupleElementTypes(spelling);
  if (!elements) return unresolvedTypeArgument;
  const types: TypeArgument[] = [];
  for (const element of elements) {
    const type = resolve(element);
    if (typeof type === 'string') return type;
    types.push(type);
  }
  const identity = '(' + types.map((t) => t.identity.length + ':' + t.identity).join('') + ')';
  const substitution = types.every((t) => t.substitution)
    ? '(' + types.map((t) => t.substitution).join(',') + ')'
    : undefined;
  return { identity, value: true, substitution };
}

function violatesTypeConstraint(part: SymbolDefinition, index: number, arg: TypeArgument): boolean {
  const name = part.typeParameters?.[index]?.name;
  if (!name) return false;
  const constraints = part.templateConstraints as NullableConstraints | undefined;
  const formal = canonicalName(name);
  if (constraints?.valueParameters?.includes(formal))
    return !arg.value || arg.nullableValue === true;
  return constraints?.referenceParameters?.includes(formal) === true && arg.value;
}

/** A lexical scope either ends the lookup with a result or defers to its parent. */
type Step = { readonly result: BoundName | null | undefined } | undefined;

/** Lookup is ordered by lexical scope. Once the head binds, a missing member ends lookup. */
class CsharpConstructorNames {
  /** A negative prefilter only. Lexical and compilation lookup decide which alias is visible. */
  readonly aliasNames: ReadonlySet<string>;
  /** A nested type can also be inherited; a namespace-only test cannot disprove its visibility. */
  readonly topLevelTypes = new Set<string>();
  readonly missingSources = new Set<Project>();
  readonly sourcesUnknown: boolean;
  private readonly compilations = new Map<Project, Compilation>();
  private readonly files = new Map<string, ParsedFile>();
  private selectExtensions?: readonly SymbolDefinition[];
  private readonly typeScopes = new Map<string, NameScope>();
  private readonly delegationCycles = new Map<Project, Map<string, boolean>>();
  private readonly operandConstructions = new WeakMap<
    ReferenceSite,
    Map<Project, ReceiverMemberResolution | undefined>
  >();
  private readonly genericTypeNames = new WeakMap<Compilation, Set<string>>();
  /** A file whose project membership is unknown may declare any type a lookup misses. */
  private unknownMembership: boolean;
  /** True when some file's owners() result is undefined, so a miss cannot be trusted. */
  private unknownFileOwners = false;
  private inheritance?: ReturnType<typeof inheritedTypeNames>;

  constructor(
    files: readonly ParsedFile[],
    private readonly projects?: CsharpConstructorProjects,
    config?: CsharpResolutionConfig,
    private readonly includeDelegates = false,
  ) {
    this.unknownMembership = projects?.opaque === true;
    this.sourcesUnknown = this.collectMissingSources(files, config);
    this.aliasNames = new Set(
      files.flatMap((file) =>
        file.parsedImports
          .filter((imp) => imp.kind === 'alias')
          .map((imp) => canonicalName(imp.localName)),
      ),
    );
    for (const file of files) {
      const scopes = new Set(csharpNameScopes(file).values());
      this.files.set(file.filePath, file);
      for (const scope of scopes) {
        if (scope.kind === 'Class' && scope.def) this.typeScopes.set(scope.def.nodeId, scope);
        if (scope.kind === 'Class' && scope.parent?.kind !== 'Class' && scope.def)
          this.topLevelTypes.add(scope.def.nodeId);
      }
      const owners = this.ownersOf(file.filePath);
      if (!owners) {
        this.unknownMembership = true;
        this.unknownFileOwners = true;
      }
      for (const owner of owners ?? []) this.add(owner, scopes, file);
    }
    this.sourcesUnknown ||= this.unknownMembership;
  }

  private collectMissingSources(
    files: readonly ParsedFile[],
    config?: CsharpResolutionConfig,
  ): boolean {
    const parsed = new Map(files.map((file) => [repoPath('', file.filePath), file]));
    let unknown = false;
    for (const [file, evidence] of config?.sources ?? []) {
      // The parser can omit a blank compile item. It contributes no usings or declarations.
      if (evidence === 'empty') continue;
      const source = parsed.get(file);
      if (
        source &&
        (evidence === 'ordinary' ||
          (evidence === 'global' && source.parsedImports.some((imp) => imp.global)))
      )
        continue;
      const owners = this.ownersOf(file);
      if (!owners) unknown = true;
      for (const owner of owners ?? []) this.missingSources.add(owner);
    }
    return unknown;
  }

  /** A file is part of every compilation that includes it. Without projects there is one. */
  private ownersOf(file: string): readonly Project[] | undefined {
    return this.projects ? this.projects.owners(file) : [undefined];
  }

  /** Linked files can participate in multiple compilations. Publish one access
   * level only when all compilations see the same complete set of modifiers. */
  primaryVisibility(file: ParsedFile, scopeId: ScopeId): 'public' | 'protected' | undefined {
    const scope = csharpNameScopes(file).get(scopeId);
    const owners = this.ownersOf(file.filePath);
    if (!scope?.def || !owners?.length || this.sourcesUnknown) return;
    const levels = new Set<'public' | 'protected'>();
    for (const owner of owners) {
      if (this.missingSources.has(owner) || (owner && this.projects?.inputsUnknown(owner))) return;
      const parts = this.compilations.get(owner)?.types.get(scope.path);
      if (!parts?.length) return;
      levels.add(primaryConstructorVisibility(parts));
    }
    if (levels.size === 1) return levels.values().next().value;
  }

  private add(owner: Project, scopes: ReadonlySet<NameScope>, file: ParsedFile): void {
    let compilation = this.compilations.get(owner);
    if (!compilation) {
      compilation = { owner, types: new Map(), namespaces: new Set(), globals: [] };
      this.compilations.set(owner, compilation);
    }
    for (const scope of scopes) addScope(compilation, scope);
    if (this.includeDelegates) addDelegates(compilation, file, csharpNameScopes(file));
  }

  private visibleMethod(def: SymbolDefinition, owner: Project, access: AccessSite): boolean {
    const scope = this.typeScopes.get(def.ownerId ?? '');
    if (!scope) return def.type === 'Function';
    const target = member(this.space(owner), scope.path);
    if (!target?.types?.some((part) => part.nodeId === def.ownerId)) return false;
    return (
      typeAccessible(target, access) &&
      accessibleDeclaration([def], target.types, accessDomain(target, access))
    );
  }

  private literalImport(site: DirectiveSite, owner: Project, access: AccessSite) {
    const target = this.directiveTarget(site, owner);
    if (
      !target?.types ||
      !typeAccessible(target, access) ||
      this.typeArgumentFailure(target, owner, access)
    )
      return undefined;
    const parts = target.types;
    const domain = accessDomain(target, access);
    return parts.flatMap((part) => {
      const file = this.files.get(part.filePath);
      if (!file) return [];
      return declaredValueMembers(file, part, access.call.site.name).filter(
        (def) =>
          def.type === 'Method' &&
          def.valueNamespaceRestrictions?.includes('static') &&
          accessibleDeclaration([def], parts, domain),
      );
    });
  }

  /** A using directive belongs to its declaring namespace or compilation unit. */
  private importedLiteralMethods(start: NameScope, owner: Project, access: AccessSite) {
    const query = {
      start,
      owner,
      space: this.space(owner),
      head: access.call.site.name,
      rest: [],
      insideDirective: false,
    };
    for (let scope: NameScope | undefined = start; scope; scope = scope.parent) {
      const groups = this.visibleImports(scope, query)
        .filter(({ directive }) => directive.importsMembers)
        .map((site) => this.literalImport(site, owner, access));
      if (groups.includes(undefined)) return undefined;
      const methods = new Set(groups.flatMap((group) => group ?? []));
      if (methods.size) return [...methods];
    }
    return [];
  }

  private literalCall(site: ReferenceSite, scopes: ScopeResolutionIndexes): ConstructorCallSite {
    return {
      site,
      scopes,
      constructorsOf: (type) =>
        this.files
          .get(type.filePath)
          ?.localDefs.filter((def) => def.type === 'Constructor' && def.ownerId === type.nodeId) ??
        [],
    };
  }

  /** Resolve base names in each interface header's declaring compilation. */
  interfaceHierarchy(owner: SymbolDefinition, site: ReferenceSite, scopes: ScopeResolutionIndexes) {
    const call = this.literalCall(site, scopes);
    const parents = new Map<string, readonly SymbolDefinition[]>();
    const pending = [owner];
    while (pending.length) {
      const current = pending.pop()!;
      if (parents.has(current.nodeId)) continue;
      const scope = this.typeScopes.get(current.nodeId);
      const projects = this.ownersOf(current.filePath);
      if (!scope || projects?.length !== 1) return undefined;
      // Closed receiver constraints need substitution. An unconstrained owner can still
      // declare a concrete overload whose parameters are independent of its type arguments.
      if (
        scope.path.includes('`') &&
        (!current.typeParameters?.length ||
          current.templateConstraints ||
          current.valueNamespaceRestrictions?.includes('other generic constraints'))
      )
        return undefined;
      const project = projects[0];
      if (
        this.missingSources.has(project) ||
        (project !== undefined && this.projects?.inputsUnknown(project))
      )
        return undefined;
      const parts = this.compilations.get(project)?.types.get(scope.path);
      if (parts?.length !== 1 || parts[0].nodeId !== current.nodeId) return undefined;
      const bases = this.partBases(current, project, call);
      if (!bases.complete || bases.types.some((base) => base.type !== 'Interface'))
        return undefined;
      parents.set(current.nodeId, bases.types);
      pending.push(...bases.types);
    }
    return parents;
  }

  /** Compare the same call in each compilation that includes its source file. */
  literalMethod(
    candidates: readonly SymbolDefinition[],
    site: ReferenceSite,
    scopes: ScopeResolutionIndexes,
    lookUpImports = false,
  ): ReceiverMemberResolution {
    const unknown = { kind: 'unknown', candidateIds: candidates.map((def) => def.nodeId) } as const;
    const source = this.files.get(scopes.scopeTree.getScope(site.inScope)?.filePath ?? '');
    const start = source && csharpNameScopes(source).get(site.inScope);
    if (!start) return unknown;
    const owners = this.ownersOf(start.file);
    if (!owners?.length || owners.some((p) => p && this.projects?.inputsUnknown(p))) return unknown;
    const call = this.literalCall(site, scopes);
    const results = owners.map((owner) => {
      const access = this.accessAt(start, owner, call);
      const location = { start, owner, access, insideDirective: false };
      const context = this.conversionContext(location);
      const visible = lookUpImports
        ? this.importedLiteralMethods(start, owner, access)
        : candidates.filter((def) => this.visibleMethod(def, owner, access));
      return visible ? selectLiteralMethod(visible, call, context) : unknown;
    });
    const [first] = results;
    if (results.length === 1) return first;
    if (
      first.kind === 'resolved' &&
      results.every((r) => r.kind === 'resolved' && r.definition.nodeId === first.definition.nodeId)
    )
      return first;
    return unknown;
  }

  private space(owner: Project, alias = 'global', framework?: Compilation): NameSpace {
    const references: Compilation[] = [];
    if (owner !== undefined && this.projects) {
      for (const ref of this.projects.references(owner, alias)) {
        const compilation = this.compilations.get(ref);
        if (compilation) references.push(compilation);
      }
    }
    if (framework && alias === 'global') references.push(framework);
    return {
      local: alias === 'global' ? this.compilations.get(owner) : undefined,
      references,
    };
  }

  globalDirectives(owner: Project): readonly DirectiveSite[] {
    return this.compilations.get(owner)?.globals ?? [];
  }

  directiveTarget(
    site: DirectiveSite,
    owner: Project,
    space?: NameSpace,
  ): BoundName | null | undefined {
    const { directive, scope } = site;
    if (directive.kind !== 'alias' && directive.kind !== 'namespace') return undefined;
    if (directive.externalAlias)
      return { path: '', space: this.space(owner, canonicalName(directive.localName)) };
    const raw = directive.writtenTarget ?? directive.targetRaw;
    if (directive.kind === 'alias' && isCsharpReservedTypeKeyword(raw))
      return { path: raw, space: this.space(owner), predefinedType: raw };
    // An array has no named declaration to find. Only carry the written
    // element and ranks to another scope when the spelling is portable.
    if (
      space?.includeFrameworkCollections &&
      directive.kind === 'alias' &&
      csharpArraySuffix(raw) &&
      stableType(raw)
    )
      return { path: raw, space, frameworkCollection: true };
    return this.lookup(raw, scope, owner, true, undefined, space);
  }

  /** Look up a type in each assembly without applying constructor call rules. */
  typeDeclarations(
    raw: string,
    start: NameScope,
  ): readonly (readonly SymbolDefinition[])[] | null | undefined {
    const owners = this.knownOwners(start.file);
    return owners && this.declaredTargets(raw, start, owners, false);
  }

  private knownOwners(file: string): readonly Project[] | undefined {
    const owners = this.ownersOf(file);
    if (!owners?.length) return undefined;
    if (owners.some((owner) => owner !== undefined && this.projects?.inputsUnknown(owner))) {
      // An unreadable manifest still leaves same-project sources visible. Other unknown
      // inputs can add a referenced type, so those lookups defer.
      if (
        owners.every(
          (owner) =>
            owner === undefined || this.projects?.inputsUnreadableOnly?.(owner) === true,
        )
      )
        return owners;
      return undefined;
    }
    return owners;
  }

  private unreadableCompilation(owners: readonly Project[]): boolean {
    return owners.every(
      (owner) => owner !== undefined && this.projects?.inputsUnreadableOnly?.(owner) === true,
    );
  }

  /** Provisional membership from an unread manifest cannot prove a constructor target. */
  private ownedByUnreadableProject(filePath: string): boolean {
    const owners = this.ownersOf(filePath);
    if (!owners) return this.projects?.unreadableOnly === true;
    return owners.some(
      (owner) => owner !== undefined && this.projects?.projectUnreadable?.(owner) === true,
    );
  }

  private bindsUnreadableProject(
    declarations: readonly (readonly SymbolDefinition[])[] | null | undefined,
  ): boolean {
    return (
      declarations?.some((group) => group.some((def) => this.ownedByUnreadableProject(def.filePath))) ===
      true
    );
  }

  /**
   * Types a constructor name binds to, as declaration lists. A file compiled in several projects
   * is looked up in each; the call constructs a type per compilation, and an ambiguous name in any
   * of them refuses.
   * Undefined defers to the usual lookup when the compilation cannot be established: the caller
   * has no known project, its project or one it references has inputs the manifests do not show,
   * or nothing was found while some file's membership is unknown.
   */
  targets(
    raw: string,
    start: NameScope,
    call?: ConstructorCallSite,
  ): QualifiedConstructorResult | undefined {
    const written = writtenCsharpTypePath(raw);
    const bare = !written.alias && !written.rooted && !written.path.includes('.');
    const fileOwners = this.ownersOf(start.file);
    if (!fileOwners?.length) {
      // An unreadable candidate makes membership unknown. Refuse the constructor
      // rather than deferring into ordinary lookup, which would pool projects.
      if (this.projects?.unreadableOnly) return [];
      return undefined;
    }
    if (
      fileOwners.some(
        (owner) => owner !== undefined && this.projects?.projectUnreadable?.(owner) === true,
      )
    )
      return [];
    const owners = this.knownOwners(start.file);
    if (!owners) return undefined;
    const selectConstructor =
      call?.site.constructorInitializer !== undefined ||
      this.needsConstructorConversions(call, start) ||
      this.seesStaticImport(start) ||
      (call !== undefined && bare && this.declaresNestedType(start, written.path, owners));
    if (bare && !selectConstructor) {
      if (!call?.site.arity) return undefined;
      const parts = this.declaredTargets(raw, start, owners, false);
      if (!parts?.some((group) => needsNumericRanking(group, call))) return undefined;
    }
    if (call) {
      // Qualified nested types bind their overload in each compilation even without a static import.
      const construction = this.staticConstruction(raw, start, owners, call);
      if (construction || bare) {
        if (
          construction &&
          'resolution' in construction &&
          construction.resolution.kind === 'resolved' &&
          (this.ownedByUnreadableProject(construction.resolution.definition.filePath) ||
            construction.additionalTargets?.some((def) =>
              this.ownedByUnreadableProject(def.filePath),
            ))
        )
          return [];
        return construction;
      }
    }
    const declarations = this.declaredTargets(raw, start, owners, bare);
    // Missing ownership information defers to ordinary lookup. An ambiguous
    // name is a definitive refusal and cannot fall back to an unrelated type.
    if (declarations === undefined) return undefined;
    if (this.bindsUnreadableProject(declarations)) return [];
    return declarations ?? [];
  }

  /** Casts, passing modes, tuple elements and collection conversions require
   * the same typed checks for ordinary and statically imported constructors. */
  private needsConstructorConversions(
    call: ConstructorCallSite | undefined,
    start: NameScope,
  ): boolean {
    if (
      hasRealArgument(call) ||
      call?.site.argumentDetails?.some(
        (item) =>
          item.mode || item.conversion || item.requiredBuiltin || item.lookup?.kind === 'call',
      )
    )
      return true;
    return (
      call?.site.argumentTypes?.some(
        (type) => type.startsWith('(') || this.constructorCollection(type, start),
      ) ?? false
    );
  }

  private constructorCollection(type: string, start: NameScope): boolean {
    if (csharpArraySuffix(type)) return true;
    const name = type.endsWith('?') ? type.slice(0, -1).trimEnd() : type;
    if (!name || isCsharpReservedTypeKeyword(name)) return false;
    return (
      this.knownOwners(start.file)?.some((owner) => {
        const space = { ...this.space(owner), includeFrameworkCollections: true };
        const source = this.lookup(name, start, owner, false, undefined, space);
        if (source?.frameworkCollection) return true;
        return source?.types?.some((part) => {
          if (part.type !== 'Struct' && !part.valueNamespaceRestrictions?.includes('struct'))
            return false;
          const file = this.files.get(part.filePath);
          return file && declaredBaseNames(file).has(part.nodeId);
        });
      }) ?? false
    );
  }

  /** A nested type is visible in the enclosing types and all their partial declarations. */
  private declaresNestedType(scope: NameScope, name: string, owners: readonly Project[]): boolean {
    for (
      let current: NameScope | undefined = scope;
      current?.kind === 'Class';
      current = current.parent
    ) {
      const path = joinName(current.path, name);
      if (owners.every((owner) => this.compilations.get(owner)?.types.has(path))) return true;
    }
    return false;
  }

  private declaredTargets(
    raw: string,
    start: NameScope,
    owners: readonly Project[],
    bare: boolean,
  ): readonly (readonly SymbolDefinition[])[] | null | undefined {
    const types = new Map<string, readonly SymbolDefinition[]>();
    for (const owner of owners) {
      const bound = this.lookup(raw, start, owner);
      if (bound === null) return null;
      if (bare && !bound?.viaStaticImport) return undefined;
      if (bound?.types) types.set(bound.types.map((def) => def.nodeId).join('|'), bound.types);
    }
    if (types.size === 0) {
      const callerKnown = owners.every(
        (owner) => owner === undefined || this.projects?.inputsUnknown(owner) !== true,
      );
      if (this.unreadableCompilation(owners)) return [];
      if (
        !this.unknownFileOwners &&
        callerKnown &&
        (this.projects?.opaque !== true || this.projects.unreadableOnly === true)
      )
        return [];
      if (this.unknownMembership) return undefined;
    }
    const declarations = [...types.values()];
    if (this.bindsUnreadableProject(declarations)) return [];
    return declarations;
  }

  /** A constructed list is invariant. Give its argument a declaration identity
   * only when every compilation binds the framework class and the same element. */
  listElement(
    raw: string,
    start: NameScope,
    parameters?: ReadonlyMap<string, ScopedTypeParameter>,
  ): string | undefined {
    const arg = /^.+<([^<>,]+)>$/u.exec(raw)?.[1].trim();
    if (!arg || this.unknownMembership) return undefined;
    const owners = this.ownersOf(start.file);
    if (!owners?.length) return undefined;
    const elements = new Set(
      owners.map((owner) => this.listElementIn(raw, arg, start, owner, parameters)),
    );
    return elements.size === 1 ? [...elements][0] : undefined;
  }

  frameworkBinding(raw: string, start: NameScope, framework: Compilation) {
    const owners = this.ownersOf(start.file);
    if (!owners?.length || this.unknownMembership) return undefined;
    const definitions = new Set(
      owners.map((owner) =>
        owner !== undefined && this.projects?.inputsUnknown(owner)
          ? undefined
          : this.lookup(raw, start, owner, false, undefined, this.space(owner, 'global', framework))
              ?.types,
      ),
    );
    return definitions.size === 1 ? [...definitions][0] : undefined;
  }

  span(raw: string, element: string, start: NameScope): FrameworkSpan | undefined {
    const definition = this.frameworkBinding(raw, start, frameworkSpans);
    if (definition === spanDefinition) return { element, readOnly: false };
    if (definition === readOnlySpanDefinition) return { element, readOnly: true };
    return undefined;
  }

  private listElementIn(
    raw: string,
    arg: string,
    start: NameScope,
    owner: Project,
    parameters?: ReadonlyMap<string, ScopedTypeParameter>,
  ): string | undefined {
    if (owner !== undefined && this.projects?.inputsUnknown(owner)) return undefined;
    if (
      this.lookup(raw, start, owner, false, undefined, this.space(owner, 'global', frameworkLists))
        ?.types !== listDefinition
    )
      return undefined;
    if (isCsharpReservedTypeKeyword(arg)) return arg;
    if (parameters) {
      const { alias, path } = writtenCsharpTypePath(arg);
      const head = path.split('.', 1)[0];
      const parameter = !alias && parameters.get(head);
      if (parameter) return path === head ? parameter.identity : undefined;
    }
    const parts = this.lookup(arg, start, owner)?.types;
    return parts
      ?.map((def) => def.nodeId)
      .sort(compareCodeUnits)
      .join('|');
  }

  globalUsings(
    file: string,
    kind: 'namespace' | 'alias' = 'namespace',
  ): readonly Directive[] | undefined {
    const owners = this.ownersOf(file);
    if (!owners?.length || this.unknownMembership) return undefined;
    let known: readonly Directive[] | undefined;
    let signature: string | undefined;
    for (const owner of owners) {
      if (owner !== undefined && this.projects?.inputsUnknown(owner)) return undefined;
      const globals = (this.compilations.get(owner)?.globals ?? [])
        .map((site) => site.directive)
        .filter((directive) => directive.kind === kind);
      if (owners.length === 1) return globals;
      const key = JSON.stringify(
        globals
          .map((d) =>
            JSON.stringify([
              d.targetRaw,
              d.importsMembers === true,
              d.kind === 'alias' ? d.localName : undefined,
            ]),
          )
          .sort(compareCodeUnits),
      );
      if (signature !== undefined && signature !== key) return undefined;
      known = globals;
      signature = key;
    }
    return known;
  }

  /** A contextual keyword is a framework alias only after type-parameter,
   * namespace, type and using-directive lookup have all missed in every compilation. */
  contextualTypeUnclaimed(
    name: string,
    start: NameScope,
    contents: ReadonlyMap<string, string>,
  ): boolean {
    const owners = this.ownersOf(start.file);
    if (!owners?.length || this.unknownMembership) return false;
    this.inheritance ??= inheritedTypeNames([...this.files.values()], contents);
    const inheritance = this.inheritance;
    return owners.every((owner) => {
      if (owner !== undefined && this.projects?.inputsUnknown(owner)) return false;
      const query: Query = {
        head: name,
        rest: [],
        space: this.space(owner),
        owner,
        start,
        insideDirective: false,
      };
      for (let scope: NameScope | undefined = start; scope; scope = scope.parent) {
        if (scope.def?.typeParameters?.some((t) => canonicalName(t.name) === name)) return false;
        // An inherited nested type can bind here even when lexical lookup misses.
        if (this.lookupScope(scope, query)) return false;
        if (
          inheritance.nested.has(name) &&
          this.inheritedName(scope, name, query.space, inheritance.bases)
        )
          return false;
      }
      return true;
    });
  }

  private inheritedName(
    scope: NameScope,
    name: string,
    space: NameSpace,
    bases: BaseDeclarations,
  ): boolean {
    if (!scope.def || scope.kind !== 'Class') return false;
    const pending = [...(space.local?.types.get(scope.path) ?? [scope.def])];
    const seen = new Set<string>();
    for (const def of pending) {
      if (seen.has(def.nodeId)) continue;
      seen.add(def.nodeId);
      for (const site of bases.get(def.nodeId) ?? []) {
        if (this.inheritedFrom(site, name, pending)) return true;
      }
    }
    return false;
  }

  private inheritedFrom(site: BaseSite, name: string, pending: SymbolDefinition[]): boolean {
    const owners = this.ownersOf(site.scope.file);
    if (!site.raw || !owners?.length) return true;
    const start = site.scope.parent ?? site.scope;
    if (site.raw === 'object' || this.isFrameworkObject(site.raw, start)) return false;
    for (const owner of owners) {
      const base = this.lookup(site.raw, start, owner);
      if (!base?.types || member(base.space, joinName(base.path, name))) return true;
      pending.push(...base.types);
    }
    return false;
  }

  predefinedKeyword(raw: string, start: NameScope): string | undefined {
    const owners = this.ownersOf(start.file);
    if (!owners?.length || this.unknownMembership) return undefined;
    const identities = new Set(owners.map((owner) => this.nativeKeywordIn(raw, start, owner)));
    return identities.size === 1 ? [...identities][0] : undefined;
  }

  private incompleteSources(owner: Project): boolean {
    if (this.sourcesUnknown || this.missingSources.has(owner)) return true;
    if (owner === undefined || !this.projects) return false;
    return (
      this.projects.inputsUnknown(owner) ||
      [...this.projects.references(owner, 'global')].some((ref) => this.missingSources.has(ref))
    );
  }

  isFrameworkObject(raw: string, start: NameScope): boolean {
    return this.frameworkKeyword(raw, start) === 'object';
  }

  frameworkKeyword(raw: string, start: NameScope): string | undefined {
    const identity = this.frameworkIdentity(raw, start);
    return identity && csharpSystemKeyword(identity);
  }

  frameworkIdentity(raw: string, start: NameScope): string | undefined {
    const owners = this.ownersOf(start.file);
    if (!owners?.length || this.unknownMembership) return undefined;
    let identity: string | undefined;
    for (const owner of owners) {
      if (this.incompleteSources(owner)) return undefined;
      const bound = this.lookup(
        raw,
        start,
        owner,
        false,
        undefined,
        this.space(owner, 'global', frameworkPrimitives),
      );
      if (!bound?.types || bound.types !== frameworkPrimitives.types.get(bound.path))
        return undefined;
      if (identity && identity !== bound.path) return undefined;
      identity = bound.path;
    }
    return identity;
  }

  private nativeKeywordIn(raw: string, start: NameScope, owner: Project): string | undefined {
    if (this.incompleteSources(owner)) return undefined;
    const query: Query = {
      head: raw,
      rest: [],
      space: this.space(owner, 'global', frameworkPrimitives),
      owner,
      start,
      insideDirective: false,
    };
    for (let scope: NameScope | undefined = start; scope; scope = scope.parent) {
      const step = this.lookupScope(scope, query);
      if (!step) continue;
      const bound = step.result;
      if (!bound?.types || bound.types !== frameworkPrimitives.types.get(bound.path))
        return undefined;
      return csharpSystemKeyword(bound.path);
    }
    return raw === 'dynamic' || raw === 'void' || CSHARP_PREDEFINED_TYPE_ALIASES.has(raw)
      ? raw
      : undefined;
  }

  private seesStaticImport(start: NameScope): boolean {
    const isStatic = ({ directive }: DirectiveSite) =>
      directive.kind === 'namespace' && Boolean(directive.importsMembers);
    for (let scope: NameScope | undefined = start; scope; scope = scope.parent)
      if (scope.imports.some(isStatic)) return true;
    return (this.ownersOf(start.file) ?? []).some((owner) =>
      this.compilations.get(owner)?.globals.some(isStatic),
    );
  }

  private accessAt(start: NameScope, owner: Project, call: ConstructorCallSite): AccessSite {
    const enclosing = new Set<string>();
    const bases = new Set<string>();
    const compilation = this.compilations.get(owner);
    for (let scope: NameScope | undefined = start; scope; scope = scope.parent) {
      if (scope.kind !== 'Class') continue;
      for (const part of compilation?.types.get(scope.path) ?? []) {
        enclosing.add(part.nodeId);
        for (const base of call.scopes.methodDispatch.mroFor(part.nodeId)) bases.add(base);
      }
    }
    return { call, enclosing, bases, compilation, file: start.file };
  }

  private inheritedNested(scope: NameScope, query: Query): BoundName | null | undefined {
    if (!scope.def || scope.kind !== 'Class' || !query.access) return undefined;
    for (const base of query.access.call.scopes.methodDispatch.mroFor(scope.def.nodeId)) {
      const baseScope = this.typeScopes.get(base);
      if (!baseScope) continue;
      const nested = member(query.space, joinName(baseScope.path, query.head));
      if (nested !== undefined) return nested;
    }
    return undefined;
  }

  private genericNames(compilation: Compilation): ReadonlySet<string> {
    let names = this.genericTypeNames.get(compilation);
    if (!names) {
      names = new Set(
        [...compilation.types.keys()].filter((path) => /`\d+$/u.test(path)).map(withoutArity),
      );
      this.genericTypeNames.set(compilation, names);
    }
    return names;
  }

  private missingStaticMember(site: DirectiveSite, query: Query): string | undefined {
    if (!site.directive.importsMembers) return undefined;
    const target = this.directiveTarget(site, query.owner);
    const compilation = target?.space.local;
    if (!target?.types || !compilation) return undefined;
    const simple = withoutArity(query.head);
    const path = joinName(target.path, simple);
    if (this.genericNames(compilation).has(path) || compilation.types.has(path))
      return 'type argument count';
    if (compilation.types.has(joinName(parentName(target.path), simple)))
      return 'outside the static import';
    return undefined;
  }

  /** A static directive exposes nested types, never siblings of its containing type. */
  private staticMiss(query: Query): string | undefined {
    for (let scope: NameScope | undefined = query.start; scope; scope = scope.parent) {
      for (const site of this.visibleImports(scope, query)) {
        const detail = this.missingStaticMember(site, query);
        if (detail) return detail;
      }
    }
    return undefined;
  }

  private isValueTypeArgument(
    arg: string,
    location: ArgumentLocation,
    depth: number,
  ): TypeArgument | string {
    if (depth > 64 || arg === 'void') return unresolvedTypeArgument;
    if (isCsharpReservedTypeKeyword(arg))
      return { identity: arg, value: arg !== 'object' && arg !== 'string', substitution: arg };
    const inner = (spelling: string) => this.isValueTypeArgument(spelling, location, depth + 1);
    const array = csharpArraySuffix(arg);
    if (array) {
      const element = inner(array.element);
      if (typeof element === 'string') return element;
      const suffix = array.ranks.join('');
      return {
        identity: element.identity + suffix,
        value: false,
        substitution: element.substitution && element.substitution + suffix,
      };
    }
    if (arg.endsWith('?')) {
      const element = inner(arg.slice(0, -1).trimEnd());
      if (typeof element === 'string' || !element.value) return element;
      return element.nullableValue
        ? unresolvedTypeArgument
        : {
            identity: element.identity + '?',
            value: true,
            nullableValue: true,
            substitution: element.substitution && element.substitution + '?',
          };
    }
    if (arg.startsWith('(')) return tupleTypeArgument(arg, inner);
    return this.namedTypeArgument(arg, location, depth);
  }

  private namedTypeArgument(
    arg: string,
    location: ArgumentLocation,
    depth: number,
  ): TypeArgument | string {
    const { start, owner, access, insideDirective, formal } = location;
    if (formal && enclosingTypeParameter(formal.scope, arg))
      return formal.bindings?.get(canonicalName(arg)) ?? unresolvedTypeArgument;
    if (!formal && !insideDirective && isTypeParameterCall(access.call, arg))
      return unresolvedTypeArgument;
    const type = this.lookup(arg, start, owner, insideDirective, access, {
      ...this.space(owner),
      includeFrameworkCollections: true,
      includeFrameworkKeywords: true,
    });
    if (type?.predefinedType) return frameworkArgument(type.predefinedType);
    if (type === undefined && (arg === 'nint' || arg === 'nuint'))
      return this.nativeArgument(arg, location);
    if (!type?.types || !typeAccessible(type, access)) return unresolvedTypeArgument;
    if (
      type.types.some((part) =>
        part.valueNamespaceRestrictions?.some(
          (modifier) => modifier === 'static' || modifier === 'ref',
        ),
      )
    )
      return unresolvedTypeArgument;
    return this.nominalArgument(type, type.types, location, depth);
  }

  /** Source types take precedence over a native integer keyword. An opaque
   * import could still introduce the same name into this declaration space. */
  private nativeArgument(
    name: 'nint' | 'nuint',
    { start, owner, insideDirective }: ArgumentLocation,
  ): TypeArgument | string {
    // Resolve known framework namespaces such as System using the same space as
    // namedTypeArgument. An unresolved external import must still block lookup.
    const space = { ...this.space(owner), includeFrameworkCollections: true };
    const query = { start, owner, head: name, rest: [], space, insideDirective };
    for (let scope: NameScope | undefined = start; scope; scope = scope.parent) {
      if (
        this.visibleImports(scope, query).some((site) =>
          site.directive.kind === 'alias'
            ? canonicalName(site.directive.localName) === name
            : site.directive.kind === 'namespace' && !this.directiveTarget(site, owner, space),
        )
      )
        return unresolvedTypeArgument;
    }
    const path = name === 'nint' ? 'System.IntPtr' : 'System.UIntPtr';
    const substitution =
      descend({ path: '', space }, path.split('.')) === undefined ? 'global::' + path : undefined;
    return { identity: name, value: true, substitution };
  }

  private nominalArgument(
    type: BoundName,
    parts: readonly SymbolDefinition[],
    location: ArgumentLocation,
    depth: number,
  ): TypeArgument | string {
    const segments = type.path.split('.').filter((segment) => /`\d+$/u.test(segment));
    // Missing enclosing arguments identify an open declaration only. Its erased
    // definition cannot prove the identity of a particular constructed type.
    if (segments.length !== (type.applications?.length ?? 0)) return unresolvedTypeArgument;
    const elements: TypeArgument[] = [];
    const failure = this.typeArgumentFailure(type, location.owner, location.access, {
      depth: depth + 1,
      elements,
      formal: location.formal,
    });
    if (failure) return failure;
    const definition = parts[0];
    const identity = [
      type.space.local?.owner ?? '',
      definition.nodeId,
      ...elements.map((t) => t.identity),
    ]
      .map((part) => part.length + ':' + part)
      .join('');
    const value =
      definition.type === 'Struct' ||
      definition.type === 'Enum' ||
      definition.valueNamespaceRestrictions?.includes('struct') === true;
    return {
      identity,
      value,
      declarations: parts,
      substitution: this.rootedSpelling(type, location.owner, elements),
    };
  }

  /** A directive may name a referenced assembly only through an extern alias.
   * A rooted substitution is portable only if global lookup reaches the same declarations. */
  private rootedSpelling(
    type: BoundName,
    owner: Project,
    elements: readonly TypeArgument[] = [],
  ): string | undefined {
    if (!type.types || elements.some((element) => !element.substitution)) return undefined;
    const path = type.path.split('.');
    const root = descend({ path: '', space: this.space(owner) }, path);
    if (root?.types !== type.types) return undefined;
    let at = 0;
    const names = path.map((segment) => {
      const arity = /`(\d+)$/u.exec(segment);
      if (!arity) return segment;
      const args = elements.slice(at, at + Number(arity[1]));
      at += Number(arity[1]);
      return withoutArity(segment) + '<' + args.map((arg) => arg.substitution).join(',') + '>';
    });
    return at === elements.length ? 'global::' + names.join('.') : undefined;
  }

  private typeArgumentFailure(
    bound: BoundName,
    owner: Project,
    access: AccessSite,
    evidence: ArgumentEvidence = {},
  ): string | undefined {
    for (const app of bound.applications ?? []) {
      const failure = this.checkApplication(app, owner, access, evidence);
      if (failure) return failure;
    }
    return undefined;
  }

  private checkApplication(
    { parts, args, scope, insideDirective }: TypeApplication,
    owner: Project,
    access: AccessSite,
    { substitutions, bindings, depth = 0, elements, formal }: ArgumentEvidence,
  ): string | undefined {
    const formals = parts[0]?.typeParameters;
    if (formals?.length !== args.length) return unresolvedTypeArgument;
    const domain = insideDirective ? this.accessAt(scope, owner, access.call) : access;
    const location = {
      start: scope,
      owner,
      access: domain,
      insideDirective,
      formal: !insideDirective && formal?.scope === scope ? formal : undefined,
    };
    // A bound can refer to a later parameter (where T : U). Resolve the
    // complete argument list before checking or publishing substitutions.
    const actuals: TypeArgument[] = [];
    for (const arg of args) {
      const type = this.isValueTypeArgument(arg, location, depth);
      if (typeof type === 'string') return type;
      actuals.push(type);
    }
    for (const [index, type] of actuals.entries()) {
      const failure = this.declaredArgumentFailure(parts, index, actuals, access.call);
      if (failure) return failure;
      elements?.push(type);
      const name = canonicalName(formals[index].name);
      bindings?.set(name, type);
      // A nested type parameter can hide one declared by an enclosing type.
      if (type.substitution) substitutions?.set(name, type.substitution);
      else substitutions?.delete(name);
    }
    if (
      parts.some((part) => part.valueNamespaceRestrictions?.includes('other generic constraints'))
    )
      return 'generic constraints are unverified';
    return undefined;
  }

  private declaredArgumentFailure(
    parts: readonly SymbolDefinition[],
    index: number,
    actuals: readonly TypeArgument[],
    call: ConstructorCallSite,
  ): string | undefined {
    for (const part of parts) {
      const failure = this.constraintFailure(part, index, actuals, call);
      if (failure) return failure;
    }
    return undefined;
  }

  private constraintFailure(
    part: SymbolDefinition,
    index: number,
    actuals: readonly TypeArgument[],
    call: ConstructorCallSite,
  ): string | undefined {
    const argument = actuals[index];
    if (violatesTypeConstraint(part, index, argument))
      return 'type argument violates its constraint';
    const constraints = part.templateConstraints as NullableConstraints | undefined;
    const parameter = canonicalName(part.typeParameters?.[index]?.name ?? '');
    if (constraints?.constructorParameters?.includes(parameter)) {
      const failure = this.defaultConstructorFailure(argument, call);
      if (failure) return failure;
    }
    for (const bound of constraints?.nominalBounds ?? []) {
      if (bound.parameter !== parameter) continue;
      const satisfies = this.satisfiesBound(part, bound.type, argument, actuals, call);
      if (satisfies === undefined) return 'generic constraints are unverified';
      if (!satisfies) return 'type argument violates its constraint';
    }
    return undefined;
  }

  private satisfiesBound(
    part: SymbolDefinition,
    name: string,
    argument: TypeArgument,
    actuals: readonly TypeArgument[],
    call: ConstructorCallSite,
  ): boolean | undefined {
    const key = canonicalName(name);
    const slot = part.typeParameters?.findIndex((p) => canonicalName(p.name) === key) ?? -1;
    const bound = actuals[slot];
    if (bound) {
      if (argument.identity === bound.identity || bound.identity === 'object') return true;
      if (bound.value || bound.identity === 'string') return false;
      // An erased declaration cannot prove a conversion between different
      // constructions of the same generic type.
      if (!bound.declarations || bound.declarations.some((d) => d.typeParameters?.length)) return;
    }
    const target = bound?.declarations ?? this.constraintTarget(part, name, call);
    return target && argument.declarations && this.derivesFrom(argument.declarations, target, call);
  }

  private defaultConstructorFailure(
    argument: TypeArgument,
    call: ConstructorCallSite,
  ): string | undefined {
    const parts = argument.declarations;
    if (!parts) return argument.value ? undefined : 'generic constraints are unverified';
    if (nonconstructibleType(parts)) return 'type argument violates its constraint';
    // An inherited required member or a SetsRequiredMembers attribute needs
    // additional evidence before the public constructor can satisfy new().
    if (parts.some((part) => this.mayHaveRequiredMembers(part, call)))
      return 'generic constraints are unverified';
    if (argument.value) return undefined;
    const instances = parts
      .flatMap(call.constructorsOf)
      .filter((ctor) => !ctor.valueNamespaceRestrictions?.includes('static'));
    if (
      !instances.length ||
      instances.some(
        (ctor) => ctor.parameterCount === 0 && ctor.valueNamespaceRestrictions?.includes('public'),
      )
    )
      return undefined;
    return 'type argument violates its constraint';
  }

  private mayHaveRequiredMembers(part: SymbolDefinition, call: ConstructorCallSite): boolean {
    if (part.valueNamespaceRestrictions?.includes('required members')) return true;
    const owners = this.ownersOf(part.filePath);
    if (owners?.length !== 1) return true;
    const bases = this.partBases(part, owners[0], call);
    return !bases.complete || bases.types.some((base) => base.type !== 'Interface');
  }

  private constraintTarget(
    part: SymbolDefinition,
    name: string,
    call: ConstructorCallSite,
  ): readonly SymbolDefinition[] | undefined {
    const owners = this.ownersOf(part.filePath);
    const scope = this.typeScopes.get(part.nodeId);
    if (!scope || owners?.length !== 1 || enclosingTypeParameter(scope, name)) return undefined;
    const access = this.accessAt(scope, owners[0], call);
    const bound = this.lookup(name, scope, owners[0], false, access);
    return bound?.types && !bound.path.includes('`') && typeAccessible(bound, access)
      ? bound.types
      : undefined;
  }

  /** Source identity and declared heritage prove a nominal constraint. An
   * unresolved external base makes a negative ancestry result inconclusive. */
  private derivesFrom(
    parts: readonly SymbolDefinition[],
    target: readonly SymbolDefinition[],
    call: ConstructorCallSite,
  ): boolean | undefined {
    const wanted = new Set(target.map((d) => d.nodeId));
    const seen = new Set<string>();
    const pending = [...parts];
    let complete = true;
    for (const declaration of pending) {
      if (wanted.has(declaration.nodeId)) return true;
      if (seen.has(declaration.nodeId)) continue;
      seen.add(declaration.nodeId);
      const projects = this.ownersOf(declaration.filePath);
      if (projects?.length !== 1) {
        complete = false;
        continue;
      }
      const bases = this.partBases(declaration, projects[0], call);
      pending.push(...bases.types);
      complete &&= bases.complete;
    }
    return complete ? false : undefined;
  }

  /** Source and formal type names can use different aliases, files and projects. */
  private conversionLocation(
    spelling: string,
    call: ArgumentLocation,
    target: BoundName | undefined,
    bindings: ReadonlyMap<string, TypeArgument>,
    formalOwner?: SymbolDefinition,
  ): ArgumentLocation | undefined {
    if (!formalOwner) return isTypeParameterCall(call.access.call, spelling) ? undefined : call;
    const scope =
      this.typeScopes.get(formalOwner.nodeId) ?? this.typeScopes.get(formalOwner.ownerId ?? '');
    if (!scope || enclosingTypeParameter(scope, spelling)) return undefined;
    const onTarget = target?.types?.some((part) => part.nodeId === scope.def?.nodeId);
    const owners = onTarget ? [target?.space.local?.owner] : this.ownersOf(scope.file);
    if (owners?.length !== 1) return undefined;
    return {
      start: scope,
      owner: owners[0],
      access: this.accessAt(scope, owners[0], call.access.call),
      insideDirective: false,
      formal: {
        scope,
        bindings: formalOwner.type === 'Constructor' && onTarget ? bindings : undefined,
      },
    };
  }

  private conversionType(
    spelling: string,
    location?: ArgumentLocation,
    includeFrameworkKeywords = false,
  ): BoundName | undefined {
    if (!location) return undefined;
    const space = {
      ...this.space(location.owner),
      includeFrameworkCollections: true,
      includeFrameworkKeywords,
    };
    const type = this.lookup(
      spelling,
      location.start,
      location.owner,
      false,
      location.access,
      space,
    );
    return type && typeAccessible(type, location.access) ? type : undefined;
  }

  private collectionType(spelling: string, location?: ArgumentLocation) {
    const type = this.conversionType(spelling, location);
    if (!location || !type?.frameworkCollection) return undefined;
    // The modeled framework types are top-level types with at most one generic application.
    const applications = type.applications ?? [];
    if (applications.length > 1) return undefined;
    const [application] = applications;
    const argument = application?.args[0];
    if (!application?.insideDirective || !argument || stableType(argument))
      return { path: type.path, argument };
    // A name in a closed alias binds at its directive. Only a portable spelling
    // can subsequently describe the element at the argument or parameter site.
    const element = this.isValueTypeArgument(
      argument,
      {
        start: application.scope,
        owner: location.owner,
        insideDirective: true,
        access: this.accessAt(application.scope, location.owner, location.access.call),
      },
      0,
    );
    return {
      path: type.path,
      argument: typeof element === 'string' ? undefined : element.substitution,
    };
  }

  private closedConversionType(
    spelling: string,
    location?: ArgumentLocation,
  ): ClosedConstructorType | undefined {
    const type = this.conversionType(spelling, location);
    if (!location || !type?.types || !type.path.includes('`')) return undefined;
    const actual = this.nominalArgument(type, type.types, location, 0);
    if (typeof actual === 'string') return undefined;
    const directBases = type.types.flatMap(
      (part) => this.partBases(part, type.space.local?.owner, location.access.call).types,
    );
    return { identity: actual.identity, parts: type.types, directBases };
  }

  private directBases(
    declaration: SymbolDefinition,
    call: ConstructorCallSite,
  ): readonly SymbolDefinition[] {
    const owners = this.ownersOf(declaration.filePath);
    const scope = this.typeScopes.get(declaration.nodeId);
    if (!scope) return [];
    if (owners?.length !== 1 || scope.path.includes('`')) return [];
    const [owner] = owners;
    const parts = this.compilations.get(owner)?.types.get(scope.path) ?? [];
    if (parts.length > 1 && parts.some((part) => part.valueNamespaceRestrictions?.includes('file')))
      return [];
    return parts.flatMap((part) => this.partBases(part, owner, call).types);
  }

  /** Framework interfaces have no source definition in the dispatch index.
   * Resolve their arguments in the declaration header, before entering the body. */
  private frameworkBases(part: SymbolDefinition, call: ConstructorCallSite): CollectionType[] {
    const file = this.files.get(part.filePath);
    const scope = this.typeScopes.get(part.nodeId);
    const owners = this.ownersOf(part.filePath);
    if (!file || !scope?.parent || owners?.length !== 1) return [];
    const [owner] = owners;
    const location: ArgumentLocation = {
      start: scope.parent,
      owner,
      access: this.accessAt(scope, owner, call),
      insideDirective: false,
      formal: { scope },
    };
    const bases: CollectionType[] = [];
    for (const name of declaredBaseNames(file).get(part.nodeId) ?? []) {
      if (!name || enclosingTypeParameter(scope, name)) continue;
      const base = this.collectionType(name, location);
      if (!base) continue;
      const { path, argument } = base;
      if (!path.endsWith('`1')) bases.push({ path });
      else if (argument && !enclosingTypeParameter(scope, argument))
        bases.push({ path, item: constructorOperand(argument, this.conversionContext(location)) });
    }
    return bases;
  }

  /** Keep each written base's construction and declaring scope. A member of the
   * derived class can shadow the name used in its own header. */
  private baseBindings(
    part: SymbolDefinition,
    owner: Project,
    call: ConstructorCallSite,
  ): readonly (BoundName | undefined)[] {
    const file = this.files.get(part.filePath);
    const scope = this.typeScopes.get(part.nodeId);
    if (!file || !scope?.parent) return [undefined];
    const start = scope.parent;
    const access = this.accessAt(scope, owner, call);
    return (declaredBaseNames(file).get(part.nodeId) ?? []).map((name) => {
      if (!name || enclosingTypeParameter(scope, name)) return undefined;
      const base = this.lookup(name, start, owner, false, access);
      return base?.types && typeAccessible(base, access) ? base : undefined;
    });
  }

  private partBases(
    part: SymbolDefinition,
    owner: Project,
    call: ConstructorCallSite,
  ): { types: SymbolDefinition[]; complete: boolean } {
    const bases = this.baseBindings(part, owner, call);
    const plain = bases.filter((base) => base && !base.path.includes('`'));
    return {
      types: plain.flatMap((base) => base?.types ?? []),
      complete: plain.length === bases.length,
    };
  }

  private typeClaimsValue(
    part: SymbolDefinition,
    name: string,
    call: ConstructorCallSite,
    seen: Set<string>,
  ): boolean {
    if (seen.has(part.nodeId)) return false;
    seen.add(part.nodeId);
    const file = this.files.get(part.filePath);
    const owners = this.ownersOf(part.filePath);
    if (!file || owners?.length !== 1) return true;
    const members = declaredValueMembers(file, part, name);
    if (
      members.some((def) => !isTypeDef(def) && def.type !== 'Constructor') ||
      part.enumMembers?.includes(name)
    )
      return true;
    const bases = this.partBases(part, owners[0], call);
    return (
      !bases.complete || bases.types.some((base) => this.typeClaimsValue(base, name, call, seen))
    );
  }

  private valueMember(
    target: BoundName,
    lookup: ConstructorValueLookup,
    access: AccessSite,
  ): ValueMember | null | undefined {
    const parts = target.types ?? [];
    const name = canonicalName(lookup.name);
    if (parts[0]?.type === 'Enum' && parts[0].enumMembers?.includes(name))
      return lookup.kind === 'value' ? { target, declaration: parts[0] } : null;
    const matching = parts.flatMap((part) => {
      const file = this.files.get(part.filePath);
      return file ? declaredValueMembers(file, part, name) : [];
    });
    const domain = accessDomain(target, access);
    const visible = matching.filter(
      (def) =>
        !isTypeDef(def) &&
        (def.valueNamespaceRestrictions?.includes('static') ||
          def.valueNamespaceRestrictions?.includes('const')) &&
        accessibleDeclaration([def], parts, domain),
    );
    if (visible.length > 1) {
      if (
        lookup.kind !== 'call' ||
        lookup.fallbackType ||
        visible.some((def) => def.type !== 'Method')
      )
        return null;
      const declaration = zeroArgumentOverload(
        visible.filter((def) => !def.typeParameters?.length),
      );
      return declaration ? { target, declaration } : null;
    }
    return visible.length ? { target, declaration: visible[0] } : undefined;
  }

  private directiveValue(
    site: DirectiveSite,
    lookup: ConstructorValueLookup,
    query: ValueQuery,
  ): ValueMember | null | undefined {
    const directive = site.directive;
    if (directive.kind === 'alias' && canonicalName(directive.localName) === query.head)
      return null;
    if (!directive.importsMembers) {
      const type = this.importedType(site, query);
      return type === null || (type?.types && typeAccessible(type, query.access))
        ? null
        : undefined;
    }
    const target = this.directiveTarget(site, query.owner);
    if (
      !target?.types ||
      !typeAccessible(target, this.accessAt(site.scope, query.owner, query.access.call))
    )
      return null;
    if (this.typeArgumentFailure(target, query.owner, query.access)) return null;
    const nested = member(target.space, joinName(target.path, query.head));
    if (nested === null || (nested?.types && typeAccessible(nested, query.access))) return null;
    return this.valueMember(target, lookup, query.access);
  }

  private valueAt(
    scope: NameScope,
    lookup: ConstructorValueLookup,
    query: ValueQuery,
  ): ValueMember | null | undefined {
    const { owner, access, head } = query;
    if (member(query.space, joinName(scope.path, head)) !== undefined) return null;
    const parts = query.space.local?.types.get(scope.path) ?? [];
    if (parts.some((part) => this.typeClaimsValue(part, head, access.call, new Set()))) return null;
    let result: ValueMember | undefined;
    for (const site of this.visibleImports(scope, query)) {
      const candidate = this.directiveValue(site, lookup, query);
      if (candidate === null) return null;
      if (!candidate) continue;
      if (
        result &&
        (result.declaration !== candidate.declaration ||
          !this.sameImport(result.target, candidate.target, owner, access))
      )
        return null;
      result = candidate;
    }
    return result ?? (viaEnclosingNamespaces(scope, query) ? null : undefined);
  }

  private memberTypeSpelling(spelling: string, site: ValueTypeSite, depth = 0): string | undefined {
    const name = spelling.trim();
    if (depth > 64 || name === 'void') return undefined;
    const array = csharpArraySuffix(name);
    if (array) {
      const element = this.memberTypeSpelling(array.element, site, depth + 1);
      return element && element + array.ranks.join('');
    }
    if (name.endsWith('?')) {
      const element = this.memberTypeSpelling(name.slice(0, -1), site, depth + 1);
      return element && element + '?';
    }
    if (isCsharpReservedTypeKeyword(name)) return name;
    const actual = site.substitutions.get(canonicalName(name));
    if (actual) return actual;
    if (enclosingTypeParameter(site.declaration, name)) return undefined;
    const type = this.lookup(name, site.declaration, site.project, false, site.access);
    return type?.types && typeAccessible(type, site.access)
      ? this.rootedSpelling(type, site.caller)
      : undefined;
  }

  private projectionImport(
    site: DirectiveSite,
    owner: Project,
    namespaces: Set<string>,
    staticTypes: Set<string>,
  ): 'standard' | 'other' | 'unknown' {
    const directive = site.directive;
    if (directive.kind !== 'namespace') return 'other';
    const target = this.directiveTarget(site, owner);
    if (target === null) return 'unknown';
    if (target) {
      if (directive.importsMembers) staticTypes.add(target.path);
      else namespaces.add(target.path);
    }
    const name = directive.targetRaw.replace(/^global::/u, '');
    if (!directive.importsMembers && name === 'System.Linq' && (target?.path ?? name) === name)
      return 'standard';
    return target || (!directive.importsMembers && name === 'System') ? 'other' : 'unknown';
  }

  /** A query over an array uses its element type only when the framework
   * Select is in scope and a custom query operator cannot change the selector. */
  private arrayProjection(
    lookup: ConstructorValueLookup,
    query: ValueQuery,
  ): ConstructorArgumentValue | undefined {
    const array = csharpArraySuffix(lookup.inputType ?? '');
    if (
      lookup.name !== 'Select' ||
      array?.ranks.length !== 1 ||
      array.ranks[0] !== '[]' ||
      this.unknownMembership
    )
      return undefined;
    // Extension lookup also visits each enclosing namespace of a dotted declaration.
    const namespaces = new Set(['', 'System.Linq']);
    for (let ns = query.start.namespace; ns; ns = parentName(ns)) namespaces.add(ns);
    const staticTypes = new Set<string>();
    let standard = false;
    for (let scope: NameScope | undefined = query.start; scope; scope = scope.parent) {
      for (const site of this.visibleImports(scope, query)) {
        const source = this.projectionImport(site, query.owner, namespaces, staticTypes);
        if (source === 'unknown') return undefined;
        standard ||= source === 'standard';
      }
    }
    if (!standard) return undefined;
    this.selectExtensions ??= [...this.files.values()].flatMap((file) =>
      file.localDefs.filter(
        (def) =>
          def.type === 'Method' &&
          canonicalName(def.qualifiedName?.split('.').at(-1) ?? '') === 'Select' &&
          /^this\s/u.test(def.parameterTypes?.[0] ?? ''),
      ),
    );
    const competing = this.selectExtensions.some((def) => {
      const owner = this.typeScopes.get(def.ownerId ?? '');
      if (!owner) return true;
      return (
        (namespaces.has(owner.namespace) || staticTypes.has(owner.path)) &&
        this.visibleMethod(def, query.owner, query.access)
      );
    });
    return competing ? undefined : { type: array.element };
  }

  private argumentValue(
    lookup: ConstructorValueLookup,
    start: NameScope,
    owner: Project,
    access: AccessSite,
  ): ConstructorArgumentValue | undefined {
    if (isTypeParameterCall(access.call, lookup.qualifier ?? lookup.name)) return undefined;
    if (lookup.qualifier) {
      return this.qualifiedValue(lookup.qualifier, lookup, start, owner, access);
    }
    const head = canonicalName(lookup.name);
    const query = {
      start,
      owner,
      head,
      rest: [],
      space: this.space(owner),
      insideDirective: false,
      access,
    };
    if (lookup.kind === 'sequence') return this.arrayProjection(lookup, query);
    for (let scope: NameScope | undefined = start; scope; scope = scope.parent) {
      const member = this.valueAt(scope, lookup, query);
      if (member !== undefined)
        return member ? this.readValue(member, lookup, owner, access) : undefined;
    }
    return lookup.fallbackType ? { type: lookup.fallbackType } : undefined;
  }

  private qualifiedValue(
    qualifier: string,
    lookup: ConstructorValueLookup,
    start: NameScope,
    owner: Project,
    access: AccessSite,
  ): ConstructorArgumentValue | undefined {
    if (lookup.kind !== 'value') return undefined;
    const name = writtenCsharpTypePath(qualifier);
    if (!name.alias && this.qualifierValueClaim(name.path.split('.')[0], start, owner, access))
      return undefined;
    const type = this.conversionType(
      qualifier,
      { start, owner, access, insideDirective: false },
      true,
    );
    if (!type) return undefined;
    const field = frameworkFieldType(type.predefinedType, canonicalName(lookup.name));
    if (field) return { type: field };
    const member = this.valueMember(type, lookup, access);
    return member ? this.readValue(member, lookup, owner, access) : undefined;
  }

  private qualifierValueClaim(
    head: string,
    start: NameScope,
    owner: Project,
    access: AccessSite,
  ): boolean {
    const query = {
      start,
      owner,
      head,
      rest: [],
      space: this.space(owner),
      insideDirective: false,
      access,
    };
    for (let scope: NameScope | undefined = start; scope; scope = scope.parent) {
      const parts = query.space.local?.types.get(scope.path) ?? [];
      if (parts.some((part) => this.typeClaimsValue(part, head, access.call, new Set())))
        return true;
      if (member(query.space, joinName(scope.path, head)) !== undefined) return false;
      for (const site of this.visibleImports(scope, query)) {
        if (!site.directive.importsMembers) continue;
        const target = this.directiveTarget(site, owner);
        if (
          !target?.types ||
          this.valueMember(target, { name: head, kind: 'value' }, access) !== undefined
        )
          return true;
      }
      if (this.lookupScope(scope, query)) return false;
    }
    return false;
  }

  private readValue(
    { target, declaration }: ValueMember,
    lookup: ConstructorValueLookup,
    owner: Project,
    access: AccessSite,
  ): ConstructorArgumentValue | undefined {
    if (declaration.type === 'Enum') {
      const spelling = this.rootedSpelling(target, owner);
      return spelling ? { type: spelling } : undefined;
    }
    const spelling = declaredValueType(declaration, lookup);
    const scope = this.typeScopes.get(declaration.ownerId ?? '');
    if (!spelling || !scope) return undefined;
    const substitutions = new Map<string, string>();
    if (this.typeArgumentFailure(target, owner, access, { substitutions })) return undefined;
    const project = target.space.local?.owner;
    const type = this.memberTypeSpelling(spelling, {
      declaration: scope,
      project,
      caller: owner,
      substitutions,
      access: this.accessAt(scope, project, access.call),
    });
    if (!type) return undefined;
    return declaration.valueNamespaceRestrictions?.includes('const')
      ? { type, isConstant: true, constantValue: declaration.constantValue }
      : { type };
  }

  /** Each part binds its own base list in its enclosing declaration scope.
   * An interface in the constructor's part does not displace a class base in another part. */
  private partialBase(
    parts: readonly SymbolDefinition[],
    owner: Project,
    access: AccessSite,
  ): BoundName | undefined {
    const bases = parts.flatMap((part) => this.baseBindings(part, owner, access.call));
    if (bases.some((base) => !base)) return undefined;
    const classes = bases.filter((base) =>
      base?.types?.some((part) => part.type === 'Class' || part.type === 'Record'),
    );
    const [first, ...rest] = classes;
    return first && rest.every((other) => other && this.sameImport(first, other, owner, access))
      ? first
      : undefined;
  }

  private constructionName(raw: string, start: NameScope, owner: Project, access: AccessSite) {
    const form = access.call.site.constructorInitializer;
    if (form === 'self') return member(this.space(owner), start.path);
    if (form !== 'base') return this.lookup(raw, start, owner, false, access);
    const parts = access.compilation?.types.get(start.path) ?? [];
    if (parts.length > 1) return this.partialBase(parts, owner, access);
    // A type in the class body can shadow the name used in its own base list.
    return this.lookup(raw, start.parent ?? start, owner, false, access);
  }

  private hasOnlyImplicitBase(start: NameScope, owner: Project, access: AccessSite): boolean {
    const parts = access.compilation?.types.get(start.path);
    return (
      !!parts?.length &&
      parts.every(
        (part) =>
          (part.type === 'Class' || part.type === 'Record') &&
          this.baseBindings(part, owner, access.call).length === 0,
      )
    );
  }

  private missingConstructor(
    raw: string,
    start: NameScope,
    owner: Project,
    call: ConstructorCallSite,
  ) {
    if (call.site.constructorInitializer)
      return constructorRefusal('constructor initializer target is unavailable', [], 'unknown');
    const { rooted, alias, path } = writtenCsharpTypePath(raw);
    if (rooted || alias || path.includes('.')) return undefined;
    const detail = this.staticMiss({
      start,
      owner,
      head: path,
      rest: [],
      space: this.space(owner),
      insideDirective: false,
    });
    return detail ? constructorRefusal(detail) : undefined;
  }

  private operandConstruction(
    start: NameScope,
    owner: Project,
    call: ConstructorCallSite,
    position: SourcePosition,
    depth: number,
  ): ReceiverMemberResolution | undefined {
    const file = this.files.get(start.file);
    if (!file || depth >= 12) return undefined;
    const site = constructionAt(file, position);
    if (!site) return undefined;
    const scope = csharpNameScopes(file).get(site.inScope);
    if (!scope) return undefined;
    const results =
      this.operandConstructions.get(site) ??
      new Map<Project, ReceiverMemberResolution | undefined>();
    if (results.has(owner)) return results.get(owner);
    // Mark an active (source position, compilation) so recursive local evidence cannot re-enter it.
    this.operandConstructions.set(site, results);
    results.set(owner, undefined);
    const result = this.staticTarget(
      site.rawQualifiedName ?? site.name,
      scope,
      owner,
      { ...call, site },
      depth + 1,
    );
    if ((result?.kind ?? 'unknown') === 'unknown') results.delete(owner);
    else results.set(owner, result);
    return result;
  }

  private staticTarget(
    raw: string,
    start: NameScope,
    owner: Project,
    call: ConstructorCallSite,
    operandDepth = 0,
  ): ReceiverMemberResolution | undefined {
    const access = this.accessAt(start, owner, call);
    const bound = this.constructionName(raw, start, owner, access);
    if (bound === null) return constructorRefusal('ambiguous imported type', [], 'ambiguous');
    if (
      call.site.constructorInitializer === 'base' &&
      (bound?.types?.every((part) => part.type === 'Interface') ||
        (raw === 'base' && this.hasOnlyImplicitBase(start, owner, access)))
    ) {
      // An interface-only class base list leaves the direct base as System.Object.
      return call.site.arity
        ? constructorRefusal('constructor argument count')
        : constructorRefusal('implicit base constructor has no source definition', [], 'unknown');
    }
    if (!bound?.types) return this.missingConstructor(raw, start, owner, call);
    const parent = bound.space.local?.types.get(parentName(bound.path));
    // Inside the imported type's own declaration, lexical lookup finds it before the directive.
    if (
      !operandDepth &&
      !call.site.constructorInitializer &&
      !parent &&
      !bound.viaStaticImport &&
      !this.needsConstructorConversions(call, start) &&
      !needsNumericRanking(bound.types, call)
    )
      return undefined;
    if (!typeAccessible(bound, access)) return constructorRefusal('inaccessible type', bound.types);
    const substitutions = new Map<string, string>();
    const bindings = new Map<string, TypeArgument>();
    const detail =
      nonconstructibleType(bound.types, call.site.constructorInitializer !== undefined) ??
      this.typeArgumentFailure(bound, owner, access, { substitutions, bindings });
    if (detail) return constructorRefusal(detail, bound.types);
    const site: ArgumentLocation = { start, owner, access, insideDirective: false };
    return selectImportedConstructor(
      bound.types,
      call,
      accessDomain(bound, access),
      this.conversionContext(site, { bound, substitutions, bindings, operandDepth }),
    );
  }

  private conversionContext(
    site: ArgumentLocation,
    construction?: {
      bound: BoundName;
      substitutions: ReadonlyMap<string, string>;
      bindings: ReadonlyMap<string, TypeArgument>;
      operandDepth: number;
    },
  ): ConstructorTypeContext {
    const { start, owner, access } = site;
    const { call } = access;
    const bindings = construction?.bindings ?? new Map<string, TypeArgument>();
    const location = (name: string, formalOwner?: SymbolDefinition) =>
      this.conversionLocation(name, site, construction?.bound, bindings, formalOwner);
    return {
      substitutions: construction?.substitutions ?? new Map(),
      nativeIntegerType: (name, formalOwner) => {
        const use = location(name, formalOwner);
        if (!use) return undefined;
        const alias = this.conversionType(name, use, true);
        if (alias) return alias.predefinedType;
        const native = this.nativeArgument(name, use);
        return typeof native === 'string' ? undefined : native.identity;
      },
      isBuiltinType: (name, expectedType, formalOwner) => {
        const expected = expectedType ?? name;
        if (expected !== name || expected === frameworkGuid)
          return (
            this.conversionType(name, location(name, formalOwner), true)?.predefinedType ===
            expected
          );
        const type = this.isValueTypeArgument(name, site, 0);
        return typeof type !== 'string' && type.identity === name;
      },
      collectionTypeOf: (name, formalOwner) =>
        this.collectionType(name, location(name, formalOwner)),
      typeOf: (name, formalOwner) => {
        const type = this.conversionType(name, location(name, formalOwner));
        return type && !type.path.includes('`') ? type.types : undefined;
      },
      closedTypeOf: (name, formalOwner) =>
        this.closedConversionType(name, location(name, formalOwner)),
      directBases: (declaration) => this.directBases(declaration, call),
      frameworkBases: (declaration) => this.frameworkBases(declaration, call),
      argumentValue: (lookup) => this.argumentValue(lookup, start, owner, access),
      classParameterIdentity: (name) => classParameterIdentity(call, name),
      sourceConstruction: (position) =>
        this.operandConstruction(start, owner, call, position, construction?.operandDepth ?? 0),
    };
  }

  /** Only a delegation cycle containing this caller invalidates its initializer.
   * Other constructors can still bind to a declaration in an invalid program. */
  private recursiveDelegation(
    target: SymbolDefinition,
    owner: Project,
    call: ConstructorCallSite,
  ): boolean {
    const source = constructorAtSite(call.site, call);
    if (!source) return false;
    let checked = this.delegationCycles.get(owner);
    if (!checked) {
      checked = new Map();
      this.delegationCycles.set(owner, checked);
    }
    const cached = checked.get(source.nodeId);
    if (cached !== undefined) return cached;
    const visited = new Set([source.nodeId]);
    let next: SymbolDefinition | undefined = target;
    while (next && !visited.has(next.nodeId) && !checked.has(next.nodeId)) {
      visited.add(next.nodeId);
      next = this.delegatedConstructor(next, owner, call);
    }
    let inCycle = false;
    for (const id of visited) {
      inCycle ||= id === next?.nodeId;
      checked.set(id, inCycle);
    }
    return checked.get(source.nodeId) === true;
  }

  private delegatedConstructor(
    from: SymbolDefinition,
    owner: Project,
    call: ConstructorCallSite,
  ): SymbolDefinition | undefined {
    const file = this.files.get(from.filePath);
    if (!file) return undefined;
    const site = thisDelegations(file, call).get(from.nodeId);
    const scope = site && csharpNameScopes(file).get(site.inScope);
    if (!site || !scope) return undefined;
    const result = this.staticTarget(site.name, scope, owner, { ...call, site });
    return result?.kind === 'resolved' ? result.definition : undefined;
  }

  private staticConstruction(
    raw: string,
    start: NameScope,
    owners: readonly Project[],
    call: ConstructorCallSite,
  ): QualifiedConstructorResult | undefined {
    if (isTypeParameterCall(call)) {
      return {
        resolution: constructorRefusal(
          'type parameter has no single source constructor',
          [],
          'unknown',
        ),
      };
    }
    const targets = new Map<string, SymbolDefinition>();
    for (const owner of owners) {
      const decision = this.staticTarget(raw, start, owner, call);
      if (!decision) return undefined;
      if (decision.kind !== 'resolved') return { resolution: decision };
      if (
        call.site.constructorInitializer === 'self' &&
        this.recursiveDelegation(decision.definition, owner, call)
      )
        return {
          resolution: constructorRefusal('recursive constructor initializer', [
            decision.definition,
          ]),
        };
      targets.set(decision.definition.nodeId, decision.definition);
    }
    const [definition, ...additionalTargets] = targets.values();
    return { resolution: { kind: 'resolved', definition }, additionalTargets };
  }

  private lookup(
    raw: string,
    start: NameScope,
    owner: Project,
    insideDirective = false,
    access?: AccessSite,
    space = this.space(owner),
  ): BoundName | null | undefined {
    const written = writtenCsharpTypePath(raw);
    const { alias, rooted, path } = written;
    const [head, ...rest] = path.split('.');
    if (rooted)
      return bindTypeArguments(
        descend({ path: '', space }, [head, ...rest]),
        written,
        start,
        insideDirective,
      );
    const query: Query = { alias, head, rest, space, owner, start, insideDirective, access };
    for (let scope: NameScope | undefined = start; scope; scope = scope.parent) {
      const step = this.lookupScope(scope, query);
      if (step) return bindTypeArguments(step.result, written, start, insideDirective);
    }
    return undefined;
  }

  private lookupScope(scope: NameScope, query: Query): Step {
    const { alias, head, rest, space } = query;
    const visible = this.visibleImports(scope, query);
    const aliases = visible.filter(
      ({ directive }) =>
        directive.kind === 'alias' && canonicalName(directive.localName) === (alias ?? head),
    );
    const direct = alias === undefined ? member(space, joinName(scope.path, head)) : undefined;
    if (aliases.length > 0) return { result: this.viaAlias(aliases, direct, query) };
    if (alias !== undefined) return undefined;
    if (direct !== undefined) return { result: descend(direct, rest) };
    const inherited = this.inheritedNested(scope, query);
    if (inherited !== undefined) return { result: descend(inherited, rest) };
    const imported = this.viaImports(visible, query);
    if (imported !== undefined) return { result: imported && descend(imported, rest) };
    return viaEnclosingNamespaces(scope, query);
  }

  private visibleImports(scope: NameScope, query: Query): DirectiveSite[] {
    const globals = query.space.local?.globals ?? [];
    const imports =
      scope.kind === 'Module'
        ? [...scope.imports.filter(({ directive }) => !directive.global), ...globals]
        : scope.imports;
    // A using directive only sees sibling extern aliases. Its enclosing scopes remain visible.
    return query.insideDirective && scope === query.start
      ? imports.filter(({ directive }) => directive.externalAlias)
      : imports;
  }

  private viaAlias(
    aliases: readonly DirectiveSite[],
    direct: BoundName | null | undefined,
    { alias, head, rest, owner, space }: Query,
  ): BoundName | null | undefined {
    if (aliases.length !== 1 || direct !== undefined) return null;
    const target = this.directiveTarget(aliases[0], owner, space);
    if (
      alias !== undefined &&
      (target?.types || target?.predefinedType || target?.frameworkCollection)
    )
      return null;
    return descend(target, alias === undefined ? rest : [head, ...rest]);
  }

  private importedType(
    site: DirectiveSite,
    { head, owner, space }: Query,
  ): BoundName | null | undefined {
    if (site.directive.kind !== 'namespace') return undefined;
    const target = this.directiveTarget(site, owner, space);
    if (
      !target ||
      Boolean(target.types || target.frameworkCollection || target.predefinedType) !==
        Boolean(site.directive.importsMembers)
    )
      return undefined;
    const type = descend(target, [head]);
    if (!type?.types && !type?.frameworkCollection && !type?.predefinedType)
      return type === null ? null : undefined;
    return { ...type, viaStaticImport: site.directive.importsMembers };
  }

  /** Inaccessible types do not compete with accessible imports at the same lexical tier. */
  private viaImports(
    visible: readonly DirectiveSite[],
    query: Query,
  ): BoundName | null | undefined {
    let imported: BoundName | undefined;
    let inaccessible: BoundName | undefined;
    for (const site of visible) {
      const type = this.importedType(site, query);
      if (type === null) return null;
      if (!type) continue;
      if (query.access && !typeAccessible(type, query.access)) {
        inaccessible ??= type;
        continue;
      }
      if (imported && !this.sameImport(imported, type, query.owner, query.access)) return null;
      imported = type;
    }
    if (imported && inaccessible?.viaStaticImport) return { ...imported, viaStaticImport: true };
    return imported ?? inaccessible;
  }

  private sameImport(a: BoundName, b: BoundName, owner: Project, access?: AccessSite): boolean {
    if (a.predefinedType || b.predefinedType) return a.predefinedType === b.predefinedType;
    if (a.frameworkCollection || b.frameworkCollection)
      return a.frameworkCollection === b.frameworkCollection && a.path === b.path;
    return sameConstruction(a, b, (arg, app) => {
      if (!access) return undefined;
      const domain = this.accessAt(app.scope, owner, access.call);
      const actual = this.isValueTypeArgument(
        arg,
        { start: app.scope, owner, access: domain, insideDirective: app.insideDirective },
        0,
      );
      return typeof actual === 'string' ? undefined : actual.identity;
    });
  }
}

/** A dotted namespace declaration introduces implicit enclosing namespaces. */
function viaEnclosingNamespaces(scope: NameScope, { head, rest, space }: Query): Step {
  if (scope.kind !== 'Namespace') return undefined;
  for (let ns = parentName(scope.path); ns && ns !== scope.parent?.path; ns = parentName(ns)) {
    const ancestor = member(space, joinName(ns, head));
    if (ancestor !== undefined) return { result: descend(ancestor, rest) };
  }
  return undefined;
}

function addDelegates(
  compilation: Compilation,
  file: ParsedFile,
  scopes: ReadonlyMap<ScopeId, NameScope>,
): void {
  for (const scope of file.scopes) {
    const lexical = scopes.get(scope.id);
    if (!lexical) continue;
    for (const def of scope.ownedDefs) {
      if (def.type === 'Delegate' && def.qualifiedName) {
        addType(compilation, joinName(lexical.path, classSegment(def, def.qualifiedName)), def);
      }
    }
  }
}

function visibleTypeAlias(scope: NameScope, name: string, globals?: readonly Directive[]): boolean {
  const matches = (directive: Directive) =>
    directive.kind === 'alias' && canonicalName(directive.localName) === name;
  for (let at: NameScope | undefined = scope; at; at = at.parent) {
    if (at.imports.some(({ directive }) => !directive.global && matches(directive))) return true;
  }
  return globals?.some(matches) === true;
}

/** Resolve every partial declaration and every written base in its own lexical
 * and assembly context, including generic arity on enclosing types. */
export function createCsharpInvocationTypeNames(
  files: readonly ParsedFile[],
  config?: CsharpResolutionConfig,
) {
  const projects = config?.constructorProjects;
  const names = new CsharpConstructorNames(files, projects, config, true);
  const owners = new Map<string, NameScope>();
  const parsed = new Map(files.map((file) => [file.filePath, file]));
  const cachedParts = new Map<string, readonly SymbolDefinition[] | undefined>();
  const genericNames = new Set<string>();
  for (const file of files) {
    for (const scope of csharpNameScopes(file).values()) {
      if (scope.kind !== 'Class' || !scope.def) continue;
      owners.set(scope.def.nodeId, scope);
      if (scope.def.typeParameters?.length && scope.def.qualifiedName)
        genericNames.add(classSegment(scope.def, scope.def.qualifiedName));
    }
  }
  function sourcePartsAt(filePath: string, id: ScopeId, raw: string) {
    const file = parsed.get(filePath);
    const scope = file && csharpNameScopes(file).get(id);
    const groups = scope && names.typeDeclarations(raw, scope);
    if (!groups) return undefined;
    return groups.length === 1 ? groups[0] : [];
  }
  function exceptionAt(raw: string, filePath: string, id: ScopeId) {
    const file = parsed.get(filePath);
    const scope = file && csharpNameScopes(file).get(id);
    if (!scope || listParametersAt(file, id)?.has(canonicalName(raw))) return undefined;
    return names.frameworkBinding(raw, scope, exceptionTypes);
  }
  function lookup(owner: SymbolDefinition, spelling: string) {
    const scope = owners.get(owner.nodeId);
    const groups = scope && names.typeDeclarations(spelling, scope);
    return groups?.length === 1 ? groups[0] : undefined;
  }
  return {
    lookup,
    lookupAt(
      filePath: string | undefined,
      id: ScopeId,
      spelling: string,
      owner?: SymbolDefinition,
    ) {
      const file = filePath === undefined ? undefined : parsed.get(filePath);
      const scope = owner ? owners.get(owner.nodeId) : file && csharpNameScopes(file).get(id);
      const groups = scope && names.typeDeclarations(spelling, scope);
      if (groups === null || (groups && groups.length > 1)) return null;
      return groups?.[0];
    },
    // Resolve in the argument or parameter scope. Contextual native names can
    // denote user types. A generic definition alone cannot prove identity.
    frameworkScalarAt(raw: string, filePath: string, id: ScopeId) {
      const file = parsed.get(filePath);
      const scope = file && csharpNameScopes(file).get(id);
      if (!scope || listParametersAt(file, id)?.has(canonicalName(raw))) return undefined;
      if (isCsharpNativeInteger(raw)) return names.predefinedKeyword(raw, scope);
      const identity = names.frameworkIdentity(raw, scope);
      if (!identity || identity.includes('`')) return undefined;
      return csharpSystemKeyword(identity) ?? identity;
    },
    isFrameworkArray(owner: SymbolDefinition, name: string) {
      const scope = owners.get(owner.nodeId);
      return !!scope && names.frameworkIdentity(name, scope) === 'System.Array';
    },
    isArrayInterface(owner: SymbolDefinition, name: string) {
      const scope = owners.get(owner.nodeId);
      const identity = scope && names.frameworkIdentity(name, scope);
      return !!identity && arrayInterfaces.has(identity);
    },
    isFrameworkStringInterface(owner: SymbolDefinition, name: string) {
      const scope = owners.get(owner.nodeId);
      if (!scope) return false;
      const identity = names.frameworkIdentity(name, scope);
      if (!identity) return false;
      const required = stringInterfaces.get(identity);
      if (!required) return required === '';
      const [argument] = typeApplicationArguments(name.slice(name.indexOf('<'))) ?? [];
      if (!argument) return false;
      const raw = required === 'string' ? argument.replace(/\?$/u, '') : argument;
      return raw === required || names.frameworkKeyword(raw, scope) === required;
    },
    arrayCollection(owner: SymbolDefinition, name: string) {
      const scope = owners.get(owner.nodeId);
      const identity = scope && names.frameworkIdentity(name, scope);
      return identity && arrayCollections.has(identity) ? identity : undefined;
    },
    isFrameworkObject(owner: SymbolDefinition, name: string) {
      const scope = owners.get(owner.nodeId);
      return !!scope && names.isFrameworkObject(name, scope);
    },
    sourcePartsAt,
    frameworkExceptionConversion(
      from: string,
      callerFile: string,
      caller: ScopeId,
      to: string,
      declarationFile: string,
      declaration: ScopeId,
    ): boolean {
      const actual = exceptionAt(from, callerFile, caller);
      const target = exceptionAt(to, declarationFile, declaration);
      if (target === exceptionDefinition)
        return (
          actual === argumentExceptionDefinition ||
          actual === systemExceptionDefinition ||
          actual === target
        );
      if (target === systemExceptionDefinition)
        return actual === argumentExceptionDefinition || actual === target;
      return target === argumentExceptionDefinition && actual === target;
    },
    constructedPartsAt(filePath: string, id: ScopeId, raw: string) {
      if (!raw.includes('<')) return undefined;
      const path = writtenCsharpTypePath(raw).path;
      if (!genericNames.has(path.slice(path.lastIndexOf('.') + 1))) return undefined;
      return sourcePartsAt(filePath, id, raw);
    },
    span(type: string, filePath: string, scope: ScopeId) {
      const file = parsed.get(filePath);
      return file && spanInScope(type, file, scope, names);
    },
    receiverAlias(filePath: string, id: ScopeId, raw: string) {
      const name = canonicalName(raw);
      if (!names.aliasNames.has(name)) return undefined;
      const file = parsed.get(filePath);
      const scope = file && csharpNameScopes(file).get(id);
      if (!scope || !visibleTypeAlias(scope, name, names.globalUsings(filePath, 'alias')))
        return undefined;
      const groups = names.typeDeclarations(raw, scope);
      const parts = groups?.length === 1 ? groups[0] : undefined;
      return parts?.length === 1 ? parts[0] : null;
    },
    runtimeTypeAt(raw: string, filePath: string, id: ScopeId): boolean {
      const file = parsed.get(filePath);
      const scope = file && csharpNameScopes(file).get(id);
      if (!scope || listParametersAt(file, id)?.has(canonicalName(raw))) return false;
      return names.frameworkBinding(raw, scope, reflectionTypes) === runtimeTypeDefinition;
    },
    typeofOperand(raw: string, filePath: string, id: ScopeId): true | SymbolDefinition | undefined {
      if (isCsharpReservedTypeKeyword(raw)) return true;
      const file = parsed.get(filePath);
      const scope = file && csharpNameScopes(file).get(id);
      if (!scope) return undefined;
      if (listParametersAt(file, id)?.has(canonicalName(raw))) return true;
      const groups = names.typeDeclarations(raw, scope);
      if (groups?.length !== 1 || groups[0].length !== 1) return undefined;
      const definition = groups[0][0];
      const parent = owners.get(definition.nodeId)?.parent;
      if (
        (parent?.kind === 'Module' || parent?.kind === 'Namespace') &&
        !definition.typeParameters?.length
      )
        return definition;
      return undefined;
    },
    typeParameterAt(filePath: string, scope: ScopeId, name: string) {
      const file = parsed.get(filePath);
      return file && listParametersAt(file, scope)?.get(canonicalName(name));
    },
    frameworkKeyword(owner: SymbolDefinition, name: string) {
      const scope = owners.get(owner.nodeId);
      return scope && names.frameworkKeyword(name, scope);
    },
    predefinedKeyword(owner: SymbolDefinition, name: string) {
      const scope = owners.get(owner.nodeId);
      return scope && names.predefinedKeyword(name, scope);
    },
    typeParameter(owner: SymbolDefinition, name: string) {
      for (let scope = owners.get(owner.nodeId); scope; scope = scope.parent) {
        if (scope.def?.typeParameters?.some((p) => canonicalName(p.name) === name)) return true;
      }
      return false;
    },
    nested(owner: SymbolDefinition, name: string) {
      const scope = owners.get(owner.nodeId);
      return scope && lookup(owner, 'global::' + scope.path + '.' + name);
    },
    parts(owner: SymbolDefinition) {
      if (!cachedParts.has(owner.nodeId)) {
        const scope = owners.get(owner.nodeId);
        cachedParts.set(owner.nodeId, scope && lookup(owner, 'global::' + scope.path));
      }
      return cachedParts.get(owner.nodeId);
    },
    sameAssembly(declaration: string, caller: string): boolean | undefined {
      if (!projects || declaration === caller) return true;
      const declarations = projects.owners(declaration);
      const callers = projects.owners(caller);
      if (!declarations?.length || !callers?.length) return undefined;
      const assemblies = new Set(declarations);
      if (callers.every((id) => assemblies.has(id))) return true;
      return callers.some((id) => assemblies.has(id)) ? undefined : false;
    },
  };
}

const constructorNames = new WeakMap<readonly ParsedFile[], CsharpConstructorNames>();

export function constructorNamesFor(files: readonly ParsedFile[], config?: CsharpResolutionConfig) {
  let names = constructorNames.get(files);
  if (!names) {
    names = new CsharpConstructorNames(files, config?.constructorProjects, config);
    constructorNames.set(files, names);
  }
  return names;
}

function namesFor(files: readonly ParsedFile[], config: unknown): CsharpConstructorNames {
  return constructorNamesFor(files, config as CsharpResolutionConfig | undefined);
}

export function csharpTypeDeclarations(
  raw: string,
  file: ParsedFile,
  id: ScopeId,
  files: readonly ParsedFile[],
  config: unknown,
): readonly (readonly SymbolDefinition[])[] | undefined {
  const scope = csharpNameScopes(file).get(id);
  const parts = scope && namesFor(files, config).typeDeclarations(raw, scope);
  if (parts === undefined) return undefined;
  return parts ?? [];
}

type BaseSite = { scope: NameScope; raw: string | undefined };
type BaseDeclarations = Map<string, BaseSite[]>;

/** Preserve each base at its declaration so lexical aliases and project ownership
 * are resolved there, including intermediate bases and parts of partial types. */
function inheritedTypeNames(files: readonly ParsedFile[], contents: ReadonlyMap<string, string>) {
  const nested = new Set<string>();
  const bases: BaseDeclarations = new Map();
  for (const file of files) {
    const scopes = csharpNameScopes(file);
    for (const scope of new Set(scopes.values())) {
      if (scope.kind === 'Class' && scope.parent?.kind === 'Class')
        nested.add(scope.path.slice(scope.path.lastIndexOf('.') + 1));
    }
    addBaseDeclarations(file, scopes, contents, bases);
  }
  return { nested, bases };
}

function addBaseDeclarations(
  file: ParsedFile,
  scopes: ReadonlyMap<ScopeId, NameScope>,
  contents: ReadonlyMap<string, string>,
  bases: BaseDeclarations,
): void {
  const sites = file.referenceSites.filter((site) => site.kind === 'inherits');
  if (!sites.length) return;
  const lines = contents.get(file.filePath)?.split('\n');
  for (const site of sites) {
    const scope = scopes.get(site.inScope);
    if (!scope?.def) continue;
    const declarations = bases.get(scope.def.nodeId) ?? [];
    const { startLine, endLine, startCol, endCol } = site.atRange;
    // A multiline or primary-constructor base can remain unknown.
    const raw = startLine === endLine ? lines?.[startLine - 1]?.slice(startCol, endCol) : undefined;
    declarations.push({ scope, raw: site.rawQualifiedName ?? raw });
    bases.set(scope.def.nodeId, declarations);
  }
}

export function compilationGlobalUsings(files: readonly ParsedFile[], config: unknown) {
  if (!files.some((file) => file.parsedImports.some((imp) => imp.global))) return undefined;
  const names = namesFor(files, config);
  return (path: string) => names.globalUsings(path);
}

export const OPEN_LIST_ELEMENT = 'type-parameter:';
export interface ScopedTypeParameter {
  owner: SymbolDefinition;
  identity: string;
}
const listParameters = new WeakMap<
  ParsedFile,
  Map<ScopeId, ReadonlyMap<string, ScopedTypeParameter>>
>();

function listParametersAt(
  file: ParsedFile,
  id: ScopeId,
): ReadonlyMap<string, ScopedTypeParameter> | undefined {
  let scopes = listParameters.get(file);
  if (!scopes) {
    scopes = new Map();
    for (const scope of file.scopes) {
      const parent = scope.parent && scopes.get(scope.parent);
      const generic =
        scope.kind === 'Function'
          ? scope.ownedDefs.find((def) => def.type === 'Method' || def.type === 'Function')
          : declaredName(scope);
      if (generic?.typeParameters) {
        const parameters = new Map(parent || []);
        for (const param of generic.typeParameters) {
          const name = canonicalName(param.name);
          parameters.set(name, {
            owner: generic,
            identity: OPEN_LIST_ELEMENT + generic.nodeId + ':' + name,
          });
        }
        scopes.set(scope.id, parameters);
      } else if (parent) scopes.set(scope.id, parent);
    }
    listParameters.set(file, scopes);
  }
  return scopes.get(id);
}

export function couldBeFrameworkList(type: string): boolean {
  return /(?:^|[.:])@?List\s*</u.test(type);
}

/** A namespace, alias or type parameter can shadow the written framework name. */
export function frameworkObjectAt(
  raw: string,
  file: ParsedFile,
  id: ScopeId,
  files: readonly ParsedFile[],
  config: unknown,
): 'object' | SymbolDefinition | undefined {
  const name = raw.replace(/\?$/u, '');
  const scope = csharpNameScopes(file).get(id);
  if (!scope || listParametersAt(file, id)?.has(canonicalName(name.split('.', 1)[0]))) return;
  const names = namesFor(files, config);
  if (names.isFrameworkObject(name, scope)) return 'object';
  const parts = names.typeDeclarations(name, scope);
  if (parts?.length === 1 && parts[0].length === 1) return parts[0][0];
}

export function frameworkListElement(
  raw: string,
  file: ParsedFile,
  id: ScopeId,
  files: readonly ParsedFile[],
  config: unknown,
): string | undefined {
  if (!couldBeFrameworkList(raw)) return undefined;
  const scope = csharpNameScopes(file).get(id);
  return scope && namesFor(files, config).listElement(raw, scope, listParametersAt(file, id));
}

function spanInScope(
  raw: string,
  file: ParsedFile,
  id: ScopeId,
  names: CsharpConstructorNames,
): FrameworkSpan | undefined {
  const match = /(?:^|[.:])@?(?:ReadOnly)?Span\s*<\s*(\w+)\s*>$/u.exec(raw);
  if (!match || !isCsharpReservedTypeKeyword(match[1]) || match[1] === 'void') return undefined;
  const scope = csharpNameScopes(file).get(id);
  return scope && names.span(raw, match[1], scope);
}

/** Use the same project, import and arity lookup as other framework types.
 * A user delegate named Func can put its parameters in a different order. */
export function frameworkDelegateInputs(
  raw: string,
  file: ParsedFile,
  id: ScopeId,
  files: readonly ParsedFile[],
  config: unknown,
): readonly string[] | undefined {
  const type = withoutTypeComments(raw).trim().replace(/\?$/u, '');
  const args = typeApplicationArguments(type);
  const scope = csharpNameScopes(file).get(id);
  if (!args || !scope) return;
  const def = namesFor(files, config).frameworkBinding(type, scope, frameworkDelegates);
  if (def === funcDefinition) return args.slice(0, -1);
  return def === actionDefinition ? args : undefined;
}

export function frameworkSpanType(
  raw: string,
  file: ParsedFile,
  id: ScopeId,
  files: readonly ParsedFile[],
  config: unknown,
): FrameworkSpan | undefined {
  return spanInScope(raw, file, id, namesFor(files, config));
}

export function unclaimedCsharpContextualType(
  name: string,
  file: ParsedFile,
  id: ScopeId | undefined,
  files: readonly ParsedFile[],
  config: unknown,
  contents: ReadonlyMap<string, string>,
): boolean {
  if (!id || listParametersAt(file, id)?.has(canonicalName(name))) return false;
  const scope = csharpNameScopes(file).get(id);
  return Boolean(scope && namesFor(files, config).contextualTypeUnclaimed(name, scope, contents));
}

export const resolveCsharpQualifiedConstructor: NonNullable<
  ScopeResolver['resolveQualifiedConstructor']
> = (ctx) => {
  const scope = ctx.callerScope && csharpNameScopes(ctx.callerParsed).get(ctx.callerScope);
  if (!scope) return undefined;
  const config = ctx.resolutionConfig as CsharpResolutionConfig | undefined;
  return constructorNamesFor(ctx.workspaceParsedFiles, config).targets(
    ctx.rawQualifiedName,
    scope,
    ctx.call,
  );
};

export function csharpOverrideTypeNeedsScope(type: string): boolean {
  if (csharpFrameworkTypeNeedsScope(type)) return true;
  if (type.includes('?') && /(?<![\p{ID_Continue}.@:])\b(?:string|object)\s*\?/u.test(type))
    return true;
  if (!type.includes('(')) return false;
  const mode = csharpParameterMode.exec(type)?.[0] ?? '';
  let localName = false;
  const shape = renderCsharpHeritageType(type.slice(mode.length), (name) => {
    if (!isStableCsharpTypeName(name)) localName = true;
    return { name };
  });
  return shape !== undefined && localName;
}
