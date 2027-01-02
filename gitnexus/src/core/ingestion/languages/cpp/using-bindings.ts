import type {
  BindingRef,
  Capture,
  CaptureMatch,
  NameClaim,
  ParsedFile,
  ParsedImport,
  Range,
  Scope,
  ScopeId,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findClassBindingInScope, isClassLike } from '../../scope-resolution/scope/walkers.js';
import { isCppAnonymousNamespaceScope } from './file-local-linkage.js';
import { isCppInlineNamespaceScope } from './inline-namespaces.js';
import { cppTypeNameAt } from './member-lookup.js';
import {
  cppHeaderVisibleBefore,
  cppIncludeClosure,
  createIncludeClosure,
} from './include-closure.js';
import { isCppNamespaceQualifierShadowed } from './qualified-name-claims.js';
import { CPP_STANDARD_HEADERS } from './standard-headers.js';

/** Namespace lookup facts, deliberately distinct from preprocessor file imports. */
export interface CppUsingDeclaration {
  readonly namespace: string;
  readonly name?: string;
  readonly alias?: string;
  readonly range: Range;
}

const declarationsByFile = new Map<string, CppUsingDeclaration[]>();

export function clearCppUsingDeclarations(): void {
  declarationsByFile.clear();
}

export function resetCppUsingDeclarations(filePath: string): void {
  declarationsByFile.delete(filePath);
}

export function recordCppUsingDeclaration(filePath: string, capture: CaptureMatch): void {
  const namespace = capture['@import.source']?.text;
  const range = capture['@import.statement']?.range;
  if (namespace === undefined || range === undefined) return;
  const name = capture['@import.name']?.text;
  const declarations = declarationsByFile.get(filePath) ?? [];
  const alias = capture['@import.namespace-alias'] === undefined ? undefined : name;
  declarations.push({
    namespace,
    range,
    ...(alias === undefined ? (name === undefined ? {} : { name }) : { alias }),
  });
  declarationsByFile.set(filePath, declarations);
}

export function collectCppUsingDeclarations(filePath: string): readonly CppUsingDeclaration[] {
  return declarationsByFile.get(filePath) ?? [];
}

const compare = (
  a: Pick<Range, 'startLine' | 'startCol'>,
  b: Pick<Range, 'startLine' | 'startCol'>,
) => a.startLine - b.startLine || a.startCol - b.startCol;
const end = (range: Range) => ({ startLine: range.endLine, startCol: range.endCol });
const contains = (outer: Range, inner: Range): boolean =>
  compare(outer, inner) <= 0 && compare(end(inner), end(outer)) <= 0;

/** Claims attach to the same innermost capture range as the shared extractor. */
export function attachCppUsingClaims(captures: CaptureMatch[], filePath: string): void {
  const scopes = captures.flatMap((match) =>
    Object.values(match)
      .filter((capture) =>
        [
          '@scope.module',
          '@scope.namespace',
          '@scope.class',
          '@scope.function',
          '@scope.block',
        ].includes(capture.name),
      )
      .map((capture) => ({ match, capture })),
  );
  const byOwner = new Map<CaptureMatch, NameClaim[]>();
  const add = (claim: NameClaim, functionOnly = false, callable = false): void => {
    let owner: (typeof scopes)[number] | undefined;
    for (const candidate of scopes) {
      if (functionOnly && candidate.capture.name !== '@scope.function') continue;
      if (
        callable &&
        candidate.capture.name === '@scope.function' &&
        compare(candidate.capture.range, claim.range) === 0 &&
        compare(end(candidate.capture.range), end(claim.range)) === 0
      )
        continue;
      if (!contains(candidate.capture.range, claim.range)) continue;
      if (owner === undefined || contains(owner.capture.range, candidate.capture.range))
        owner = candidate;
    }
    if (owner === undefined) return;
    const claims = byOwner.get(owner.match) ?? [];
    // A namespace using-declaration extends the existing overload set, while a
    // block using-declaration still hides functions declared in outer scopes.
    if (
      callable &&
      owner.capture.name !== '@scope.namespace' &&
      !claims.some((existing) => existing.name === claim.name && existing.merge)
    )
      return;
    claims.push(claim);
    byOwner.set(owner.match, claims);
  };
  for (const declaration of collectCppUsingDeclarations(filePath)) {
    if (declaration.alias !== undefined || declaration.name === undefined) continue;
    add({
      name: declaration.name,
      range: declaration.range,
      kind: 'binding',
      merge: true,
      availableFrom: end(declaration.range),
      inactive: 'outer',
    });
  }
  for (const match of captures) {
    const variable = match['@declaration.variable'];
    const parameter = match['@type-binding.lexical-parameter'];
    const callable = match['@declaration.function'];
    const anchor = variable ?? parameter ?? callable;
    const name = parameter !== undefined ? match['@type-binding.name'] : match['@declaration.name'];
    if (anchor === undefined || name === undefined) continue;
    add(
      {
        name: name.text,
        range: anchor.range,
        kind: 'binding',
        availableFrom: end(name.range),
        inactive: 'outer',
        ...(callable === undefined ? {} : { merge: true }),
      },
      parameter !== undefined,
      callable !== undefined,
    );
  }
  for (const [match, claims] of byOwner) {
    const anchor = Object.values(match).find((capture) => capture.name.startsWith('@scope.'))!;
    (match as Record<string, Capture>)['@scope.name-claims'] = {
      name: '@scope.name-claims',
      range: anchor.range,
      text: JSON.stringify(claims),
    };
  }
}

function owningScope(parsed: ParsedFile, range: Range): Scope | undefined {
  let owner: Scope | undefined;
  for (const scope of parsed.scopes) {
    if (contains(scope.range, range) && (owner === undefined || contains(owner.range, scope.range)))
      owner = scope;
  }
  return owner;
}

interface NamespaceNode {
  readonly scope: Scope;
  readonly inlineChildren: NamespaceNode[];
  unnamedChildren?: NamespaceNode[];
  /** A::B introduces A, but B's members are not members of A. */
  readonly prefixOnly?: true;
}

function validUsingDeclaration(declaration: CppUsingDeclaration): boolean {
  const range = declaration?.range;
  if (typeof declaration?.namespace !== 'string' || !range) return false;
  const names = [declaration.name, declaration.alias];
  const coordinates = [range.startLine, range.startCol, range.endLine, range.endCol];
  return (
    names.every((name) => name === undefined || typeof name === 'string') &&
    coordinates.every((n) => Number.isSafeInteger(n) && n >= 0) &&
    range.startLine > 0 &&
    compare(range, end(range)) <= 0
  );
}

export function usingDeclarations(parsed: ParsedFile): readonly CppUsingDeclaration[] {
  const raw = (parsed.captureSideChannel as { usingDeclarations?: unknown } | undefined)
    ?.usingDeclarations;
  if (raw === undefined) return collectCppUsingDeclarations(parsed.filePath);
  return Array.isArray(raw) && raw.every(validUsingDeclaration) ? raw : [];
}

/** The names in declarations such as "namespace fs = std::filesystem". */
export function cppNamespaceAliasNames(files: readonly ParsedFile[]): ReadonlySet<string> {
  return new Set(
    files.flatMap((file) => usingDeclarations(file).flatMap(({ alias }) => alias ?? [])),
  );
}

// Unnamed namespaces contribute a real step to the enclosing scope walk.
export const CPP_UNNAMED_NAMESPACE = '<unnamed>';

/** A nested namespace specifier contributes several segments in one scope. */
export function cppNamespaceName(
  scope: Scope,
  purpose: 'lookup' | 'graph' = 'lookup',
): string | undefined {
  const name = scope.ownedDefs.find((def) => def.type === 'Namespace')?.qualifiedName;
  if (name) return name.slice(name.lastIndexOf('.') + 1);
  // Graph IDs distinguish unnamed blocks by ordinal. C++ lookup sees all
  // reopenings in the same enclosing namespace as a single scope.
  const segment = cppTypeNameAt(scope.filePath, scope.range)?.name;
  if (purpose === 'lookup' && segment?.startsWith('@anon')) return;
  return segment;
}

function namespaceSegment(scope: Scope): string | undefined {
  if (scope.kind !== 'Namespace') return;
  const name = cppNamespaceName(scope);
  if (name !== undefined) return name;
  if (isCppAnonymousNamespaceScope(scope.id)) return CPP_UNNAMED_NAMESPACE;
}

function registerNamespace(
  namespaces: Map<string, NamespaceNode[]>,
  path: string,
  node: NamespaceNode,
) {
  const register = (name: string, entry: NamespaceNode) => {
    const group = namespaces.get(name);
    if (group) group.push(entry);
    else namespaces.set(name, [entry]);
  };
  register(path, node);
  const { scope } = node;
  if (scope.kind !== 'Namespace') return;
  const nested = cppTypeNameAt(scope.filePath, scope.range)?.name;
  if (!nested) return;
  for (let dot = nested.indexOf('.'); dot >= 0; dot = nested.indexOf('.', dot + 1)) {
    const prefix = path.slice(0, path.length - nested.length + dot);
    register(prefix, { scope, inlineChildren: [], prefixOnly: true });
  }
}

function linkNamespaceChildren(nodes: ReadonlyMap<ScopeId, NamespaceNode>): void {
  for (const node of nodes.values()) {
    const { scope } = node;
    const parent = scope.parent && nodes.get(scope.parent);
    if (!parent) continue;
    if (isCppInlineNamespaceScope(scope.id)) parent.inlineChildren.push(node);
    else if (isCppAnonymousNamespaceScope(scope.id)) {
      parent.unnamedChildren ??= [];
      parent.unnamedChildren.push(node);
    }
  }
}

type Located = Pick<Scope, 'filePath' | 'range'>;
type IncludesOf = (file: ParsedFile) => Iterable<HeaderEvent>;

/** The first include of each file that reads a standard header which is not
 * indexed. Any other missing header does not show that ::std exists. A quoted
 * "vector" is the standard one if the project has no such file. */
function missingLibraryHeaders(
  parsedFiles: readonly ParsedFile[],
  includesOf: IncludesOf,
): Located[] {
  return parsedFiles.flatMap((file) => {
    const library = file.parsedImports.filter(
      (include) => include.kind === 'wildcard' && CPP_STANDARD_HEADERS.has(include.targetRaw ?? ''),
    );
    if (!library.length) return [];
    const found = new Set(Array.from(includesOf(file), ({ range }) => range.startLine));
    const range = library.find(({ atRange }) => atRange && !found.has(atRange.startLine))?.atRange;
    return range ? [{ filePath: file.filePath, range }] : [];
  });
}

/** The includes of a file that resolve to an indexed header. */
function resolvedIncludes(indexes: ScopeResolutionIndexes): IncludesOf {
  return function* ({ moduleScope }) {
    for (const edge of indexes.imports.edgesAt(moduleScope) ?? []) {
      if (edge.targetFile && edge.linkStatus !== 'unresolved' && edge.atRange) {
        yield { header: edge.targetFile, range: edge.atRange };
      }
    }
  };
}

function createNamespaceLookup(
  parsedFiles: readonly ParsedFile[],
  includesOf: IncludesOf,
  getScope: (id: ScopeId) => Scope | undefined,
) {
  const paths = new Map<ScopeId, string>();
  const nodes = new Map<ScopeId, NamespaceNode>();
  const namespaces = new Map<string, NamespaceNode[]>();
  const inlinePaths = new Map<string, Set<string>>();
  const namespacePath = (scope: Scope): string => {
    const cached = paths.get(scope.id);
    if (cached !== undefined) return cached;
    const parts: string[] = [];
    let current: Scope | undefined = scope;
    while (current !== undefined) {
      const name = namespaceSegment(current);
      if (name !== undefined) parts.unshift(name);
      current = current.parent === null ? undefined : getScope(current.parent);
    }
    const result = parts.join('.');
    paths.set(scope.id, result);
    return result;
  };
  for (const parsed of parsedFiles) {
    for (const scope of parsed.scopes) {
      if (scope.kind !== 'Namespace' && scope.kind !== 'Module') continue;
      const path = namespacePath(scope);
      if (path === '' && scope.kind !== 'Module') continue;
      const node: NamespaceNode = { scope, inlineChildren: [] };
      nodes.set(scope.id, node);
      registerNamespace(namespaces, path, node);
      if (isCppInlineNamespaceScope(scope.id)) {
        const parent = path.slice(0, Math.max(0, path.lastIndexOf('.')));
        const children = inlinePaths.get(parent) ?? new Set<string>();
        children.add(path);
        inlinePaths.set(parent, children);
      }
    }
  }
  linkNamespaceChildren(nodes);
  const libraryHeaders = missingLibraryHeaders(parsedFiles, includesOf);
  return { namespacePath, namespaces, inlinePaths, libraryHeaders };
}

type Nominations = Map<string, { target: string; block?: Scope }[]>;
// Only an absent name (undefined) permits lookup in an outer scope. A
// visible alias with an unindexed or ambiguous destination hides it (null).
type AliasLookup = (path: string) => string | null | undefined;

/** Resolve each part of an alias or using-directive where it is declared. Only the
 * first unqualified name can move up to an enclosing scope. A failed
 * suffix must not restart lookup at an unrelated outer namespace. */
function aliasDestination(
  parts: readonly string[],
  owner: Scope,
  {
    namespacePath,
    namespaces,
    inlinePaths,
    libraryHeaders,
  }: ReturnType<typeof createNamespaceLookup>,
  visible: (at: Located) => boolean,
  alias: AliasLookup,
  directives: Nominations,
  absolute: boolean,
) {
  let parent = absolute ? '' : namespacePath(owner);
  const deferred = new Map<string, Set<string>>();
  const child = (path: string, part: string) => (path ? path + '.' + part : part);
  const opened = (name: string) => namespaces.get(name)?.some(({ scope }) => visible(scope));
  // Inline namespaces contribute to the direct lookup set, even if an
  // enclosing namespace already contains a matching declaration.
  const inlineGroup = (path: string) => {
    const direct = new Set([path]);
    for (const scope of direct) {
      for (const inline of inlinePaths.get(scope) ?? []) {
        const isOpen = namespaces
          .get(inline)
          ?.some(({ scope }) => isCppInlineNamespaceScope(scope.id) && visible(scope));
        if (isOpen) direct.add(inline);
      }
    }
    return direct;
  };
  const nominate = (scope: string, path: string, unqualified: boolean, pending: Set<string>) => {
    const unnamed = child(scope, CPP_UNNAMED_NAMESPACE);
    if (opened(unnamed)) pending.add(unnamed);
    for (const { target, block } of directives.get(scope) ?? []) {
      if (block && (!unqualified || !activeBlock(block))) continue;
      // A sibling nominated by a using-directive contributes only
      // at the common ancestor during unqualified lookup.
      const common = unqualified ? commonNamespace(path, target) : path;
      if (common === path) {
        pending.add(target);
      } else {
        const group = deferred.get(common) ?? new Set<string>();
        group.add(target);
        deferred.set(common, group);
      }
    }
  };
  const directTarget = (name: string) => {
    const bound = alias(name);
    if (bound === null || bound === 'std') return bound;
    const target = bound ?? name;
    if (opened(target)) return target;
    // An unindexed library header still declares ::std. A using-directive can
    // make plain std ambiguous, but ::std finds this declaration first.
    if (name === 'std' && libraryHeaders.some(visible)) return name;
  };
  const lookup = (path: string, part: string, unqualified: boolean) => {
    const pending = new Set([path]);
    if (unqualified) deferred.get(path)?.forEach((target) => pending.add(target));
    let selected: string | undefined;
    for (const scope of pending) {
      const direct = inlineGroup(scope);
      let found = false;
      for (const current of direct) {
        const target = directTarget(child(current, part));
        if (target === undefined) continue;
        if (target === null || (selected !== undefined && selected !== target)) return null;
        selected = target;
        found = true;
      }
      if (found && !unqualified) continue;
      direct.forEach((current) => nominate(current, path, unqualified, pending));
    }
    return selected;
  };
  const activeBlock = (block: Scope) =>
    block.filePath === owner.filePath && contains(block.range, owner.range);
  let path = lookup(parent, parts[0], !absolute);
  while (path === undefined && parent && !absolute) {
    parent = parent.slice(0, Math.max(0, parent.lastIndexOf('.')));
    path = lookup(parent, parts[0], true);
  }
  // System headers may be unindexed. Only fall back after looking through
  // visible declarations and using-directives, preserving ambiguous results.
  if (path === undefined && parts[0] === 'std') path = 'std';
  for (let i = 1; path && i < parts.length; i++) path = lookup(path, parts[i], false);
  return path ?? undefined;
}

function usingTarget(
  declaration: CppUsingDeclaration | undefined,
  owner: Scope,
  lookup: ReturnType<typeof createNamespaceLookup>,
  visible: (at: Located) => boolean,
  alias: AliasLookup,
  directives?: Nominations,
) {
  if (!declaration) return;
  const { namespacePath, namespaces } = lookup;
  const spelling = declaration.namespace.trim();
  const parts = spelling
    .replace(/^::/, '')
    .split('::')
    .map((part) => part.trim());
  let prefix = spelling.startsWith('::') ? '' : namespacePath(owner);
  if (directives)
    return aliasDestination(
      parts,
      owner,
      lookup,
      visible,
      alias,
      directives,
      spelling.startsWith('::'),
    );
  const opened = (parent: string) => {
    let path = parent;
    for (const part of parts) {
      const name = path ? path + '.' + part : part;
      const bound = alias(name);
      if (bound === null) return null;
      path = bound ?? name;
    }
    if (namespaces.get(path)?.some(({ scope }) => visible(scope))) return path;
  };
  while (true) {
    const unnamed = prefix ? prefix + '.' + CPP_UNNAMED_NAMESPACE : CPP_UNNAMED_NAMESPACE;
    // An unresolved alias (null) still hides the next scope.
    for (const parent of [prefix, unnamed]) {
      const target = opened(parent);
      if (target !== undefined) return target ?? undefined;
    }
    if (prefix === '') return;
    prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf('.')));
  }
}

function appendUsingMembers(
  declaration: CppUsingDeclaration,
  scope: Scope,
  filePath: string,
  members: Map<string, BindingRef[]>,
) {
  // A named using snapshots the declarations visible at that point.
  const after = (ref: BindingRef) =>
    declaration.name !== undefined &&
    ref.def.filePath === filePath &&
    ref.declarationRange !== undefined &&
    compare(ref.declarationRange, declaration.range) > 0;

  const append = (name: string, refs: readonly BindingRef[]) => {
    const bucket = members.get(name) ?? [];
    for (const ref of refs) {
      if (ref.def.type === 'Namespace' || after(ref)) continue;
      if (!bucket.some((entry) => entry.def.nodeId === ref.def.nodeId)) bucket.push(ref);
    }
    if (bucket.length) members.set(name, bucket);
  };
  if (declaration.name !== undefined) {
    const refs = scope.bindings.get(declaration.name);
    if (refs) append(declaration.name, refs);
  } else {
    for (const [name, refs] of scope.bindings) append(name, refs);
  }
}

/** An unnamed namespace introduces an implicit using-directive. Search the
 * direct members of every reopening and its inline namespaces as one group. */
function appendUsingGroup(
  group: readonly NamespaceNode[],
  declaration: CppUsingDeclaration,
  filePath: string,
  visible: (scope: Scope) => boolean,
  members: Map<string, BindingRef[]>,
) {
  const pending = [...group];
  let unnamed: NamespaceNode[] | undefined;
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.prefixOnly || !visible(node.scope)) continue;
    pending.push(...node.inlineChildren);
    if (node.unnamedChildren) {
      unnamed ??= [];
      unnamed.push(...node.unnamedChildren);
    }
    appendUsingMembers(declaration, node.scope, filePath, members);
  }
  return unnamed;
}

function resolveUsingMembers(
  declaration: CppUsingDeclaration,
  owner: Scope,
  indexes: ScopeResolutionIndexes,
  lookup: ReturnType<typeof createNamespaceLookup>,
  targets: ReadonlyMap<CppUsingDeclaration, string | undefined>,
  aliases?: ReadonlyMap<string, NamespaceAliasTarget>,
) {
  const { filePath } = owner;
  const files = cppIncludeClosure(indexes)(filePath);
  // Named usings import a snapshot. Directives can see later extensions.
  const visible = (scope: Located) => {
    if (scope.filePath === filePath) return true;
    if (!declaration.name) return files.has(scope.filePath);
    return cppHeaderVisibleBefore(indexes, filePath, declaration.range.startLine, scope.filePath);
  };
  const target = targets.has(declaration)
    ? targets.get(declaration)
    : usingTarget(
        aliasContext(declaration, owner.id, indexes),
        owner,
        lookup,
        (scope) =>
          visible(scope) &&
          (scope.filePath !== filePath || compare(scope.range, declaration.range) <= 0),
        (path) => {
          const alias = aliases?.get(path);
          if (alias?.availableFrom && compare(alias.availableFrom, declaration.range) > 0) return;
          return alias?.target;
        },
      );
  return membersOfTarget(target, declaration, filePath, visible, lookup);
}

function membersOfTarget(
  target: string | undefined,
  declaration: CppUsingDeclaration,
  filePath: string,
  visible: (scope: Scope) => boolean,
  lookup: ReturnType<typeof createNamespaceLookup>,
) {
  if (target === undefined) return undefined;
  const members = new Map<string, BindingRef[]>();
  let group = lookup.namespaces.get(target);
  while (group) {
    group = appendUsingGroup(group, declaration, filePath, visible, members);
    // Qualified lookup stops at a direct declaration. A using-directive
    // also nominates the namespaces reached by its implicit directives.
    if (declaration.name !== undefined && members.size > 0) break;
  }
  return { target, members };
}

// Inheritance runs before ordinary namespace bindings are populated. Reuse
// the pre-finalize lookup and its include order for dependent base names.
function baseImports(lookup: ReturnType<typeof createNamespaceLookup>) {
  type Import = { at: Range; target?: string };
  const sources = new Map<string, Import[]>();
  const add = (file: string, owner: Scope, name: string, at: Range, target?: string) => {
    const key = `${file}\0${lookup.namespacePath(owner)}\0${name}`;
    const entries = sources.get(key) ?? [];
    entries.push({ at, target });
    sources.set(key, entries);
  };
  const importedAt = (file: string, path: string, name: string, before: Range) => {
    let target: string | undefined;
    for (const entry of sources.get(`${file}\0${path}\0${name}`) ?? []) {
      if (compare(end(entry.at), before) > 0) continue;
      const next = entry.target;
      if (next === undefined || (target !== undefined && next !== target)) return null;
      target = next;
    }
    return target;
  };
  return { add, importedAt };
}

interface NamedUsing {
  readonly name: string;
  readonly owner: Scope;
  readonly declaration: CppUsingDeclaration;
}

function namedUsingsByFile(parsedFiles: readonly ParsedFile[]) {
  const namedByFile = new Map<string, NamedUsing[]>();
  for (const parsed of parsedFiles) {
    const named: NamedUsing[] = [];
    for (const declaration of usingDeclarations(parsed)) {
      if (declaration.alias !== undefined) continue;
      const name = declaration.name;
      if (!name) continue;
      const owner = owningScope(parsed, declaration.range);
      if (owner?.kind === 'Module' || owner?.kind === 'Namespace')
        named.push({ name, owner, declaration });
    }
    if (named.length) namedByFile.set(parsed.filePath, named);
  }
  return namedByFile;
}

type ResolveInclude = (
  parsed: ParsedFile,
  imported: ParsedImport,
) => string | readonly string[] | null;

function headerGraph(parsedFiles: readonly ParsedFile[], resolveInclude: ResolveInclude) {
  const includes = new Map<string, HeaderEvent[]>();
  for (const parsed of parsedFiles) {
    const edges: HeaderEvent[] = [];
    for (const imported of parsed.parsedImports) {
      if (imported.kind !== 'wildcard' || imported.atRange === undefined) continue;
      const target = resolveInclude(parsed, imported);
      if (typeof target === 'string') edges.push({ header: target, range: imported.atRange });
    }
    includes.set(parsed.filePath, edges);
  }
  const visibleFiles = createIncludeClosure((filePath) =>
    (includes.get(filePath) ?? []).map((edge) => edge.header),
  );
  return { includes, visibleFiles };
}

function includeContext(
  parsedFiles: readonly ParsedFile[],
  { includes }: ReturnType<typeof headerGraph>,
  namedByFile: ReadonlyMap<string, readonly NamedUsing[]>,
) {
  const scopes = new Map(
    parsedFiles.flatMap((parsed) => parsed.scopes.map((scope) => [scope.id, scope] as const)),
  );
  const includesOf: IncludesOf = ({ filePath }) => includes.get(filePath) ?? [];
  const namespaceLookup = createNamespaceLookup(parsedFiles, includesOf, (id) => scopes.get(id));
  const order = orderedAliasDeclarations(
    parsedFiles,
    namespaceLookup.namespacePath,
    includesOf,
    namedByFile,
  );
  return { ...order, namespaceLookup, imports: baseImports(namespaceLookup) };
}

// Bind each named using while its include stack is still active. A later
// namespace reopening, even in the caller, cannot change an earlier import.
function includedUsingClaims(
  file: string,
  { namespaceLookup, events, imports }: ReturnType<typeof includeContext>,
) {
  const added: NameClaim[] = [];
  const seen = new Set<string>();
  const prior = new Map<string, string | null>();
  const alias = (path: string) => prior.get(path);
  for (const { site, at, visible, directives } of includedAliasSites(
    file,
    events,
    namespaceLookup,
    alias,
  )) {
    const { owner, declaration, qualifiedName } = site;
    const target = usingTarget(declaration, owner, namespaceLookup, visible, alias, directives);
    if (qualifiedName) prior.set(qualifiedName, target ?? null);
    const name = declaration.name;
    if (!name) continue;
    const resolved = membersOfTarget(target, declaration, owner.filePath, visible, namespaceLookup);
    const range = at ?? declaration.range;
    const imported = resolved?.members.has(name) ? target : undefined;
    if (!at || imported !== undefined) {
      imports.add(file, owner, name, range, imported);
      continue;
    }
    if (owner.kind !== 'Module') continue;
    const key = `${name}:${range.startLine}:${range.startCol}`;
    if (seen.has(key)) continue;
    seen.add(key);
    added.push({
      name,
      kind: 'blocked',
      merge: true,
      range,
      availableFrom: end(range),
      inactive: 'outer',
    });
  }
  return added;
}

function withIncludedClaims(parsed: ParsedFile, added: readonly NameClaim[]): ParsedFile {
  if (added.length === 0) return parsed;
  const module = parsed.scopes.find((scope) => scope.id === parsed.moduleScope);
  if (module === undefined) return parsed;
  const claims = [...(module.nameClaims ?? [])];
  // An inactive include claim must not erase earlier local declarations of
  // the same name. Give those bindings their existing declaration evidence;
  // the blocked include claim takes effect only at its later source position.
  for (const name of new Set(added.map((claim) => claim.name))) {
    for (const binding of module.bindings.get(name) ?? []) {
      const range = binding.declarationRange;
      if (
        range === undefined ||
        claims.some((claim) => claim.name === name && contains(claim.range, range))
      )
        continue;
      claims.push({
        name,
        kind: 'binding',
        merge: true,
        range,
        availableFrom: { startLine: range.startLine, startCol: range.startCol },
        inactive: 'outer',
      });
    }
  }
  // Extraction snapshots are frozen and may also live in the parse cache.
  // Replace only affected records before registries and ScopeTree are built.
  return {
    ...parsed,
    scopes: parsed.scopes.map((scope) =>
      scope.id === parsed.moduleScope ? { ...scope, nameClaims: [...claims, ...added] } : scope,
    ),
  };
}

/** Preserve unresolved header declarations in the ordinary pre-finalize scope facts. */
export function populateCppIncludedUsingClaims(
  parsedFiles: ParsedFile[],
  resolveInclude: ResolveInclude,
) {
  const namedByFile = namedUsingsByFile(parsedFiles);
  // Cross-file dependent bases also need include visibility, even in
  // a project with no using-declarations. Build the graph once,
  // on demand, and reuse the closure for the usual includes-first layout.
  let graph: ReturnType<typeof headerGraph> | undefined;
  const headers = () => (graph ??= headerGraph(parsedFiles, resolveInclude));
  const visibleAt = (file: string, at: Range): ReadonlySet<string> => {
    const { includes, visibleFiles } = headers();
    const edges = includes.get(file) ?? [];
    if (edges.every((edge) => compare(end(edge.range), at) <= 0)) return visibleFiles(file);
    const files = new Set([file]);
    for (const edge of edges) {
      if (compare(end(edge.range), at) > 0) continue;
      for (const header of visibleFiles(edge.header)) files.add(header);
    }
    return files;
  };
  if (namedByFile.size === 0) return { visibleAt, importedAt: undefined };
  const context = includeContext(parsedFiles, headers(), namedByFile);
  for (const [index, parsed] of parsedFiles.entries()) {
    if (!context.consumers.has(parsed.filePath)) continue;
    const claims = includedUsingClaims(parsed.filePath, context);
    parsedFiles[index] = withIncludedClaims(parsed, claims);
  }
  return { visibleAt, importedAt: context.imports.importedAt };
}

interface NamespaceAliasTarget {
  readonly target: string | null;
  readonly availableFrom?: Pick<Range, 'startLine' | 'startCol'>;
}
const namespaceAliases = new WeakMap<
  ScopeResolutionIndexes,
  Map<ScopeId, Map<string, NamespaceAliasTarget>>
>();
const classScopeIds = new WeakMap<ScopeResolutionIndexes, ReadonlyMap<string, ScopeId>>();

// A directive written inside a namespace can nominate a sibling. Unqualified
// lookup considers its members only at their nearest common namespace.
// The general overload set also contains copies of ordinary declarations
// there. Namespace lookup reads those directly, so mark the copies with null.
interface DirectiveScope {
  readonly id: ScopeId;
  readonly suffix: string;
}
const directiveScopes = new WeakMap<BindingRef, DirectiveScope | null>();

/** A namespace name need not have a binding of its own. In particular A::B
 * opens A without creating a separate scope for it. Keep directives as
 * paths so lookup can also see child namespaces opened later. */
export interface CppNamespaceDirective {
  readonly owner: ScopeId;
  readonly file: string;
  readonly at: Range;
  readonly target: string;
  readonly common: string;
}

const namespaceDirectives = new WeakMap<ScopeResolutionIndexes, CppNamespaceDirective[]>();

interface ImportedFunction {
  readonly owner: ScopeId;
  readonly name: string;
  readonly file: string;
  readonly at: Range;
  readonly def: BindingRef['def'];
}

const namespaceUsingFunctions = new WeakMap<ScopeResolutionIndexes, ImportedFunction[]>();

export function cppNamespaceUsingFunctions(
  indexes: ScopeResolutionIndexes,
): readonly ImportedFunction[] {
  return namespaceUsingFunctions.get(indexes) ?? [];
}

export function cppNamespaceDirectives(
  indexes: ScopeResolutionIndexes,
): readonly CppNamespaceDirective[] {
  return namespaceDirectives.get(indexes) ?? [];
}

export function cppDirectiveScope(ref: BindingRef) {
  return directiveScopes.get(ref);
}

/** Look up a member's result where its class was declared. */
export function cppClassScopeId(indexes: ScopeResolutionIndexes, classId: string) {
  return classScopeIds.get(indexes)?.get(classId);
}

/** Canonical destinations introduced in one lexical scope. Keep lexical
 * and qualified lookup separate so an outer alias cannot bypass hiding. */
export function cppNamespaceAliasesAt(
  indexes: ScopeResolutionIndexes,
  id: ScopeId,
): ReadonlyMap<string, NamespaceAliasTarget> | undefined {
  return namespaceAliases.get(indexes)?.get(id);
}

function visibleNamespaceAlias(
  name: string,
  inScope: ScopeId,
  indexes: ScopeResolutionIndexes,
  position?: Pick<Range, 'startLine' | 'startCol'>,
  blocksOnly = false,
): string | null | undefined {
  if (!namespaceAliases.has(indexes)) return;
  let id: ScopeId | null = inScope;
  const seen = new Set<ScopeId>();
  while (id !== null && !seen.has(id)) {
    seen.add(id);
    const scope = indexes.scopeTree.getScope(id);
    if (blocksOnly && (scope?.kind === 'Namespace' || scope?.kind === 'Module')) break;
    const alias = cppNamespaceAliasesAt(indexes, id)?.get(name);
    if (
      alias !== undefined &&
      (position === undefined ||
        alias.availableFrom === undefined ||
        compare(alias.availableFrom, position) <= 0)
    )
      return alias.target;
    if (
      scope?.bindings
        .get(name)
        ?.some(
          (binding) =>
            binding.def.type === 'Namespace' &&
            (position === undefined ||
              binding.declarationRange === undefined ||
              compare(binding.declarationRange, position) <= 0),
        )
    )
      break;
    id = scope?.parent ?? null;
  }
  return undefined;
}

function aliasContext(
  declaration: CppUsingDeclaration,
  owner: ScopeId,
  indexes: ScopeResolutionIndexes,
) {
  const [head, ...rest] = declaration.namespace.split('::').map((part) => part.trim());
  if (!head) return declaration;
  // Only block aliases need lexical expansion. Let usingTarget search
  // namespace paths from inside out, including previous openings.
  const alias = visibleNamespaceAlias(head, owner, indexes, declaration.range, true);
  if (alias === null) return;
  return !alias ? declaration : { ...declaration, namespace: `::${[alias, ...rest].join('::')}` };
}

/** Expand only aliases visible from the binding's declaration scope. */
export function cppQualifiedTypeLookupSpelling(
  ref: TypeRef,
  indexes?: ScopeResolutionIndexes,
): string | null | undefined {
  if (indexes === undefined) return undefined;
  const separator = ref.rawName.indexOf('::');
  if (separator <= 0) return undefined;
  const head = ref.rawName.slice(0, separator).trim();
  if (
    isCppNamespaceQualifierShadowed(
      head,
      ref.declaredAtScope,
      indexes,
      ref.lookupPosition ?? ref.bindingRange,
    )
  ) {
    // A concrete class can still own the written nested type. A type alias or
    // dependent qualifier with no class identity cannot borrow a namespace.
    return findClassBindingInScope(ref.declaredAtScope, head, indexes, undefined, {
      uniqueQualifiedNameFallback: false,
      position: ref.lookupPosition ?? ref.bindingRange,
      purpose: 'type',
    }) === undefined
      ? null
      : undefined;
  }
  const alias = visibleNamespaceAlias(
    head,
    ref.declaredAtScope,
    indexes,
    ref.lookupPosition ?? ref.bindingRange,
  );
  if (alias === null) return null;
  const expanded = alias?.concat('::', ref.rawName.slice(separator + 2));
  const spelling = expanded ?? ref.rawName;
  const last = spelling.lastIndexOf('::');
  const qualifier = spelling.slice(0, last).replace(/::/g, '.');
  const tail = spelling.slice(last + 2);
  const qualifiers = new Set([qualifier]);
  if (alias === undefined && !spelling.startsWith('::')) {
    const enclosing: string[] = [];
    let scope = indexes.scopeTree.getScope(ref.declaredAtScope);
    const seen = new Set<ScopeId>();
    while (scope !== undefined && !seen.has(scope.id)) {
      seen.add(scope.id);
      if (scope.kind === 'Namespace') {
        const name = scope.ownedDefs.find((def) => def.type === 'Namespace')?.qualifiedName;
        if (name !== undefined) enclosing.unshift(name.slice(name.lastIndexOf('.') + 1));
      }
      scope = scope.parent === null ? undefined : indexes.scopeTree.getScope(scope.parent);
    }
    for (let length = enclosing.length; length > 0; length--)
      qualifiers.add([...enclosing.slice(0, length), qualifier].join('.'));
  }
  const matches = new Map<string, string>();
  for (const candidateId of indexes.qualifiedNames.get(tail)) {
    const classScopeId = classScopeIds.get(indexes)?.get(candidateId);
    if (classScopeId === undefined) continue;
    let parent = indexes.scopeTree.getScope(classScopeId)?.parent ?? null;
    const visited = new Set<ScopeId>();
    const full: string[] = [];
    const transparent: string[] = [];
    let hasInline = false;
    while (parent !== null && !visited.has(parent)) {
      visited.add(parent);
      const scope = indexes.scopeTree.getScope(parent);
      if (scope === undefined) break;
      if (scope.kind === 'Namespace') {
        const name = scope.ownedDefs.find((def) => def.type === 'Namespace')?.qualifiedName;
        if (name !== undefined) {
          const segment = name.slice(name.lastIndexOf('.') + 1);
          full.unshift(segment);
          if (isCppInlineNamespaceScope(scope.id)) hasInline = true;
          else transparent.unshift(segment);
        }
      }
      parent = scope.parent;
    }
    if (hasInline && qualifiers.has(transparent.join('.')))
      matches.set(candidateId, [...full, tail].join('::'));
  }
  return matches.size === 1 ? matches.values().next().value : expanded;
}

function commonNamespace(owner: string, target: string): string {
  while (owner && owner !== target && !target.startsWith(owner + '.')) {
    owner = owner.slice(0, Math.max(0, owner.lastIndexOf('.')));
  }
  return owner;
}

/** Find the common namespace once per directive, not once per imported
 * name. Keep the physical anchor so unnamed namespaces retain their identity.
 * A nested namespace specifier can skip the common namespace entirely. */
function directiveLookup(
  owner: Scope,
  target: string,
  range: Range,
  namespacePath: (scope: Scope) => string,
  indexes: ScopeResolutionIndexes,
) {
  const common = commonNamespace(namespacePath(owner), target);
  const nearer: Scope[] = [];
  let anchor: Scope | undefined = owner;
  while (anchor) {
    if (anchor.kind === 'Module') break;
    if (anchor.kind === 'Namespace' && namespacePath(anchor).length <= common.length) break;
    nearer.push(anchor);
    anchor = anchor.parent === null ? undefined : indexes.scopeTree.getScope(anchor.parent);
  }
  const suffix = anchor ? common.slice(namespacePath(anchor).length).replace(/^\./, '') : '';
  const outer = anchor && anchor !== owner ? { id: anchor.id, suffix } : undefined;
  // When the common namespace has no scope of its own, the anchor's
  // declarations are further out and must not participate in this set.
  const level = suffix ? undefined : anchor;
  const before = (ref: BindingRef) =>
    ref.declarationRange === undefined || compare(ref.declarationRange, range) <= 0;
  function bindings(name: string, refs: BindingRef[]) {
    for (const scope of nearer) {
      if (scope.bindings.get(name)?.some(before)) return;
      if (
        scope.typeBindings.has(name) &&
        scope.nameClaims?.some(
          (claim) => claim.name === name && compare(claim.availableFrom ?? claim.range, range) <= 0,
        )
      )
        return;
    }
    const ordinary = level?.bindings.get(name)?.filter(before);
    return ordinary?.length ? [...refs, ...ordinary] : refs;
  }
  return { outer, bindings, common };
}

interface AliasSite {
  readonly declaration: CppUsingDeclaration;
  readonly owner: Scope;
  readonly name?: string;
  /** Name visible from the translation unit. Block aliases stay lexical. */
  readonly qualifiedName?: string;
  readonly range: Range;
}

type HeaderEvent = { readonly header: string; readonly range: Range };
type AliasEvent = AliasSite | HeaderEvent;

function aliasEvents(parsedFiles: readonly ParsedFile[], namespacePath: (scope: Scope) => string) {
  const events = new Map<string, AliasEvent[]>();
  const qualified = (owner: Scope, name: string) => {
    if (owner.kind === 'Module') return name;
    if (owner.kind !== 'Namespace') return;
    const path = namespacePath(owner);
    if (path) return path + '.' + name;
  };
  for (const parsed of parsedFiles) {
    const sites: AliasSite[] = [];
    for (const declaration of usingDeclarations(parsed)) {
      const { alias: name, range } = declaration;
      if (!name) continue;
      const owner = owningScope(parsed, range);
      if (!owner) continue;
      // A namespace alias cannot redeclare a variable, a named using or
      // a namespace in the same scope. Outer names can still be hidden.
      if (
        owner.nameClaims?.some((claim) => claim.name === name && compare(claim.range, range) < 0) ||
        owner.bindings
          .get(name)
          ?.some(
            (ref) =>
              ref.origin === 'local' &&
              ref.declarationRange &&
              compare(ref.declarationRange, range) < 0,
          )
      )
        continue;
      sites.push({ declaration, name, owner, range, qualifiedName: qualified(owner, name) });
    }
    if (sites.length) events.set(parsed.filePath, sites);
  }
  return events;
}

function appendUsingDirectives(parsed: ParsedFile, items: AliasEvent[]) {
  for (const declaration of usingDeclarations(parsed)) {
    if (declaration.alias || declaration.name) continue;
    const owner = owningScope(parsed, declaration.range);
    if (owner) items.push({ declaration, owner, range: declaration.range });
  }
}

/** Sort each file's aliases and literal includes once. A header's aliases
 * must be evaluated in the including translation unit, in textual order. */
function orderedAliasDeclarations(
  parsedFiles: readonly ParsedFile[],
  namespacePath: (scope: Scope) => string,
  headers: (parsed: ParsedFile) => Iterable<HeaderEvent>,
  namedByFile?: ReadonlyMap<string, readonly NamedUsing[]>,
) {
  const events = aliasEvents(parsedFiles, namespacePath);
  const hasAliases = events.size > 0;
  const consumers = new Set(namedByFile?.keys() ?? events.keys());
  const parents = new Map<string, string[]>();
  if (!consumers.size) return { events, consumers, parents };
  const namedSites = namedByFile ?? namedUsingsByFile(parsedFiles);
  for (const parsed of parsedFiles) {
    const { filePath } = parsed;
    const items = events.get(filePath) ?? [];
    if (hasAliases) appendUsingDirectives(parsed, items);
    for (const named of namedSites.get(filePath) ?? []) {
      items.push({ ...named, range: named.declaration.range });
    }
    for (const edge of headers(parsed)) {
      items.push(edge);
      const files = parents.get(edge.header) ?? [];
      files.push(filePath);
      parents.set(edge.header, files);
    }
    if (items.length) {
      items.sort((a, b) => compare(a.range, b.range));
      events.set(filePath, items);
    }
  }
  // Expanding this set visits each affected consumer once, including cycles.
  for (const file of consumers) {
    for (const parent of parents.get(file) ?? []) consumers.add(parent);
  }
  return { events, consumers, parents };
}

/** An include has a single position in its consumer. Within it, advance
 * through nested files before considering the next declaration. A missing
 * bound means the file has already been read in full. */
function* includedAliasSites(
  root: string,
  events: ReadonlyMap<string, readonly AliasEvent[]>,
  lookup: ReturnType<typeof createNamespaceLookup>,
  alias: AliasLookup,
  indexes?: ScopeResolutionIndexes,
  resolved?: Map<CppUsingDeclaration, string | undefined>,
) {
  const bounds = new Map<string, Range | undefined>();
  const directives: Nominations = new Map();
  const visible = (scope: Located) => {
    const bound = bounds.get(scope.filePath);
    return bound ? compare(scope.range, bound) <= 0 : bounds.has(scope.filePath);
  };
  const recordDirective = ({ owner, declaration }: AliasSite) => {
    const local = owner.kind !== 'Namespace' && owner.kind !== 'Module';
    const target = usingTarget(
      local && indexes ? aliasContext(declaration, owner.id, indexes) : declaration,
      owner,
      lookup,
      visible,
      alias,
      directives,
    );
    if (resolved) rememberTarget(resolved, declaration, target);
    if (!target) return;
    const path = lookup.namespacePath(owner);
    const group = directives.get(path) ?? [];
    group.push({ target, block: local ? owner : undefined });
    directives.set(path, group);
  };
  const stack: { file: string; at?: Range; next: number }[] = [{ file: root, next: 0 }];
  for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
    const event = events.get(frame.file)?.[frame.next++];
    bounds.set(frame.file, event?.range);
    if (!event) {
      stack.pop();
    } else if ('header' in event) {
      if (!bounds.has(event.header)) {
        stack.push({ file: event.header, at: frame.at ?? event.range, next: 0 });
      }
    } else if (!event.name) {
      recordDirective(event);
    } else if (!frame.at || event.qualifiedName || event.declaration.name) {
      yield { site: event, at: frame.at, visible, directives };
    }
  }
}

// A header's namespace target can depend on its includer. Keep a shared
// path only when the translation units agree, just as for aliases.
function rememberTarget(
  resolved: Map<CppUsingDeclaration, string | undefined>,
  declaration: CppUsingDeclaration,
  target: string | undefined,
) {
  const agrees = !resolved.has(declaration) || resolved.get(declaration) === target;
  resolved.set(declaration, agrees ? target : undefined);
}

function indexNamespaceAliases(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  namespaceLookup: ReturnType<typeof createNamespaceLookup>,
) {
  const resolved = new Map<CppUsingDeclaration, string | undefined>();
  const { events, consumers, parents } = orderedAliasDeclarations(
    parsedFiles,
    namespaceLookup.namespacePath,
    resolvedIncludes(indexes),
  );
  if (!consumers.size) return resolved;
  const imported: ImportedFunction[] = [];
  namespaceUsingFunctions.set(indexes, imported);
  // A named using in a header can also import overloads supplied earlier
  // by its includer. Only those extra functions belong to this include site.
  const rememberImportedFunctions = (
    site: AliasSite,
    target: string | undefined,
    file: string,
    at: Range | undefined,
    visible: (scope: Scope) => boolean,
  ) => {
    const { owner, name, declaration } = site;
    rememberTarget(resolved, declaration, target);
    if (!at || !name || owner.kind !== 'Namespace') return;
    const found = membersOfTarget(target, declaration, owner.filePath, visible, namespaceLookup);
    for (const { def } of found?.members.get(name) ?? []) {
      if (def.type !== 'Function' || def.ownerId || def.filePath === owner.filePath) continue;
      if (cppHeaderVisibleBefore(indexes, owner.filePath, site.range.startLine, def.filePath))
        continue;
      imported.push({ owner: owner.id, name, file, at, def });
    }
  };
  const aliases = new Map<ScopeId, Map<string, NamespaceAliasTarget>>();
  namespaceAliases.set(indexes, aliases);
  const shared = new Map<AliasSite, string | undefined>();
  const installAlias = (scope: ScopeId, name: string, value: NamespaceAliasTarget): void => {
    const bucket = aliases.get(scope) ?? new Map<string, NamespaceAliasTarget>();
    if (!bucket.has(name)) bucket.set(name, value);
    aliases.set(scope, bucket);
  };
  const includeAlias = (site: AliasSite, module: Scope, at: Range | undefined, target?: string) => {
    if (site.name) {
      const binding = { target: target ?? null, availableFrom: at ? end(at) : site.range };
      // A block alias belongs only to its lexical scope. Reopenings of a
      // namespace have distinct scope IDs but share its qualified name.
      if (!at && site.owner.id !== module.id) installAlias(site.owner.id, site.name, binding);
      if (site.qualifiedName) installAlias(module.id, site.qualifiedName, binding);
    }
    if (at && !parents.has(module.filePath)) {
      shared.set(site, !shared.has(site) || shared.get(site) === target ? target : undefined);
    }
  };
  const resolveIncludedAliases = (module: Scope, header: boolean) => {
    // Resolve chains against just the preceding declarations in this translation unit.
    const prior = new Map<string, string | null>();
    const lookup = (path: string) => prior.get(path);
    for (const { site, at, visible, directives } of includedAliasSites(
      module.filePath,
      events,
      namespaceLookup,
      lookup,
      indexes,
      header ? undefined : resolved,
    )) {
      const declaration = site.qualifiedName
        ? site.declaration
        : aliasContext(site.declaration, site.owner.id, indexes);
      const target =
        header && shared.has(site)
          ? shared.get(site)
          : usingTarget(declaration, site.owner, namespaceLookup, visible, lookup, directives);
      if (site.declaration.name) {
        if (!header) rememberImportedFunctions(site, target, module.filePath, at, visible);
        continue;
      }
      if (site.qualifiedName) prior.set(site.qualifiedName, target ?? null);
      includeAlias(site, module, at, target);
    }
  };
  // A header's standalone lookup can disagree with every translation unit.
  // Resolve real roots first. Forwarding headers inherit the same consensus.
  const headers: Scope[] = [];
  for (const file of consumers) {
    const id = indexes.moduleScopes.get(file);
    const module = id && indexes.scopeTree.getScope(id);
    if (!module) continue;
    if (parents.has(file)) headers.push(module);
    else resolveIncludedAliases(module, false);
  }
  for (const header of headers) resolveIncludedAliases(header, true);
  return resolved;
}

/** Materialize namespace identities once, then augment only the using's owner. */
export function populateCppUsingBindings(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  const classes = new Map<string, ScopeId>();
  for (const parsed of parsedFiles) {
    for (const scope of parsed.scopes) {
      if (scope.kind !== 'Class') continue;
      const definition = scope.ownedDefs.find((def) => isClassLike(def.type));
      if (definition !== undefined) classes.set(definition.nodeId, scope.id);
    }
  }
  classScopeIds.set(indexes, classes);
  if (!parsedFiles.some((parsed) => usingDeclarations(parsed).length > 0)) return;
  const namespaceLookup = createNamespaceLookup(parsedFiles, resolvedIncludes(indexes), (id) =>
    indexes.scopeTree.getScope(id),
  );
  const { namespacePath } = namespaceLookup;
  const directives: CppNamespaceDirective[] = [];
  namespaceDirectives.set(indexes, directives);
  const byFile = new Map(parsedFiles.map((parsed) => [parsed.filePath, parsed]));
  const visibleFiles = cppIncludeClosure(indexes);
  const targets = indexNamespaceAliases(parsedFiles, indexes, namespaceLookup);
  const augmentations = indexes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
  const append = (
    scope: Scope,
    name: string,
    refs: readonly BindingRef[],
    declaration: CppUsingDeclaration,
    common?: DirectiveScope,
    nominated = refs.length,
  ): void => {
    let bindings = augmentations.get(scope.id);
    if (bindings === undefined) {
      bindings = new Map();
      augmentations.set(scope.id, bindings);
    }
    const bucket = bindings.get(name) ?? [];
    const outer = scope.kind === 'Namespace' && common !== undefined;
    for (let i = 0; i < refs.length; i++) {
      const binding: BindingRef = {
        def: refs[i].def,
        origin: 'namespace',
        declarationRange: declaration.range,
        availableFrom: end(declaration.range),
      };
      if (outer) directiveScopes.set(binding, i < nominated ? common : null);
      bucket.push(binding);
    }
    bindings.set(name, bucket);
  };
  const resolveDeclaration = (parsed: ParsedFile, declaration: CppUsingDeclaration) => {
    const owner = owningScope(parsed, declaration.range);
    if (owner === undefined) return undefined;
    const resolved = resolveUsingMembers(
      declaration,
      owner,
      indexes,
      namespaceLookup,
      targets,
      cppNamespaceAliasesAt(indexes, parsed.moduleScope),
    );
    return resolved === undefined ? undefined : { owner, ...resolved };
  };
  for (const parsed of parsedFiles) {
    const facts = usingDeclarations(parsed);
    if (facts.length === 0) continue;
    for (const declaration of facts) {
      if (declaration.alias !== undefined) continue;
      const resolved = resolveDeclaration(parsed, declaration);
      if (resolved === undefined) continue;
      const { owner, target, members } = resolved;
      if (declaration.name !== undefined) {
        for (const [name, refs] of members) append(owner, name, refs, declaration);
        continue;
      }
      const directive = directiveLookup(owner, target, declaration.range, namespacePath, indexes);
      directives.push({
        owner: owner.id,
        file: parsed.filePath,
        at: declaration.range,
        target,
        common: directive.common,
      });
      for (const [name, refs] of members) {
        const candidates = directive.bindings(name, refs);
        if (candidates) append(owner, name, candidates, declaration, directive.outer, refs.length);
      }
    }
  }

  // A module-scope using written in a header is part of the including
  // translation unit. Snapshot before propagation: include cycles and input
  // file order must not change the surface copied to another file.
  const moduleUsings = new Map<ScopeId, Map<string, BindingRef[]>>();
  for (const parsed of parsedFiles) {
    const bindings = augmentations.get(parsed.moduleScope);
    if (bindings !== undefined) {
      moduleUsings.set(
        parsed.moduleScope,
        new Map([...bindings].map(([name, refs]) => [name, [...refs]])),
      );
    }
  }
  if (moduleUsings.size === 0) return;
  for (const parsed of parsedFiles) {
    const owner = indexes.scopeTree.getScope(parsed.moduleScope);
    if (owner === undefined) continue;
    const seenIncludes = new Set<string>();
    for (const edge of indexes.imports.edgesAt(parsed.moduleScope) ?? []) {
      if (
        edge.targetFile === null ||
        edge.linkStatus === 'unresolved' ||
        edge.atRange === undefined
      )
        continue;
      const key = `${edge.targetFile}:${edge.atRange.startLine}:${edge.atRange.startCol}`;
      if (seenIncludes.has(key)) continue;
      seenIncludes.add(key);
      for (const includedFile of visibleFiles(edge.targetFile)) {
        if (includedFile === parsed.filePath) continue;
        const included = byFile.get(includedFile);
        if (included === undefined) continue;
        for (const [name, refs] of moduleUsings.get(included.moduleScope) ?? []) {
          append(owner, name, refs, { namespace: '', range: edge.atRange });
        }
      }
    }
  }
}
