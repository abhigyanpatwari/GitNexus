/**
 * Tag C# file-level type defs with their enclosing-namespace path on the
 * sidecar `namespacePrefix` field — WITHOUT touching `qualifiedName` (mutating
 * it corrupts simple-name heritage / base resolution; #2046 regression).
 *
 * `tagNamespacePrefixes` (shared) only reaches defs whose scope chain includes
 * a Namespace scope. C# file-scoped `namespace X;` gives the Namespace scope a
 * 1-line range, so top-level types land under the Module scope and are missed.
 * This pass covers both block- and file-scoped namespaces so the qualified
 * constructor resolver can break a same-tail collision (`new B.Foo()` with both
 * `A.Foo` and `B.Foo`) by matching the explicit qualifier against the sidecar.
 */
import { csharpParameterMode, renderCsharpHeritageType } from './heritage-type-shape.js';
import { csharpSystemKeyword, isCsharpReservedTypeKeyword } from './identifiers.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import type { ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { isClassLike } from '../../scope-resolution/scope/walkers.js';

function isTypeDef(def: SymbolDefinition): boolean {
  return isClassLike(def.type) || def.type === 'Enum';
}

export function populateCsharpNamespacePrefixes(parsed: ParsedFile): void {
  const scopesById = new Map<ScopeId, ParsedFile['scopes'][number]>();
  for (const scope of parsed.scopes) scopesById.set(scope.id, scope);

  // The file's declared namespace (file-scoped `namespace X;`). First Namespace
  // scope's own def qualifiedName; undefined when the file is namespace-free.
  const fileNamespace = ((): string | undefined => {
    for (const scope of parsed.scopes) {
      if (scope.kind !== 'Namespace') continue;
      const nsDef = scope.ownedDefs.find((d) => d.type === 'Namespace');
      const q = nsDef?.qualifiedName;
      if (q !== undefined && q.length > 0) return q;
    }
    return undefined;
  })();

  // Enclosing namespace path for a scope: nearest ancestor Namespace scope's
  // full qualifiedName, else the file-scoped namespace (Module-parented types).
  const namespaceOf = (scope: ParsedFile['scopes'][number]): string | undefined => {
    let parentId = scope.parent;
    while (parentId !== null) {
      const parent = scopesById.get(parentId);
      if (parent === undefined) break;
      if (parent.kind === 'Namespace') {
        const nsDef = parent.ownedDefs.find((d) => d.type === 'Namespace');
        const q = nsDef?.qualifiedName;
        if (q !== undefined && q.length > 0) return q;
      }
      if (parent.kind === 'Module') return fileNamespace;
      parentId = parent.parent;
    }
    return fileNamespace;
  };

  for (const scope of parsed.scopes) {
    if (scope.kind !== 'Class') continue;
    const prefix = namespaceOf(scope);
    if (prefix === undefined || prefix.length === 0) continue;
    for (const def of scope.ownedDefs) {
      if (!isTypeDef(def)) continue;
      if (def.namespacePrefix !== undefined) continue;
      const q = def.qualifiedName;
      if (q === prefix || (q !== undefined && q.startsWith(`${prefix}.`))) continue;
      def.namespacePrefix = prefix;
    }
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

/** A written type path with the syntax that changes what it names removed. */
interface CsharpWrittenTypePath {
  readonly path: string;
  /** `global::` makes the path relative to the global namespace. */
  readonly rooted: boolean;
  /** An extern alias (`X::Y`) names a reference the parse does not resolve. */
  readonly externAlias: boolean;
}

/** Drop generic arguments, including nested ones: `Gen.Bag<List<int>>` → `Gen.Bag`. */
function withoutCsharpGenericArguments(text: string): string {
  let depth = 0;
  let out = '';
  for (const character of text) {
    if (character === '<') {
      depth++;
    } else if (character === '>') {
      if (depth > 0) depth--;
    } else if (depth === 0) {
      out += character;
    }
  }
  return out;
}

/** Normalize a type path as written: no escapes, white space, generics or `global::`. */
function writtenCsharpTypePath(raw: string): CsharpWrittenTypePath {
  let text = raw.replaceAll(/\s+/g, '').replaceAll('@', '');
  const rooted = text.startsWith('global::');
  if (rooted) text = text.slice('global::'.length);
  const path = withoutCsharpGenericArguments(text);
  return { path, rooted, externAlias: !rooted && path.includes('::') };
}

/**
 * The names of a declaration that matter to a written path: its full spelling,
 * its namespace, and the part below the namespace (`Outer.Nested` for a nested
 * type, `Rect` for a top-level one).
 */
function csharpTypeNameParts(
  def: SymbolDefinition,
  simpleName: string,
): { readonly full: string; readonly namespace?: string; readonly remainder: string } | undefined {
  const name = withoutCsharpGenericArguments(
    (def.qualifiedName ?? simpleName).replaceAll(/\s+/g, '').replaceAll('@', ''),
  );
  if (name.length === 0) return undefined;
  const namespace = (def.namespacePrefix ?? '').replaceAll(/\s+/g, '').replaceAll('@', '');
  if (namespace.length === 0) return { full: name, remainder: name };
  const full =
    name === namespace || name.startsWith(`${namespace}.`) ? name : `${namespace}.${name}`;
  const remainder = full.startsWith(`${namespace}.`) ? full.slice(namespace.length + 1) : full;
  return { full, namespace, remainder };
}

/**
 * Namespace imports marked `global using` anywhere in the run. They apply to
 * every file of the compilation unit, so a call site cannot see them in its
 * own `parsedImports`.
 */
const workspaceGlobalNamespaceCache = new WeakMap<readonly ParsedFile[], ReadonlySet<string>>();

function workspaceGlobalNamespaces(
  parsedFiles: readonly ParsedFile[] | undefined,
): ReadonlySet<string> {
  if (parsedFiles === undefined) return new Set();
  const cached = workspaceGlobalNamespaceCache.get(parsedFiles);
  if (cached !== undefined) return cached;
  const namespaces = new Set<string>();
  for (const parsed of parsedFiles) {
    for (const imp of parsed.parsedImports) {
      if (imp.kind !== 'namespace' || imp.global !== true) continue;
      const target = writtenCsharpTypePath(imp.targetRaw).path;
      if (target.length > 0) namespaces.add(target);
    }
  }
  workspaceGlobalNamespaceCache.set(parsedFiles, namespaces);
  return namespaces;
}

/** The namespace spellings a namespace import adds when it is visible at the call site. */
function namespaceImportSpellings(
  parsed: ParsedFile,
  imp: ParsedFile['parsedImports'][number],
  callerScope: ScopeId | undefined,
  scopesById: () => ReadonlyMap<ScopeId, ParsedFile['scopes'][number]>,
): readonly string[] | undefined {
  if (imp.kind !== 'namespace') return undefined;
  if (imp.declaredAtScope !== undefined && callerScope !== undefined) {
    if (!isScopeWithin(imp.declaredAtScope, callerScope, scopesById())) return undefined;
  }
  const target = writtenCsharpTypePath(imp.targetRaw).path;
  if (target.length === 0) return undefined;
  // `using B;` inside `namespace N` names `N.B` when that namespace exists.
  return [...reachableCsharpTypePaths(target, namespaceAtImport(parsed, imp.declaredAtScope))];
}

/** The namespaces a call site can name: its own and its ancestors, plus visible `using` targets. */
function csharpNamespacesInScope(
  parsed: ParsedFile,
  callerScope: ScopeId | undefined,
  callerNamespace: string | undefined,
  workspaceParsedFiles?: readonly ParsedFile[],
): Set<string> {
  const namespaces = new Set<string>();
  if (callerNamespace !== undefined && callerNamespace.length > 0) {
    const parts = callerNamespace.split('.');
    for (let count = parts.length; count >= 1; count--) {
      namespaces.add(parts.slice(0, count).join('.'));
    }
  }
  let scopes: Map<ScopeId, ParsedFile['scopes'][number]> | undefined;
  const scopesById = (): ReadonlyMap<ScopeId, ParsedFile['scopes'][number]> =>
    (scopes ??= new Map(parsed.scopes.map((scope) => [scope.id, scope])));
  for (const imp of parsed.parsedImports) {
    const spellings = namespaceImportSpellings(parsed, imp, callerScope, scopesById);
    if (spellings === undefined) continue;
    for (const spelling of spellings) namespaces.add(spelling);
  }
  for (const namespace of workspaceGlobalNamespaces(workspaceParsedFiles)) {
    namespaces.add(namespace);
  }
  return namespaces;
}

/** Every namespace-relative spelling of `path` that the caller's namespace can reach. */
function reachableCsharpTypePaths(path: string, namespace: string | undefined): Set<string> {
  const reachable = new Set<string>([path]);
  if (namespace === undefined || namespace.length === 0) return reachable;
  const parts = namespace.split('.');
  for (let count = parts.length; count >= 1; count--) {
    reachable.add(`${parts.slice(0, count).join('.')}.${path}`);
  }
  return reachable;
}

/** A class scope's namespace sidecar; undefined is the global namespace. */
function classScopeCsharpNamespace(scope: ParsedFile['scopes'][number]): string | undefined {
  const namespace = scope.ownedDefs.find((def) => isClassLike(def.type))?.namespacePrefix;
  return namespace !== undefined && namespace.length > 0 ? namespace : undefined;
}

/** A namespace scope's declared name; undefined is the global namespace. */
function namespaceScopeCsharpName(scope: ParsedFile['scopes'][number]): string | undefined {
  const namespace = scope.ownedDefs.find((def) => def.type === 'Namespace')?.qualifiedName;
  return namespace !== undefined && namespace.length > 0 ? namespace : undefined;
}

function knownCsharpNamespace(namespace: string | undefined): {
  readonly known: true;
  readonly namespace?: string;
} {
  return namespace === undefined ? { known: true } : { known: true, namespace };
}

/**
 * The namespace a call site is in. A class's namespace sidecar is the exact
 * answer for a body nested in a namespace block or a file-scoped namespace;
 * the walk only has to reach the class. With no class, top-level statements
 * are in the global namespace, while a file with namespace declarations and
 * no enclosing class is a shape this walk cannot place — report it unknown so
 * the caller fails open rather than refusing a real edge.
 */
function callSiteCsharpNamespace(
  parsed: ParsedFile,
  callerScope: ScopeId | undefined,
): { readonly known: boolean; readonly namespace?: string } {
  if (callerScope === undefined) return { known: false };
  const scopesById = new Map(parsed.scopes.map((scope) => [scope.id, scope]));
  let scope = scopesById.get(callerScope);
  if (scope === undefined) return { known: false };
  const visited = new Set<ScopeId>();
  while (!visited.has(scope.id)) {
    visited.add(scope.id);
    if (scope.kind === 'Class') return knownCsharpNamespace(classScopeCsharpNamespace(scope));
    if (scope.kind === 'Namespace') return knownCsharpNamespace(namespaceScopeCsharpName(scope));
    if (scope.parent === null) break;
    const parent = scopesById.get(scope.parent);
    if (parent === undefined) return { known: false };
    scope = parent;
  }
  return { known: !parsed.scopes.some((candidate) => candidate.kind === 'Namespace') };
}

/** The namespace a `using` target is resolved in; undefined is the global namespace. */
function namespaceAtImport(
  parsed: ParsedFile,
  declaredAtScope: ScopeId | undefined,
): string | undefined {
  if (declaredAtScope === undefined) return undefined;
  const scope = parsed.scopes.find((candidate) => candidate.id === declaredAtScope);
  // A compilation-unit `using` is resolved in the global namespace, even when
  // another declaration in the file opens a namespace.
  if (scope?.kind === 'Module') return undefined;
  return callSiteCsharpNamespace(parsed, declaredAtScope).namespace;
}

/** Whether `scope` is `ancestor` or sits inside it. */
function isScopeWithin(
  ancestor: ScopeId,
  scope: ScopeId,
  scopesById: ReadonlyMap<ScopeId, ParsedFile['scopes'][number]>,
): boolean {
  const visited = new Set<ScopeId>();
  let current: ScopeId | null = scope;
  while (current !== null && !visited.has(current)) {
    if (current === ancestor) return true;
    visited.add(current);
    current = scopesById.get(current)?.parent ?? null;
  }
  return false;
}

type CsharpAliasImport = Extract<ParsedFile['parsedImports'][number], { kind: 'alias' }>;

/** A `using X = …` target and the namespace context its target resolves in. */
interface CsharpAliasTarget {
  readonly target: CsharpWrittenTypePath;
  /** Namespace the target is resolved in; undefined is the global namespace. */
  readonly declarationNamespace?: string;
  /** Namespace spellings visible where the alias was declared. */
  readonly declarationNamespaces: ReadonlySet<string>;
}

/** A visible alias target, with the rest of the written path joined to it. */
interface CsharpAliasResolution extends CsharpWrittenTypePath {
  /** The target as written, before the rest of the path. */
  readonly targetPath: string;
  readonly declarationNamespace?: string;
  readonly declarationNamespaces: ReadonlySet<string>;
}

/**
 * `global using X = …` targets by local name across a run. Only the parser's
 * `global` marker brings an alias here: a file-level `using` is local to its
 * file, and treating it as a workspace alias would refuse a real qualifier
 * that merely shares its name.
 */
const workspaceAliasCache = new WeakMap<
  readonly ParsedFile[],
  ReadonlyMap<string, readonly CsharpAliasTarget[]>
>();

function aliasTargetFor(
  parsed: ParsedFile,
  alias: CsharpAliasImport,
  workspaceParsedFiles?: readonly ParsedFile[],
): CsharpAliasTarget {
  const declarationNamespace = namespaceAtImport(parsed, alias.declaredAtScope);
  return {
    target: writtenCsharpTypePath(alias.targetRaw),
    ...(declarationNamespace !== undefined ? { declarationNamespace } : {}),
    declarationNamespaces: csharpNamespacesInScope(
      parsed,
      alias.declaredAtScope,
      declarationNamespace,
      workspaceParsedFiles,
    ),
  };
}

function workspaceAliasTargets(
  parsedFiles: readonly ParsedFile[] | undefined,
): ReadonlyMap<string, readonly CsharpAliasTarget[]> {
  if (parsedFiles === undefined) return new Map();
  const cached = workspaceAliasCache.get(parsedFiles);
  if (cached !== undefined) return cached;
  const targets = new Map<string, CsharpAliasTarget[]>();
  for (const parsed of parsedFiles) {
    for (const imp of parsed.parsedImports) {
      if (imp.kind !== 'alias' || imp.global !== true) continue;
      const list = targets.get(imp.localName) ?? [];
      list.push(aliasTargetFor(parsed, imp, parsedFiles));
      targets.set(imp.localName, list);
    }
  }
  workspaceAliasCache.set(parsedFiles, targets);
  return targets;
}

/** One resolution context; aliases with the same target and context are interchangeable. */
function aliasTargetKey(alias: CsharpAliasTarget): string {
  return JSON.stringify([
    alias.target.rooted,
    alias.target.path,
    alias.declarationNamespace ?? '',
    [...alias.declarationNamespaces].sort((a, b) => a.localeCompare(b)),
  ]);
}

/**
 * A `using X = …` target for the head of `path`, resolved from the caller's
 * own file when the directive is visible there, and from the workspace when
 * it is not (a `global using` in another file). Returns `null` when the head
 * is not an alias, `undefined` when the answer is not provable (aliases
 * disagree, an extern alias, or a chained alias), and the target otherwise.
 */
function visibleCsharpAlias(
  parsed: ParsedFile,
  path: string,
  callerScope: ScopeId | undefined,
  workspaceParsedFiles: readonly ParsedFile[] | undefined,
): CsharpAliasResolution | null | undefined {
  const head = path.split('.', 1)[0];
  if (head === undefined || head.length === 0) return null;
  const localAliases = parsed.parsedImports.filter(
    (imp): imp is CsharpAliasImport => imp.kind === 'alias' && imp.localName === head,
  );
  let scopesById: Map<ScopeId, ParsedFile['scopes'][number]> | undefined;
  const visible = localAliases.filter((alias) => {
    if (alias.declaredAtScope === undefined || callerScope === undefined) return true;
    scopesById ??= new Map(parsed.scopes.map((scope) => [scope.id, scope]));
    return isScopeWithin(alias.declaredAtScope, callerScope, scopesById);
  });
  if (visible.length > 1) return undefined;
  const local = visible[0];
  const targets =
    local !== undefined
      ? [aliasTargetFor(parsed, local, workspaceParsedFiles)]
      : workspaceAliasTargets(workspaceParsedFiles).get(head);
  if (targets === undefined || targets.length === 0) return null;
  const distinct = new Map(targets.map((target) => [aliasTargetKey(target), target] as const));
  if (distinct.size !== 1) return undefined;
  const target = distinct.values().next().value;
  if (target === undefined) return undefined;
  const rest = path.slice(head.length);
  const substituted: CsharpAliasResolution = {
    ...target.target,
    path: `${target.target.path}${rest}`,
    targetPath: target.target.path,
    ...(target.declarationNamespace !== undefined
      ? { declarationNamespace: target.declarationNamespace }
      : {}),
    declarationNamespaces: target.declarationNamespaces,
  };
  // A target the parse cannot resolve (an extern alias) keeps every candidate.
  if (substituted.externAlias || substituted.path.length === 0) return undefined;
  // `using A = X.Y; using T = A.B;` — the target's head names another alias,
  // which this one-level resolver cannot follow. Keep every candidate.
  const targetHead = substituted.targetPath.split('.', 1)[0];
  const targetIsAlias =
    targetHead !== undefined &&
    targetHead !== head &&
    (parsed.parsedImports.some((imp) => imp.kind === 'alias' && imp.localName === targetHead) ||
      workspaceAliasTargets(workspaceParsedFiles).has(targetHead));
  if (targetIsAlias) return undefined;
  return substituted;
}

/**
 * C# namespaces are not a suffix namespace index. `using TrackerPro;` imports
 * the types of TrackerPro, not the namespace name `TrackerPro`; `using A.B;`
 * does not make `B.Type` name `A.B.Type`; and `global::Rect` names `Rect` in
 * the global namespace, not a same-simple-name type in any namespace. Only an
 * exact path, a namespace alias, or a path relative to the caller's namespace
 * (or one of its ancestors) may name the candidate.
 */
export const isCsharpQualifiedConstructorTarget: NonNullable<
  ScopeResolver['isQualifiedConstructorTargetPlausible']
> = (ctx) => {
  const written = writtenCsharpTypePath(ctx.rawQualifiedName);
  if (written.externAlias) return true;
  const simpleName = written.path.split('.').pop() ?? '';
  const candidate = csharpTypeNameParts(ctx.candidate, simpleName);
  if (candidate === undefined) return true;
  // `global::Foo.Bar` names Foo.Bar from the global namespace. It bypasses
  // aliases and relative lookup entirely.
  if (written.rooted) return candidate.full === written.path;

  const caller = callSiteCsharpNamespace(ctx.callerParsed, ctx.callerScope);
  const alias = visibleCsharpAlias(
    ctx.callerParsed,
    written.path,
    ctx.callerScope,
    ctx.workspaceParsedFiles,
  );
  if (alias === undefined) return true;
  const path = alias?.path ?? written.path;
  if (path.length === 0) return true;
  if (candidate.full === path) return true;
  // An alias rooted with `global::` cannot be relative.
  if (alias?.rooted === true) return false;
  if (!caller.known) return true;
  const relativeNamespace = alias === null ? caller.namespace : alias.declarationNamespace;
  if (reachableCsharpTypePaths(path, relativeNamespace).has(candidate.full)) return true;
  // A qualified path also names a nested type through a type of an imported or
  // enclosing namespace (`using X; new Alias.Type()` → `X.Alias.Type`), while
  // the namespace imports themselves bind no namespace name (`using A.B;` does
  // not make `B.Type` mean `A.B.Type` outside `A`).
  if (candidate.namespace === undefined || candidate.namespace.length === 0) return false;
  const namespacesInScope =
    alias === null
      ? csharpNamespacesInScope(
          ctx.callerParsed,
          ctx.callerScope,
          caller.namespace,
          ctx.workspaceParsedFiles,
        )
      : alias.declarationNamespaces;
  return candidate.remainder === path && namespacesInScope.has(candidate.namespace);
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
