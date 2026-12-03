import { csharpParameterMode, renderCsharpHeritageType } from './heritage-type-shape.js';
import { canonicalName, csharpSystemKeyword, isCsharpReservedTypeKeyword } from './identifiers.js';
import type { CsharpConstructorProjects } from './constructor-projects.js';
import type { CsharpResolutionConfig } from './resolution-config.js';
import type { CsharpParsedImport } from './interpret.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import type { ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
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

/** Metadata names preserve the arity of each segment, including enclosing generic types. */
function writtenCsharpTypePath(raw: string): { alias?: string; rooted: boolean; path: string } {
  const name = raw.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|\s+/gu, '');
  const qualifier = /^(@?[\p{ID_Continue}\\]+)::/u.exec(name);
  const rest = name.slice(qualifier?.[0].length ?? 0);
  let path = '';
  let depth = 0;
  let arity = 0;
  for (const token of rest) {
    if (token === '<') {
      if (depth++ === 0) arity = 1;
    } else if (token === '>' && depth > 0) {
      if (--depth === 0) path += '`' + arity;
    } else if (depth === 0) {
      path += token;
    } else if (token === ',' && depth === 1) {
      arity++;
    } else if (token === '(' || token === '[') {
      depth++;
    } else if (token === ')' || token === ']') {
      depth--;
    }
  }
  return {
    rooted: qualifier?.[1] === 'global',
    alias: qualifier ? canonicalName(qualifier[1]) : undefined,
    path: path.split('.').map(canonicalName).join('.'),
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

function csharpNameScopes(parsed: ParsedFile): ReadonlyMap<ScopeId, NameScope> {
  const cached = scopeCache.get(parsed);
  if (cached) return cached;
  const scopes = new Map<ScopeId, NameScope>();
  for (const scope of parsed.scopes) {
    const parent = scope.parent === null ? undefined : scopes.get(scope.parent);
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
    if (!parent) continue;
    const def = scope.ownedDefs.find((d) =>
      scope.kind === 'Namespace' ? d.type === 'Namespace' : scope.kind === 'Class' && isTypeDef(d),
    );
    if (!def?.qualifiedName || (scope.kind !== 'Namespace' && scope.kind !== 'Class')) {
      scopes.set(scope.id, parent);
      continue;
    }
    const name =
      scope.kind === 'Namespace'
        ? writtenCsharpTypePath(def.qualifiedName).path
        : canonicalName(def.qualifiedName.slice(def.qualifiedName.lastIndexOf('.') + 1)) +
          (def.typeParameters?.length ? '`' + def.typeParameters.length : '');
    const path = joinName(parent.path, name);
    scopes.set(scope.id, {
      path,
      def,
      kind: scope.kind,
      parent,
      file: parsed.filePath,
      namespace: scope.kind === 'Namespace' ? path : parent.namespace,
      imports: [],
    });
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

/** Lookup is ordered by lexical scope. Once the head binds, a missing member ends lookup. */
class CsharpConstructorNames {
  private readonly compilations = new Map<Project, Compilation>();

  constructor(
    files: readonly ParsedFile[],
    private readonly projects?: CsharpConstructorProjects,
  ) {
    for (const file of files) {
      const owner = projects?.owner(file.filePath);
      if (projects && owner === undefined) continue;
      let compilation = this.compilations.get(owner);
      if (!compilation) {
        compilation = { types: new Map(), namespaces: new Set(), globals: [] };
        this.compilations.set(owner, compilation);
      }
      for (const scope of new Set(csharpNameScopes(file).values())) {
        if (scope.kind === 'Class' && scope.def) {
          const parts = compilation.types.get(scope.path);
          if (parts) parts.push(scope.def);
          else compilation.types.set(scope.path, [scope.def]);
        } else if (scope.kind === 'Namespace') {
          for (let ns = scope.path; ns && !compilation.namespaces.has(ns); ns = parentName(ns))
            compilation.namespaces.add(ns);
        }
        if (scope.kind === 'Module')
          compilation.globals.push(...scope.imports.filter(({ directive }) => directive.global));
      }
    }
  }

  private space(file: string, alias = 'global'): NameSpace {
    const owner = this.projects?.owner(file);
    const references: Compilation[] = [];
    if (owner !== undefined && this.projects) {
      for (const ref of this.projects.references(owner, alias)) {
        const compilation = this.compilations.get(ref);
        if (compilation) references.push(compilation);
      }
    }
    return { local: alias === 'global' ? this.compilations.get(owner) : undefined, references };
  }

  private directiveTarget(site: DirectiveSite): BoundName | null | undefined {
    const { directive, scope } = site;
    if (directive.kind !== 'alias' && directive.kind !== 'namespace') return undefined;
    if (directive.externalAlias)
      return { path: '', space: this.space(scope.file, canonicalName(directive.localName)) };
    return this.lookup(directive.writtenTarget ?? directive.targetRaw, scope, true);
  }

  lookup(raw: string, start: NameScope, insideDirective = false): BoundName | null | undefined {
    const { alias, rooted, path } = writtenCsharpTypePath(raw);
    const [head, ...rest] = path.split('.');
    const space = this.space(start.file);
    if (rooted) return descend({ path: '', space }, [head, ...rest]);
    const globals = space.local?.globals ?? [];
    for (let scope: NameScope | undefined = start; scope; scope = scope.parent) {
      const imports =
        scope.kind === 'Module'
          ? [...scope.imports.filter(({ directive }) => !directive.global), ...globals]
          : scope.imports;
      // A using directive only sees sibling extern aliases. Its enclosing scopes remain visible.
      const visible =
        insideDirective && scope === start
          ? imports.filter(({ directive }) => directive.externalAlias)
          : imports;
      const aliases = visible.filter(
        ({ directive }) =>
          directive.kind === 'alias' && canonicalName(directive.localName) === (alias ?? head),
      );
      const direct = alias === undefined ? member(space, joinName(scope.path, head)) : undefined;
      const [aliasSite] = aliases;
      if (aliasSite) {
        if (aliases.length !== 1 || direct !== undefined) return null;
        const target = this.directiveTarget(aliasSite);
        if (alias !== undefined && target?.types) return null;
        return descend(target, alias === undefined ? rest : [head, ...rest]);
      }
      if (alias !== undefined) continue;
      if (direct !== undefined) return descend(direct, rest);
      let imported: BoundName | undefined;
      for (const site of visible) {
        if (site.directive.kind !== 'namespace') continue;
        const target = this.directiveTarget(site);
        if (!target || Boolean(target.types) !== Boolean(site.directive.importsMembers)) continue;
        const type = member(target.space, joinName(target.path, head));
        if (type === null) return null;
        if (!type?.types) continue;
        if (imported && imported.types !== type.types) return null;
        imported = type;
      }
      if (imported) return descend(imported, rest);
      // A dotted namespace declaration introduces implicit enclosing namespaces.
      if (scope.kind === 'Namespace') {
        for (
          let ns = parentName(scope.path);
          ns && ns !== scope.parent?.path;
          ns = parentName(ns)
        ) {
          const ancestor = member(space, joinName(ns, head));
          if (ancestor !== undefined) return descend(ancestor, rest);
        }
      }
    }
    return undefined;
  }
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
  return names.lookup(ctx.rawQualifiedName, scope)?.types ?? [];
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
