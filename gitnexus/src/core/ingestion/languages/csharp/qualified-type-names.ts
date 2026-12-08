import { selectImportedConstructor } from './constructor-overload.js';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';
import { csharpParameterMode, renderCsharpHeritageType } from './heritage-type-shape.js';
import { canonicalName, csharpSystemKeyword, isCsharpReservedTypeKeyword } from './identifiers.js';
import { extractTemplateArguments } from '../../utils/template-arguments.js';
import {
  accessibleDeclaration,
  constructorRefusal,
  nonconstructibleType,
  type ConstructorAccess,
} from './constructor-access.js';
import type { CsharpConstructorProjects } from './constructor-projects.js';
import type { CsharpResolutionConfig } from './resolution-config.js';
import type { CsharpParsedImport } from './interpret.js';
import type {
  ConstructorCallSite,
  QualifiedConstructorResult,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import type { ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { isOverloadableCallable } from '../../utils/callable-labels.js';
import { isClassLike } from '../../scope-resolution/scope/walkers.js';

function isTypeDef(def: SymbolDefinition): boolean {
  return isClassLike(def.type) || def.type === 'Enum';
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

interface PathState {
  path: string;
  depth: number;
  arity: number;
}

function advancePath(state: PathState, token: string): void {
  const { depth } = state;
  if (token === '<') {
    state.depth++;
    if (depth === 0) state.arity = 1;
  } else if (token === '>' && depth > 0) {
    state.depth--;
    if (depth === 1) state.path += '`' + state.arity;
  } else if (depth === 0) {
    state.path += token;
  } else if (token === ',' && depth === 1) {
    state.arity++;
  } else if (token === '(' || token === '[') {
    state.depth++;
  } else if (token === ')' || token === ']') {
    state.depth--;
  }
}

/** Metadata names preserve the arity of each segment, including enclosing generic types. */
function writtenCsharpTypePath(raw: string): { alias?: string; rooted: boolean; path: string } {
  const name = raw.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|\s+/gu, '');
  const qualifier = /^(@?[\p{ID_Continue}\\]+)::/u.exec(name);
  const state: PathState = { path: '', depth: 0, arity: 0 };
  for (const token of name.slice(qualifier?.[0].length ?? 0)) advancePath(state, token);
  return {
    rooted: qualifier?.[1] === 'global',
    alias: qualifier ? canonicalName(qualifier[1]) : undefined,
    path: state.path.split('.').map(canonicalName).join('.'),
  };
}

type Directive = CsharpParsedImport;
type Project = string | undefined;
interface Compilation {
  readonly types: Map<string, SymbolDefinition[]>;
  readonly namespaces: Set<string>;
  readonly globals: DirectiveSite[];
}
interface DirectiveSite {
  readonly directive: Directive;
  readonly scope: NameScope;
}
interface NameSpace {
  readonly local?: Compilation;
  readonly references: readonly Compilation[];
}
interface BoundName {
  readonly path: string;
  readonly space: NameSpace;
  /** Absent for a namespace. Multiple declarations may form one partial type. */
  readonly types?: readonly SymbolDefinition[];
  readonly viaStaticImport?: boolean;
  readonly inherited?: boolean;
}

const joinName = (prefix: string, name: string) => (prefix ? prefix + '.' + name : name);
const parentName = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('.')));

interface NameScope {
  readonly path: string;
  readonly file: string;
  readonly parent?: NameScope;
  readonly kind: 'Class' | 'Namespace' | 'Module';
  readonly def?: SymbolDefinition;
  readonly namespace: string;
  readonly imports: DirectiveSite[];
}

const scopeCache = new WeakMap<ParsedFile, ReadonlyMap<ScopeId, NameScope>>();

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

function csharpNameScopes(parsed: ParsedFile): ReadonlyMap<ScopeId, NameScope> {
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
  return undefined;
}

function descend(
  base: BoundName | null | undefined,
  names: readonly string[],
): BoundName | null | undefined {
  for (const name of names) {
    if (!base) return base;
    base = member(base.space, joinName(base.path, name));
  }
  return base;
}

function addScope(compilation: Compilation, scope: NameScope): void {
  if (scope.kind === 'Class' && scope.def) {
    const parts = compilation.types.get(scope.path);
    if (parts) parts.push(scope.def);
    else compilation.types.set(scope.path, [scope.def]);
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

interface AccessSite extends Omit<ConstructorAccess, 'sameAssembly'> {
  readonly compilation?: Compilation;
  readonly call: ConstructorCallSite;
}

const withoutArity = (path: string) => path.replace(/`\d+$/u, '');

function accessDomain(bound: BoundName, access: AccessSite): ConstructorAccess {
  return { ...access, sameAssembly: bound.space.local === access.compilation };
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
function isTypeParameterCall({ site, scopes }: ConstructorCallSite): boolean {
  if (site.rawQualifiedName) return false;
  const name = canonicalName(site.name);
  let scope = scopes.scopeTree.getScope(site.inScope);
  while (scope) {
    const owner =
      scope.kind === 'Function'
        ? scope.ownedDefs.find((def) => isOverloadableCallable(def.type))
        : declaredName(scope);
    if (owner?.typeParameters?.some((p) => canonicalName(p.name) === name)) return true;
    scope = scope.parent === null ? undefined : scopes.scopeTree.getScope(scope.parent);
  }
  return false;
}

function violatesTypeConstraint(part: SymbolDefinition, index: number, value: boolean): boolean {
  const name = part.typeParameters?.[index]?.name;
  if (!name) return false;
  const constraints = part.templateConstraints as
    | { valueParameters?: string[]; referenceParameters?: string[] }
    | undefined;
  const wrongKind = value ? constraints?.referenceParameters : constraints?.valueParameters;
  return wrongKind?.includes(name) === true;
}

/** A lexical scope either ends the lookup with a result or defers to its parent. */
type Step = { readonly result: BoundName | null | undefined } | undefined;

/** Lookup is ordered by lexical scope. Once the head binds, a missing member ends lookup. */
class CsharpConstructorNames {
  private readonly compilations = new Map<Project, Compilation>();
  private readonly typeScopes = new Map<string, NameScope>();
  private readonly genericTypeNames = new WeakMap<Compilation, Set<string>>();
  /** A file whose project membership is unknown may declare any type a lookup misses. */
  private readonly unknownMembership: boolean;

  constructor(
    files: readonly ParsedFile[],
    private readonly projects?: CsharpConstructorProjects,
  ) {
    this.unknownMembership = projects?.opaque === true;
    for (const file of files) {
      const owners = this.ownersOf(file.filePath);
      if (!owners) this.unknownMembership = true;
      for (const owner of owners ?? []) this.add(owner, file);
    }
  }

  /** A file is part of every compilation that includes it. Without projects there is one. */
  private ownersOf(file: string): readonly Project[] | undefined {
    return this.projects ? this.projects.owners(file) : [undefined];
  }

  private add(owner: Project, file: ParsedFile): void {
    let compilation = this.compilations.get(owner);
    if (!compilation) {
      compilation = { types: new Map(), namespaces: new Set(), globals: [] };
      this.compilations.set(owner, compilation);
    }
    for (const scope of new Set(csharpNameScopes(file).values())) {
      addScope(compilation, scope);
      if (scope.kind === 'Class' && scope.def) this.typeScopes.set(scope.def.nodeId, scope);
    }
  }

  private space(owner: Project, alias = 'global'): NameSpace {
    const references: Compilation[] = [];
    if (owner !== undefined && this.projects) {
      for (const ref of this.projects.references(owner, alias)) {
        const compilation = this.compilations.get(ref);
        if (compilation) references.push(compilation);
      }
    }
    return { local: alias === 'global' ? this.compilations.get(owner) : undefined, references };
  }

  private directiveTarget(site: DirectiveSite, owner: Project): BoundName | null | undefined {
    const { directive, scope } = site;
    if (directive.kind !== 'alias' && directive.kind !== 'namespace') return undefined;
    if (directive.externalAlias)
      return { path: '', space: this.space(owner, canonicalName(directive.localName)) };
    return this.lookup(directive.writtenTarget ?? directive.targetRaw, scope, owner, true);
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
    const staticImports = this.seesStaticImport(start);
    if (bare && !staticImports) return undefined;
    const owners = this.ownersOf(start.file);
    if (
      !owners?.length ||
      owners.some((owner) => owner !== undefined && this.projects?.inputsUnknown(owner))
    )
      return undefined;
    if (staticImports && call) {
      const construction = this.staticConstruction(raw, start, owners, call);
      if (construction || bare) return construction;
    }
    return this.declaredTargets(raw, start, owners, bare);
  }

  private declaredTargets(
    raw: string,
    start: NameScope,
    owners: readonly Project[],
    bare: boolean,
  ): readonly (readonly SymbolDefinition[])[] | undefined {
    const types = new Map<string, readonly SymbolDefinition[]>();
    for (const owner of owners) {
      const bound = this.lookup(raw, start, owner);
      if (bound === null) return [];
      if (bare && !bound?.viaStaticImport) return undefined;
      if (bound?.types) types.set(bound.types.map((def) => def.nodeId).join('|'), bound.types);
    }
    return types.size === 0 && this.unknownMembership ? undefined : [...types.values()];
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
      if (nested !== undefined) return nested && { ...nested, inherited: true };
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
    start: NameScope,
    owner: Project,
    access: AccessSite,
  ): boolean | undefined {
    if (isCsharpReservedTypeKeyword(arg) && arg !== 'void')
      return arg !== 'object' && arg !== 'string';
    const type = this.lookup(arg, start, owner);
    if (!type?.types || !typeAccessible(type, access)) return undefined;
    return type.types[0].type === 'Struct' || type.types[0].type === 'Enum';
  }

  private typeArgumentFailure(
    raw: string,
    bound: BoundName,
    start: NameScope,
    owner: Project,
    access: AccessSite,
  ): string | undefined {
    const args = extractTemplateArguments(raw);
    if (!args) return raw.includes('<') ? 'type argument is unresolved' : undefined;
    for (const [index, arg] of args.entries()) {
      const value = this.isValueTypeArgument(arg, start, owner, access);
      if (value === undefined) return 'type argument is unresolved';
      if (bound.types?.some((part) => violatesTypeConstraint(part, index, value)))
        return 'type argument violates its constraint';
    }
    if (
      bound.types?.some((part) =>
        part.valueNamespaceRestrictions?.includes('other generic constraints'),
      )
    )
      return 'generic constraints are unverified';
    return undefined;
  }

  private staticTarget(
    raw: string,
    start: NameScope,
    owner: Project,
    call: ConstructorCallSite,
  ): ReceiverMemberResolution | undefined {
    const { rooted, alias, path } = writtenCsharpTypePath(raw);
    const bare = !rooted && !alias && !path.includes('.');
    const access = this.accessAt(start, owner, call);
    const bound = this.lookup(raw, start, owner, false, access);
    if (bound === null) return constructorRefusal('ambiguous imported type', [], 'ambiguous');
    if (!bound?.types) {
      const detail =
        bare &&
        this.staticMiss({
          start,
          owner,
          head: path,
          rest: [],
          space: this.space(owner),
          insideDirective: false,
        });
      return detail ? constructorRefusal(detail) : undefined;
    }
    if (bare && !bound.viaStaticImport && !bound.inherited) return undefined;
    const parent = bound.space.local?.types.get(parentName(bound.path));
    if (!parent && !bound.viaStaticImport) return undefined;
    if (!typeAccessible(bound, access)) return constructorRefusal('inaccessible type', bound.types);
    const detail =
      nonconstructibleType(bound.types) ??
      this.typeArgumentFailure(raw, bound, start, owner, access);
    if (detail) return constructorRefusal(detail, bound.types);
    return selectImportedConstructor(bound.types, call, accessDomain(bound, access));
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
  ): BoundName | null | undefined {
    const { alias, rooted, path } = writtenCsharpTypePath(raw);
    const [head, ...rest] = path.split('.');
    const space = this.space(owner);
    if (rooted) return descend({ path: '', space }, [head, ...rest]);
    const query: Query = { alias, head, rest, space, owner, start, insideDirective, access };
    for (let scope: NameScope | undefined = start; scope; scope = scope.parent) {
      const step = this.lookupScope(scope, query);
      if (step) return step.result;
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
    { alias, head, rest, owner }: Query,
  ): BoundName | null | undefined {
    if (aliases.length !== 1 || direct !== undefined) return null;
    const target = this.directiveTarget(aliases[0], owner);
    if (alias !== undefined && target?.types) return null;
    return descend(target, alias === undefined ? rest : [head, ...rest]);
  }

  private importedType(site: DirectiveSite, { head, owner }: Query): BoundName | null | undefined {
    if (site.directive.kind !== 'namespace') return undefined;
    const target = this.directiveTarget(site, owner);
    if (!target || Boolean(target.types) !== Boolean(site.directive.importsMembers))
      return undefined;
    const type = member(target.space, joinName(target.path, head));
    if (!type?.types) return type === null ? null : undefined;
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
      if (imported && imported.types !== type.types) return null;
      imported = type;
    }
    if (imported && inaccessible?.viaStaticImport) return { ...imported, viaStaticImport: true };
    return imported ?? inaccessible;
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

const constructorNames = new WeakMap<readonly ParsedFile[], CsharpConstructorNames>();

export const resolveCsharpQualifiedConstructor: NonNullable<
  ScopeResolver['resolveQualifiedConstructor']
> = (ctx) => {
  const scope = ctx.callerScope && csharpNameScopes(ctx.callerParsed).get(ctx.callerScope);
  if (!scope) return undefined;
  let names = constructorNames.get(ctx.workspaceParsedFiles);
  if (!names) {
    const config = ctx.resolutionConfig as CsharpResolutionConfig | undefined;
    names = new CsharpConstructorNames(ctx.workspaceParsedFiles, config?.constructorProjects);
    constructorNames.set(ctx.workspaceParsedFiles, names);
  }
  return names.targets(ctx.rawQualifiedName, scope, ctx.call);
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
