import { csharpParameterMode, renderCsharpHeritageType } from './heritage-type-shape.js';
import {
  CSHARP_PREDEFINED_TYPE_ALIASES,
  canonicalName,
  csharpSystemKeyword,
  isCsharpReservedTypeKeyword,
} from './identifiers.js';
import { repoPath, type CsharpConstructorProjects } from './constructor-projects.js';
import type { CsharpResolutionConfig } from './resolution-config.js';
import type { CsharpParsedImport } from './interpret.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import type { ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { isClassLike } from '../../scope-resolution/scope/walkers.js';
import { compareCodeUnits } from '../../../../lib/utils.js';
import type { FrameworkSpan } from './variadic-overloads.js';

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
// Only constructed-type evidence consults this reference. Normal source
// lookups continue to return source declarations exclusively.
const listDefinition: SymbolDefinition[] = [];
const frameworkLists: Compilation = {
  types: new Map([['System.Collections.Generic.List`1', listDefinition]]),
  namespaces: new Set(['System', 'System.Collections', 'System.Collections.Generic']),
  globals: [],
};

const readOnlySpanDefinition: SymbolDefinition[] = [];
const spanDefinition: SymbolDefinition[] = [];
const frameworkSpans: Compilation = {
  types: new Map([
    ['System.ReadOnlySpan`1', readOnlySpanDefinition],
    ['System.Span`1', spanDefinition],
  ]),
  namespaces: new Set(['System']),
  globals: [],
};

const runtimeTypeDefinition: SymbolDefinition[] = [];
const reflectionTypes: Compilation = {
  types: new Map([['System.Type', runtimeTypeDefinition]]),
  namespaces: new Set(['System']),
  globals: [],
};

const exceptionDefinition: SymbolDefinition[] = [];
const systemExceptionDefinition: SymbolDefinition[] = [];
const argumentExceptionDefinition: SymbolDefinition[] = [];
const exceptionTypes: Compilation = {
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
  types: new Map(
    Array.from(
      [...CSHARP_PREDEFINED_TYPE_ALIASES.values(), 'Array'],
      (name): [string, SymbolDefinition[]] => ['System.' + name, []],
    ),
  ),
  namespaces: new Set(['System', 'System.Collections', 'System.Collections.Generic']),
  globals: [],
};
for (const identity of arrayInterfaces) frameworkPrimitives.types.set(identity, []);

export interface DirectiveSite {
  readonly directive: Directive;
  readonly scope: NameScope;
}
interface NameSpace {
  readonly local?: Compilation;
  readonly references: readonly Compilation[];
  readonly framework?: Compilation;
}
interface BoundName {
  readonly path: string;
  readonly space: NameSpace;
  /** Absent for a namespace. Multiple declarations may form one partial type. */
  readonly types?: readonly SymbolDefinition[];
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
}

/** A lexical scope either ends the lookup with a result or defers to its parent. */
type Step = { readonly result: BoundName | null | undefined } | undefined;

/** Lookup is ordered by lexical scope. Once the head binds, a missing member ends lookup. */
class CsharpConstructorNames {
  /** A nested type can also be inherited; a namespace-only test cannot disprove its visibility. */
  readonly topLevelTypes = new Set<string>();
  readonly missingSources = new Set<Project>();
  readonly sourcesUnknown: boolean;
  private readonly compilations = new Map<Project, Compilation>();
  /** A file whose project membership is unknown may declare any type a lookup misses. */
  private readonly unknownMembership: boolean;
  private inheritance?: ReturnType<typeof inheritedTypeNames>;

  constructor(
    private readonly files: readonly ParsedFile[],
    private readonly projects?: CsharpConstructorProjects,
    config?: CsharpResolutionConfig,
    private readonly includeDelegates = false,
  ) {
    this.unknownMembership = projects?.opaque === true;
    this.sourcesUnknown = this.collectMissingSources(files, config);
    for (const file of files) {
      const scopes = new Set(csharpNameScopes(file).values());
      for (const scope of scopes) {
        if (scope.kind === 'Class' && scope.parent?.kind !== 'Class' && scope.def)
          this.topLevelTypes.add(scope.def.nodeId);
      }
      const owners = this.ownersOf(file.filePath);
      if (!owners) this.unknownMembership = true;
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

  private add(owner: Project, scopes: ReadonlySet<NameScope>, file: ParsedFile): void {
    let compilation = this.compilations.get(owner);
    if (!compilation) {
      compilation = { types: new Map(), namespaces: new Set(), globals: [] };
      this.compilations.set(owner, compilation);
    }
    for (const scope of scopes) addScope(compilation, scope);
    if (this.includeDelegates) addDelegates(compilation, file, csharpNameScopes(file));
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
      framework,
    };
  }

  globalDirectives(owner: Project): readonly DirectiveSite[] {
    return this.compilations.get(owner)?.globals ?? [];
  }

  directiveTarget(
    site: DirectiveSite,
    owner: Project,
    framework?: Compilation,
  ): BoundName | null | undefined {
    const { directive, scope } = site;
    if (directive.kind !== 'alias' && directive.kind !== 'namespace') return undefined;
    if (directive.externalAlias)
      return { path: '', space: this.space(owner, canonicalName(directive.localName)) };
    return this.lookup(
      directive.writtenTarget ?? directive.targetRaw,
      scope,
      owner,
      true,
      framework,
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
  targets(raw: string, start: NameScope): readonly (readonly SymbolDefinition[])[] | undefined {
    const owners = this.ownersOf(start.file);
    if (!owners?.length) return undefined;
    // Inputs the manifests do not show can add or remove a type, so no answer here is certain.
    if (owners.some((owner) => owner !== undefined && this.projects?.inputsUnknown(owner)))
      return undefined;
    const types = new Map<string, readonly SymbolDefinition[]>();
    for (const owner of owners) {
      const bound = this.lookup(raw, start, owner);
      if (bound === null) return [];
      // One entry per distinct type; compilations that bind the same declarations share it.
      if (bound?.types) types.set(bound.types.map((def) => def.nodeId).join('|'), bound.types);
    }
    return types.size === 0 && this.unknownMembership ? undefined : [...types.values()];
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
          : this.lookup(raw, start, owner, false, framework)?.types,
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
    if (this.lookup(raw, start, owner, false, frameworkLists)?.types !== listDefinition)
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
    this.inheritance ??= inheritedTypeNames(this.files, contents);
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
    for (const owner of owners) {
      const base = this.lookup(site.raw, site.scope.parent ?? site.scope, owner);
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
      const bound = this.lookup(raw, start, owner, false, frameworkPrimitives);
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

  private lookup(
    raw: string,
    start: NameScope,
    owner: Project,
    insideDirective = false,
    framework?: Compilation,
  ): BoundName | null | undefined {
    const { alias, rooted, path } = writtenCsharpTypePath(raw);
    const [head, ...rest] = path.split('.');
    const space = this.space(owner, 'global', framework);
    if (rooted) return descend({ path: '', space }, [head, ...rest]);
    const query: Query = { alias, head, rest, space, owner, start, insideDirective };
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
    const target = this.directiveTarget(aliases[0], owner, space.framework);
    if (alias !== undefined && target?.types) return null;
    return descend(target, alias === undefined ? rest : [head, ...rest]);
  }

  /** The type every namespace import supplies, null when two import different types. */
  private viaImports(
    visible: readonly DirectiveSite[],
    { head, owner, space }: Query,
  ): BoundName | null | undefined {
    let imported: BoundName | undefined;
    for (const site of visible) {
      if (site.directive.kind !== 'namespace') continue;
      const target = this.directiveTarget(site, owner, space.framework);
      if (!target || Boolean(target.types) !== Boolean(site.directive.importsMembers)) continue;
      const type = member(target.space, joinName(target.path, head));
      if (type === null) return null;
      if (!type?.types) continue;
      if (imported && imported.types !== type.types) return null;
      imported = type;
    }
    return imported;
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
  // A negative prefilter only. The declaring scope and compilation decide
  // whether an alias actually owns this receiver spelling.
  const aliasNames = new Set(
    files.flatMap((file) =>
      file.parsedImports
        .filter((imp) => imp.kind === 'alias')
        .map((imp) => canonicalName(imp.localName)),
    ),
  );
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
    const groups = scope && names.targets(raw, scope);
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
    const groups = scope && names.targets(spelling, scope);
    return groups?.length === 1 ? groups[0] : undefined;
  }
  return {
    lookup,
    lookupAt(filePath: string | undefined, id: ScopeId, spelling: string) {
      const file = filePath === undefined ? undefined : parsed.get(filePath);
      const scope = file && csharpNameScopes(file).get(id);
      const groups = scope && names.targets(spelling, scope);
      return groups?.length === 1 ? groups[0] : undefined;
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
      if (!aliasNames.has(name)) return undefined;
      const file = parsed.get(filePath);
      const scope = file && csharpNameScopes(file).get(id);
      if (!scope || !visibleTypeAlias(scope, name, names.globalUsings(filePath, 'alias')))
        return undefined;
      const groups = names.targets(raw, scope);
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
      const groups = names.targets(raw, scope);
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
  return constructorNamesFor(ctx.workspaceParsedFiles, config).targets(ctx.rawQualifiedName, scope);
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
