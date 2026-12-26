/**
 * C# same-namespace cross-file visibility.
 *
 * C# makes every type declared in `namespace X` visible to every other
 * file that also declares `namespace X`, without any explicit `using`
 * directive. Python has no equivalent — every cross-file reference
 * needs an explicit import — so this is a C#-specific pass.
 *
 * Without this: `Service.cs` (namespace `FieldTypes`) can't see
 * `User` declared in `Models.cs` (same namespace), so `user.Address`
 * field-chain resolution fails at `findClassBindingInScope('User')`
 * in the Service.cs scope chain.
 *
 * Implementation: after the finalize pass populates immutable
 * `indexes.bindings` (from explicit `using` directives), walk each
 * file's tree-sitter AST for `namespace_declaration` /
 * `file_scoped_namespace_declaration` and `using_directive` nodes.
 * The orchestrator hands us its `treeCache` so files already parsed
 * by `extractParsedFile` are re-used instead of re-parsed —
 * `ParsedFile`'s underlying tree is the single source of truth.
 * Group classes by namespace, then route cross-file sibling classes
 * (and method return-type bindings) through SHARED, per-namespace
 * channels — `namespaceFqnBindings` / `namespaceTypeBindings`, keyed by
 * namespace name — populated ONCE per bucket with `origin: 'namespace'`,
 * rather than copied into every sibling's per-scope `bindingAugmentations`
 * / `Scope.typeBindings`. That per-file copy was O(files²) for a
 * concentrated namespace and OOM'd large solutions (#1871; the global
 * twin was fixed in #1905/#1954). The walkers consult these channels
 * gated by `accessibleNamespacesByScope` (a file's own and enclosing
 * namespaces, the global namespace, and `using` targets, in C# lookup
 * order), so visibility is unchanged — only the storage is
 * shared. Finalized bindings remain first in `lookupBindingsAt`, and
 * local lexical `Scope.bindings` remains the first-tier shadowing
 * channel. (`using static` member exposure still uses the per-scope
 * augmentation channel — it is per-import and not part of the blow-up.)
 *
 * The tree-sitter walk is authoritative: it sees `global using static`,
 * aliased `using static X = Y.Z;`, attributed namespace declarations,
 * and preprocessor-guarded declarations correctly because the
 * tree-sitter grammar parses them as real nodes (not textual
 * coincidences). When the orchestrator's `treeCache` has no Tree for a
 * file — the worker path, where native Trees can't cross MessageChannels
 * — `extractFileStructure` falls back to a line scanner rather than
 * re-parsing every file from scratch (that re-parse dominated worker-mode
 * scope-resolution time). See `extractCsharpStructureViaScanner`.
 */

import {
  extensionLookupTiers,
  installExtensionFacts,
  signatureOf,
  type ExtensionImport,
} from './extension-facts.js';
import type { CsharpResolutionConfig } from './resolution-config.js';
import type { CsharpParsedImport } from './interpret.js';
import { compilationGlobalUsings, csharpNameScopes } from './qualified-type-names.js';
import type { SyntaxNode } from 'tree-sitter';
import type {
  BindingRef,
  ParsedFile,
  Scope,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { getCsharpParser } from './query.js';

export interface CsharpFileStructure {
  /** Declared namespace names in file source order. Empty array means
   *  the file has no `namespace X;` / `namespace X { }` declaration
   *  and sits in the default (global) namespace. */
  readonly namespaces: readonly string[];
  /** Dotted paths from `using static X.Y.Z;` (including
   *  `global using static` and aliased `using static A = X.Y.Z;`). */
  readonly usingStaticPaths: readonly string[];
  /** Namespaces from `global using X;`, which C# makes visible in every file
   *  of the compilation. An aliased `global using A = X;` is excluded: it
   *  names only `A`. Populated by the line scanner only (it feeds the
   *  workspace scan); absent from the AST walk. */
  readonly globalUsingNamespaces?: readonly string[];
  readonly hasGlobalAlias?: boolean;
  /** Type paths from `global using static T;` — a subset of `usingStaticPaths`. */
  readonly globalUsingStaticPaths?: readonly string[];
  /** Only the global using scan was incomplete; namespace declarations still cover the file. */
  readonly onlyGlobalUsingsIncomplete?: boolean;
  /** True when the scanner saw a `namespace` / `using static` declaration it
   *  could not fully capture (keyword not at line start, split across lines, or
   *  an unparseable identifier form). Callers feeding the #1881 gate must treat
   *  this like a truncated scan and fail OPEN, since a dropped namespace would
   *  otherwise over-block a legitimate import (Codex F3). Absent/false on a
   *  cleanly-scanned file. */
  readonly incomplete?: boolean;
}

// A dotted C# namespace identifier: each segment is an optional verbatim `@`
// followed by a Unicode letter/`_` and Unicode letters/digits/`_`. The `u` flag
// makes the classes Unicode-aware so `namespace Café.Models;` is captured (the
// old ASCII `[A-Za-z…]` truncated it). The `@` markers are stripped from the
// capture so it matches the tree-sitter AST's `name` text.
const CS_NS_IDENT = String.raw`@?[\p{L}_][\p{L}\p{N}_]*(?:\.@?[\p{L}_][\p{L}\p{N}_]*)*`;

// Line-anchored matchers for the worker-path fallback (see
// `extractCsharpStructureViaScanner`). Anchored at line start (after
// indentation); the scanner additionally tracks block-comment / string
// state across lines so a keyword at the start of a line inside one of
// those regions is skipped.
const CS_NAMESPACE_RE = new RegExp(String.raw`^[ \t]*namespace[ \t]+(${CS_NS_IDENT})`, 'u');
// `global using static`, plain `using static`, and the aliased
// `using static Alias = NS.Type;` form (the AST keeps the RHS path, so
// the optional `Alias =` is skipped and only the dotted path captured).
const CS_USING_STATIC_RE = new RegExp(
  String.raw`^[ \t]*(?:global[ \t]+)?using[ \t]+static[ \t]+(?:@?[\p{L}_][\p{L}\p{N}_]*[ \t]*=[ \t]*)?(${CS_NS_IDENT})`,
  'u',
);
// `global using X.Y;` (group 2) and the aliased `global using A = X.Y;`
// (group 1 = alias). An alias names only `A`, so it is recognized but not
// recorded as a namespace import. `global using static` is matched by
// CS_USING_STATIC_RE first.
const CS_GLOBAL_USING_RE = new RegExp(
  String.raw`^[ \t]*global[ \t]+using[ \t]+(?:(@?[\p{L}_][\p{L}\p{N}_]*)[ \t]*=[ \t]*)?(?:global::)?(${CS_NS_IDENT})`,
  'u',
);
const CS_GLOBAL_PREFIX_RE = /^[ \t]*global[ \t]/;

// Incompleteness detectors — used ONLY when the precise matchers above failed,
// to flag a declaration the scanner could not capture (so the file fails the
// #1881 gate OPEN instead of silently dropping the namespace). Kept
// high-precision so ordinary files never trip them (which would wrongly disable
// the gate repo-wide):
//   - `…_BARE`: the keyword alone on a line (the name is on the next line).
//   - `…_AT_START`: a line-start declaration the precise matcher couldn't parse.
//   - `CS_NAMESPACE_AFTER_CODE`: a `namespace` keyword right after a `}`/`;`/`{`/`]`
//     (real code, NOT a `//` comment), i.e. not at line start.
const CS_NAMESPACE_BARE = /^[ \t]*namespace[ \t]*\r?$/;
const CS_USING_STATIC_BARE = /^[ \t]*(?:global[ \t]+)?using[ \t]+static[ \t]*\r?$/;
const CS_NAMESPACE_AT_START = /^[ \t]*namespace[ \t]+\S/;
const CS_USING_STATIC_AT_START = /^[ \t]*(?:global[ \t]+)?using[ \t]+static[ \t]+\S/;
const CS_GLOBAL_USING_AT_START = /^[ \t]*global[ \t]+using\b/;
const CS_NAMESPACE_AFTER_CODE = /[}\];{][ \t]*namespace[ \t]+@?[\p{L}_]/u;

/** Whether a `code`-state line declares a namespace / using-static the precise
 *  matchers could not capture — see the detectors above. */
function looksLikeUncapturedDeclaration(line: string): boolean {
  return (
    CS_NAMESPACE_BARE.test(line) ||
    CS_USING_STATIC_BARE.test(line) ||
    CS_NAMESPACE_AT_START.test(line) ||
    CS_USING_STATIC_AT_START.test(line) ||
    CS_NAMESPACE_AFTER_CODE.test(line)
  );
}

type RawFrame = { kind: 'raw'; fence: number; holes: number };

/** Interpolation holes contain C# expressions and can contain more strings,
 * comments and balanced braces. Keep each enclosing literal until its hole closes. */
type ScanFrame =
  | { kind: 'block' | 'verbatim' }
  | RawFrame
  | { kind: 'text'; verbatim: boolean }
  | { kind: 'hole'; depth: number };

function quotedEnd(line: string, from: number, delimiter: string): number {
  let i = from;
  while (i < line.length) {
    const char = line[i++];
    if (char === delimiter) return i;
    if (char === '\\') i++;
  }
  return line.length;
}

function verbatimStringEnd(line: string, from: number): number {
  let quote = line.indexOf('"', from);
  while (quote !== -1 && line[quote + 1] === '"') quote = line.indexOf('"', quote + 2);
  return quote === -1 ? -1 : quote + 1;
}

/** A raw literal ends at a quote run of at least its fence. In a raw interpolated
 * literal (`$$"""`), a brace run of at least its `$` count opens a hole whose
 * code may contain further strings. Returns the offset to resume from, or -1
 * when the literal continues past this line. */
function rawStringText(line: string, from: number, frame: RawFrame, frames: ScanFrame[]): number {
  const runs = /"+|\{+/gu;
  runs.lastIndex = from;
  for (let run = runs.exec(line); run; run = runs.exec(line)) {
    const text = run[0];
    if (text.startsWith('"') && text.length >= frame.fence) {
      frames.pop();
      return runs.lastIndex;
    }
    if (text.startsWith('{') && frame.holes && text.length >= frame.holes) {
      frames.push({ kind: 'hole', depth: frame.holes });
      return runs.lastIndex;
    }
  }
  return -1;
}

function interpolationText(
  line: string,
  from: number,
  frames: ScanFrame[],
  verbatim: boolean,
): number {
  const tokens = verbatim ? /""|\{\{|["{]/gu : /\\.|\{\{|["{]/gu;
  tokens.lastIndex = from;
  for (let match = tokens.exec(line); match; match = tokens.exec(line)) {
    if (match[0].length > 1) continue;
    if (match[0] === '{') frames.push({ kind: 'hole', depth: 1 });
    else frames.pop();
    return tokens.lastIndex;
  }
  return line.length;
}

function runEnd(line: string, from: number, char: string): number {
  let end = from;
  while (line.startsWith(char, end)) end++;
  return end;
}

/** A `$` run opens a literal only when a quote run (or `@"`) follows it. Returns the
 * offset to resume from; a run that opens nothing is skipped whole, so a long run of
 * dollar signs is read once. */
function dollarToken(line: string, at: number, frames: ScanFrame[]): number {
  const dollars = runEnd(line, at, '$');
  if (line.startsWith('@"', dollars)) {
    frames.push({ kind: 'text', verbatim: true });
    return dollars + 2;
  }
  const quotes = runEnd(line, dollars, '"');
  const count = quotes - dollars;
  if (count === 1 && dollars - at === 1) frames.push({ kind: 'text', verbatim: false });
  else if (count >= 3) frames.push({ kind: 'raw', fence: count, holes: dollars - at });
  return quotes;
}

function verbatimToken(line: string, at: number, frames: ScanFrame[]): number {
  if (line.startsWith('"', at + 1)) {
    frames.push({ kind: 'verbatim' });
    return at + 2;
  }
  if (line.startsWith('$"', at + 1)) {
    frames.push({ kind: 'text', verbatim: true });
    return at + 3;
  }
  return at + 1;
}

/** Consumes the token starting at `at`. A candidate character that starts no token is
 * left for the caller to skip, which reports it by returning `at + 1`. */
function codeTokenAt(line: string, at: number, frames: ScanFrame[]): number {
  const char = line[at];
  const frame = frames.at(-1);
  switch (char) {
    case '/':
      if (line.startsWith('//', at)) return line.length;
      if (line.startsWith('/*', at)) frames.push({ kind: 'block' });
      return at + 2;
    case '@':
      return verbatimToken(line, at, frames);
    case '$':
      return dollarToken(line, at, frames);
    case '"': {
      const quotes = runEnd(line, at, '"');
      if (quotes - at === 1) return quotedEnd(line, quotes, '"');
      if (quotes - at >= 3) frames.push({ kind: 'raw', fence: quotes - at, holes: 0 });
      return quotes;
    }
    case "'":
      return quotedEnd(line, at + 1, "'");
    case '{':
      if (frame?.kind === 'hole') frame.depth++;
      return at + 1;
    default:
      if (frame?.kind === 'hole' && --frame.depth === 0) frames.pop();
      return at + 1;
  }
}

function codeToken(line: string, from: number, frames: ScanFrame[]): number {
  const starts = /\/[/*]|[$@"'{}]/gu;
  starts.lastIndex = from;
  const start = starts.exec(line);
  return start ? codeTokenAt(line, start.index, frames) : line.length;
}

function multilineEnd(line: string, from: number, frame: ScanFrame): number {
  if (frame.kind === 'verbatim') return verbatimStringEnd(line, from);
  const close = line.indexOf('*/', from);
  return close === -1 ? -1 : close + 2;
}

function advanceCsScanState(line: string, frames: ScanFrame[]): void {
  let offset = 0;
  while (offset < line.length) {
    const frame = frames.at(-1);
    if (frame?.kind === 'hole' || frame === undefined) offset = codeToken(line, offset, frames);
    else if (frame.kind === 'text')
      offset = interpolationText(line, offset, frames, frame.verbatim);
    else if (frame.kind === 'raw') {
      offset = rawStringText(line, offset, frame, frames);
      if (offset === -1) return;
    } else {
      const end = multilineEnd(line, offset, frame);
      if (end === -1) return;
      frames.pop();
      offset = end;
    }
  }
}

/** Line-scanner used when no cached tree is available (worker-parsed files
 *  can't transfer native tree-sitter Trees across MessageChannels, so
 *  `treeCache` is empty for them). Re-parsing every C# file here with
 *  tree-sitter was the dominant scope-resolution cost on large worker-mode
 *  runs — for a multi-thousand-file solution this loop alone re-parsed the
 *  whole repo a second time. The scanner extracts the same `namespaces` /
 *  `usingStaticPaths` the AST walk produces for line-anchored declarations,
 *  while tracking block-comment and string state across lines (via
 *  `advanceCsScanState`) so a `namespace` / `using static` keyword at the
 *  start of a line inside a block comment, verbatim string, or raw string
 *  literal is NOT mistaken for a declaration. The remaining trade-off vs the
 *  AST is a declaration whose keyword is not at the start of a code line
 *  (split across lines, or sharing a line with a comment/string closer).
 *  Mirrors PHP's `extractNamespaceViaScanner` (issue #1741). */
/** Incremental form of {@link extractCsharpStructureViaScanner}: feed lines one
 *  at a time via `pushLine` (in source order), then read the accumulated
 *  structure with `result()`. Lets a caller stream a file off disk
 *  (`createReadStream` + `readline`) and scan it for `namespace` / `using
 *  static` declarations in CONSTANT memory rather than buffering the whole file
 *  into a string — the line splitting and per-line matching are identical, so a
 *  streamed scan yields the same result as scanning the full content. The line
 *  terminator must be stripped (as `readline` does, or `String.split('\n')`); a
 *  trailing `\r` on a CRLF line is inert to both the matchers and the lexer. */
export interface CsharpStructureLineScanner {
  pushLine(line: string): void;
  result(): CsharpFileStructure;
}

/** Create a fresh stateful line scanner — see {@link CsharpStructureLineScanner}. */
export function createCsharpStructureScanner(): CsharpStructureLineScanner {
  const namespaces: string[] = [];
  const usingStaticPaths: string[] = [];
  const globalUsingNamespaces: string[] = [];
  const globalUsingStaticPaths: string[] = [];
  let incomplete = false;
  let globalIncomplete = false;
  let hasGlobalAlias = false;
  const frames: ScanFrame[] = [];
  function scanCodeLine(line: string): void {
    const ns = CS_NAMESPACE_RE.exec(line);
    if (ns) {
      namespaces.push(ns[1].replaceAll('@', ''));
      return;
    }
    const us = CS_USING_STATIC_RE.exec(line);
    if (us) {
      const path = us[1].replaceAll('@', '');
      usingStaticPaths.push(path);
      if (CS_GLOBAL_PREFIX_RE.test(line)) globalUsingStaticPaths.push(path);
      return;
    }
    incomplete ||= looksLikeUncapturedDeclaration(line);
    const gu = CS_GLOBAL_USING_RE.exec(line);
    if (gu) {
      if (gu[1] === undefined) globalUsingNamespaces.push(gu[2].replaceAll('@', ''));
      else hasGlobalAlias = true;
    }
    if (!gu && CS_GLOBAL_USING_AT_START.test(line)) globalIncomplete = true;
  }
  return {
    pushLine(line: string): void {
      if (!frames.length) scanCodeLine(line);
      advanceCsScanState(line, frames);
    },
    result(): CsharpFileStructure {
      return {
        namespaces,
        usingStaticPaths,
        ...(hasGlobalAlias ? { hasGlobalAlias } : {}),
        ...(globalUsingNamespaces.length > 0 ? { globalUsingNamespaces } : {}),
        ...(globalUsingStaticPaths.length > 0 ? { globalUsingStaticPaths } : {}),
        ...(incomplete || globalIncomplete ? { incomplete: true } : {}),
        ...(globalIncomplete && !incomplete ? { onlyGlobalUsingsIncomplete: true } : {}),
      };
    },
  };
}

export function extractCsharpStructureViaScanner(content: string): CsharpFileStructure {
  const scanner = createCsharpStructureScanner();
  for (const line of content.split('\n')) scanner.pushLine(line);
  return scanner.result();
}

/** Build a structural view of a C# file. Prefers `cachedTree` (handed in
 *  via `treeCache`) and walks the tree-sitter AST — the authoritative
 *  path that sees `global using static`, aliased `using static X = Y.Z;`,
 *  attributed namespace declarations, and preprocessor-guarded nodes
 *  correctly. On cache miss (worker-parsed files, whose native Trees
 *  can't cross MessageChannels) it falls back to the line scanner instead
 *  of a fresh tree-sitter parse — the parse here dominated worker-mode
 *  scope-resolution time. Parser singleton is shared across calls. */
function extractFileStructure(content: string, cachedTree: unknown): CsharpFileStructure {
  if (!cachedTree) {
    return extractCsharpStructureViaScanner(content);
  }
  type CsharpTree = ReturnType<ReturnType<typeof getCsharpParser>['parse']>;
  const tree = cachedTree as CsharpTree;
  const namespaces: string[] = [];
  const usingStaticPaths: string[] = [];

  const visit = (node: SyntaxNode): void => {
    if (
      node.type === 'namespace_declaration' ||
      node.type === 'file_scoped_namespace_declaration'
    ) {
      const nameNode = node.childForFieldName('name');
      if (nameNode !== null) namespaces.push(nameNode.text);
    } else if (node.type === 'using_directive') {
      const path = usingStaticPath(node);
      if (path !== undefined) usingStaticPaths.push(path);
    }
    for (const child of node.namedChildren) {
      if (child !== null) visit(child);
    }
  };

  visit(tree.rootNode);
  return { namespaces, usingStaticPaths };
}

/** The grammar represents the alias as the name field, and the static keyword
 * as an unnamed token. Inspect only this directive's source text. */
function usingStaticPath(node: SyntaxNode): string | undefined {
  if (!/^\s*(?:global\s+)?using\s+static\s/.test(node.text)) return undefined;
  const alias = node.childForFieldName('name');
  if (alias === null) return node.namedChildren[0]?.text;
  return node.namedChildren.find((child) => child !== null && child.startIndex !== alias.startIndex)
    ?.text;
}

/** Content + (optional) pre-parsed tree-sitter trees keyed by filePath.
 *  The orchestrator builds `fileContents` from the pipeline's file list;
 *  `treeCache` is currently always empty (its only producer, the sequential
 *  parser, was removed), so the providers re-parse. Kept as an extension
 *  point that would let cache hits avoid a second `parser.parse()`. */
export interface CsharpSiblingInputs {
  readonly resolutionConfig?: unknown;
  readonly fileContents: ReadonlyMap<string, string>;
  readonly treeCache?: { get(filePath: string): unknown };
}

interface NamespaceBucket {
  /** Module scopes that contribute return-type bindings. */
  readonly scopes: Scope[];
  readonly classDefs: SymbolDefinition[];
}

type Augmentations = Map<ScopeId, Map<string, BindingRef[]>>;

/** Install shared namespace bindings and each declaration's ordered lookup tiers. */
export function populateCsharpNamespaceSiblings(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  inputs: CsharpSiblingInputs,
): void {
  installExtensionFacts(
    indexes,
    parsedFiles,
    inputs.resolutionConfig as CsharpResolutionConfig | undefined,
  );
  const structures = new Map<string, CsharpFileStructure>();
  const buckets = new Map<string, NamespaceBucket>();
  const fileByPath = new Map<string, ParsedFile>();
  for (const parsed of parsedFiles) {
    fileByPath.set(parsed.filePath, parsed);
    const content = inputs.fileContents.get(parsed.filePath);
    if (content === undefined) continue;
    const structure = extractFileStructure(content, inputs.treeCache?.get(parsed.filePath));
    structures.set(parsed.filePath, structure);
    collectNamespaceMembers(parsed, structure.namespaces[0] ?? '', buckets);
  }
  for (const [name, bucket] of buckets) {
    installReturnTypeBindings(indexes, name, bucket);
    installNamespaceClasses(indexes, name, bucket.classDefs);
  }
  const globalUsings = compilationGlobalUsings(parsedFiles, inputs.resolutionConfig);
  for (const parsed of parsedFiles) {
    const moduleScope = parsed.scopes.find((scope) => scope.kind === 'Module');
    if (!moduleScope) continue;
    const structure = structures.get(parsed.filePath);
    const globals = globalUsings?.(parsed.filePath);
    installNamespaceLookup(
      parsed,
      moduleScope,
      structure?.namespaces ?? [],
      inputs,
      indexes,
      globals,
    );
    const staticPaths = new Set(structure?.usingStaticPaths);
    for (const directive of globals ?? []) {
      if (directive.kind === 'namespace' && directive.importsMembers && directive.targetRaw) {
        staticPaths.add(directive.targetRaw);
      }
    }
    importStaticMethods(moduleScope.id, [...staticPaths], indexes, buckets, fileByPath);
  }
}

function namespaceBucket(name: string, buckets: Map<string, NamespaceBucket>): NamespaceBucket {
  let bucket = buckets.get(name);
  if (!bucket) {
    bucket = { scopes: [], classDefs: [] };
    buckets.set(name, bucket);
  }
  return bucket;
}

function collectNamespaceMembers(
  parsed: ParsedFile,
  name: string,
  buckets: Map<string, NamespaceBucket>,
): void {
  const moduleScope = parsed.scopes.find((s) => s.kind === 'Module');
  if (moduleScope) namespaceBucket(name, buckets).scopes.push(moduleScope);
  // Separate namespace blocks in one file may each declare a class with the
  // same simple name. Resolve the owner of a static import by its full path.
  const names = csharpNameScopes(parsed);
  // With namespace scopes present, a module-level type belongs to the global
  // namespace. Only use the scanner when no namespace has a bound name.
  const fallback =
    name && parsed.scopes.some((s) => names.get(s.id)?.kind === 'Namespace') ? '' : name;
  for (const scope of parsed.scopes) {
    if (scope.kind !== 'Class' || scope.parent === null) continue;
    const parent = names.get(scope.parent);
    if (!parent || parent.kind === 'Class') continue;
    const def = scope.ownedDefs.find(isTypeDef);
    if (def) namespaceBucket(parent.path || fallback, buckets).classDefs.push(def);
  }
}

/** Share each module's return types once. Copying siblings' bindings into
 * each file is quadratic on concentrated namespaces (#1871, #1954). */
function installReturnTypeBindings(
  indexes: ScopeResolutionIndexes,
  namespace: string,
  bucket: NamespaceBucket,
): void {
  const namespaces = indexes.namespaceTypeBindings as Map<string, Map<string, TypeRef>>;
  let bindings =
    namespace === ''
      ? (indexes.workspaceTypeBindings as Map<string, TypeRef>)
      : namespaces.get(namespace);
  for (const scope of bucket.scopes) {
    if (!scope.typeBindings.size) continue;
    if (!bindings) {
      bindings = new Map();
      namespaces.set(namespace, bindings);
    }
    for (const [name, type] of scope.typeBindings) {
      if (!bindings.has(name)) bindings.set(name, type);
    }
  }
}

function namespaceScopesInOrder(parsed: ParsedFile): Scope[] {
  return parsed.scopes
    .filter((s) => s.kind === 'Namespace')
    .sort((a, b) => comparePositions(a.range.startLine, a.range.startCol, b.range));
}

function namespaceNames(
  scopes: readonly Scope[],
  declared: readonly string[],
): Map<ScopeId, string> {
  const names = new Map<ScopeId, string>();
  for (const [i, scope] of scopes.entries()) {
    const name = declaredNameAt(declared, scopes.length, i);
    if (name === undefined) continue;
    const parent = scope.parent === null ? undefined : names.get(scope.parent);
    names.set(scope.id, parent === undefined ? name : `${parent}.${name}`);
  }
  return names;
}

/** Find the first namespace terminator outside line and block comments. */
function namespaceLineEnd(text: string, start: number, inComment: boolean) {
  let column = start;
  while (column < text.length) {
    if (inComment) {
      const close = text.indexOf('*/', column);
      if (close === -1) return { inComment: true };
      inComment = false;
      column = close + 2;
      continue;
    }
    if (text.startsWith('//', column)) break;
    if (text.startsWith('/*', column)) {
      inComment = true;
      column += 2;
      continue;
    }
    const char = text[column++];
    if (char === '{' || char === ';') return { inComment, terminator: char };
  }
  return { inComment };
}

function isFileScoped(scope: Scope, lines: readonly string[]): boolean {
  const first = scope.range.startLine - 1;
  let inComment = false;
  for (let line = first; line < scope.range.endLine; line++) {
    const end = namespaceLineEnd(
      lines[line] ?? '',
      line === first ? scope.range.startCol : 0,
      inComment,
    );
    if (end.terminator) return end.terminator === ';';
    inComment = end.inComment;
  }
  return false;
}

function installNamespaceLookup(
  parsed: ParsedFile,
  moduleScope: Scope,
  declared: readonly string[],
  inputs: CsharpSiblingInputs,
  indexes: ScopeResolutionIndexes,
  globals?: readonly CsharpParsedImport[],
): void {
  const namespaceScopes = namespaceScopesInOrder(parsed);
  const namesByScope = namespaceNames(namespaceScopes, declared);
  const usings = usingTargetsByDeclaration(parsed, declared, namespaceScopes, globals);
  const scopesById = new Map(namespaceScopes.map((scope) => [scope.id, scope]));
  const sourceLines = (inputs.fileContents.get(parsed.filePath) ?? '').split('\n');
  const fileScoped = namespaceScopes.find((scope) => isFileScoped(scope, sourceLines));
  const accessibleNamespacesByScope = indexes.accessibleNamespacesByScope as Map<ScopeId, string[]>;
  const namespaceTiers = indexes.namespaceLookupTiersByScope as
    | Map<ScopeId, readonly (readonly string[])[]>
    | undefined;
  const install = (scopeId: ScopeId, owner?: Scope): void => {
    const tiers: string[][] = [];
    const seen = new Set<string>();
    const imported: string[] = [];
    const extensions: (readonly ExtensionImport[])[] = [];
    const addImports = (targets: readonly ExtensionImport[]): void => {
      if (!targets.length) return;
      const paths = targets.map((t) => t.path);
      tiers.push(paths);
      imported.push(...paths);
      extensions.push(targets);
    };
    const addNamespace = (name: string, typesOnly = false): void => {
      if (!seen.has(name)) {
        seen.add(name);
        tiers.push([name]);
        if (!typesOnly) extensions.push([{ path: name }]);
      }
    };
    const visited = new Set<ScopeId>();
    let current = owner;
    while (current !== undefined && !visited.has(current.id)) {
      visited.add(current.id);
      const name = namesByScope.get(current.id);
      if (name !== undefined) {
        addNamespace(name);
        addImports(usings.byDeclaration.get(current.id) ?? []);
        for (const enclosing of enclosingNamespaces(name)) addNamespace(enclosing);
      }
      current = current.parent === null ? undefined : scopesById.get(current.parent);
    }
    addNamespace('');
    addImports(usings.compilationUnit);
    // Extension imports name the exact namespace or static class. Parent namespaces
    // synthesized below for type lookup do not import their extension methods.
    for (const target of imported) {
      for (const prefix of enclosingNamespaces(target)) addNamespace(prefix, true);
    }
    extensionLookupTiers(indexes)?.set(scopeId, extensions);
    accessibleNamespacesByScope.set(scopeId, [...new Set(tiers.flat())]);
    namespaceTiers?.set(scopeId, tiers);
  };

  install(moduleScope.id, fileScoped);
  for (const scope of namespaceScopes) install(scope.id, scope);
}

function simpleTypeOrMemberName(def: SymbolDefinition): string {
  const name = def.qualifiedName ?? '';
  return name.slice(name.lastIndexOf('.') + 1);
}

function staticImportClass(path: string, buckets: ReadonlyMap<string, NamespaceBucket>) {
  const dot = path.lastIndexOf('.');
  if (dot === -1) return undefined;
  const name = path.slice(dot + 1);
  return buckets
    .get(path.slice(0, dot))
    ?.classDefs.find((def) => simpleTypeOrMemberName(def) === name);
}

function staticImportName(
  member: SymbolDefinition,
  owner: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
): string | undefined {
  if (member.ownerId !== owner.nodeId) return undefined;
  if (member.type !== 'Method' && member.type !== 'Function') return undefined;
  // Extension methods imported with using static are only visible in receiver lookup.
  if (signatureOf(member, indexes)) return undefined;
  return simpleTypeOrMemberName(member);
}

/** Per-import, append only to the mutable augmentation channel. Seed each
 * name's de-duplication set once, even across repeated imports. */
function importStaticMethods(
  scopeId: ScopeId,
  paths: readonly string[],
  indexes: ScopeResolutionIndexes,
  buckets: ReadonlyMap<string, NamespaceBucket>,
  fileByPath: ReadonlyMap<string, ParsedFile>,
): void {
  const seenByName = new Map<string, Set<string>>();
  const augmentations = indexes.bindingAugmentations as Augmentations;
  for (const path of paths) {
    const owner = staticImportClass(path, buckets);
    if (!owner) continue;
    for (const member of fileByPath.get(owner.filePath)?.localDefs ?? []) {
      const name = staticImportName(member, owner, indexes);
      if (!name) continue;
      const bindings = getAugmentationBucket(augmentations, scopeId, name);
      appendBindingOnce(seenByName, name, bindings, {
        def: member,
        origin: 'import',
        visibility: 'static-member-import',
      });
    }
  }
}

/** Keep all partial declarations with distinct IDs while appending each ID once. */
function appendBindingOnce(
  seenByName: Map<string, Set<string>>,
  name: string,
  bindings: BindingRef[],
  binding: BindingRef,
): void {
  let seen = seenByName.get(name);
  if (!seen) {
    seen = new Set(bindings.map((b) => b.def.nodeId));
    seenByName.set(name, seen);
  }
  if (seen.has(binding.def.nodeId)) return;
  seen.add(binding.def.nodeId);
  bindings.push(binding);
}

/** Store each class once per namespace, including the global namespace.
 * Lookup uses each declaration's ordered accessibility list and local
 * shadowing. Per-file copies made large solutions quadratic (#1871). */
function installNamespaceClasses(
  indexes: ScopeResolutionIndexes,
  namespace: string,
  defs: readonly SymbolDefinition[],
): void {
  const namespaces = indexes.namespaceFqnBindings as Map<string, Map<string, BindingRef[]>>;
  let names = namespaces.get(namespace);
  const seenByName = new Map<string, Set<string>>();
  for (const def of defs) {
    const name = simpleTypeOrMemberName(def);
    if (!name) continue;
    if (!names) {
      names = new Map();
      namespaces.set(namespace, names);
    }
    let bindings = names.get(name);
    if (!bindings) {
      bindings = [];
      names.set(name, bindings);
    }
    appendBindingOnce(seenByName, name, bindings, { def, origin: 'namespace' });
  }
}

/** Get-or-create a mutable inner bucket inside the `bindingAugmentations`
 *  channel. The inner arrays here are mutable by contract (see
 *  `ScopeResolutionIndexes.bindingAugmentations` doc + scope-resolver I8);
 *  callers may `push` directly. Allocating the outer/inner Maps lazily
 *  keeps the augmentation footprint zero for files with no cross-file
 *  fanout. */
function getAugmentationBucket(
  augmentations: Map<ScopeId, Map<string, BindingRef[]>>,
  scopeId: ScopeId,
  name: string,
): BindingRef[] {
  let scopeBindings = augmentations.get(scopeId);
  if (scopeBindings === undefined) {
    scopeBindings = new Map<string, BindingRef[]>();
    augmentations.set(scopeId, scopeBindings);
  }
  let bucketArr = scopeBindings.get(name);
  if (bucketArr === undefined) {
    bucketArr = [];
    scopeBindings.set(name, bucketArr);
  }
  return bucketArr;
}

/** `using` targets of one file, grouped by the declaration that owns them. */
interface UsingTargetsByDeclaration {
  readonly byDeclaration: ReadonlyMap<ScopeId, readonly ExtensionImport[]>;
  /** Directives at compilation-unit level. */
  readonly compilationUnit: readonly ExtensionImport[];
}

/**
 * Group a file's `using` targets by the declaration that owns them, which is
 * the level C# name lookup consults them at.
 *
 * A directive belongs to the last namespace declaration that starts before it.
 * For a block namespace, that declaration contains it. A file-scoped
 * `namespace X;` scope covers only its own line, and the directives after it
 * still belong to `X`. Directives cannot follow a closed block namespace
 * (CS1529), so the rule needs no other case. Namespace scopes pair with
 * `declared` by source order. When the counts disagree, as with an incomplete
 * line scan, every namespace-level directive goes to the first declared
 * namespace.
 */
function usingTargetsByDeclaration(
  parsed: ParsedFile,
  declared: readonly string[],
  namespaceScopes: readonly Scope[],
  globals?: readonly CsharpParsedImport[],
): UsingTargetsByDeclaration {
  const byDeclaration = new Map<ScopeId, ExtensionImport[]>();
  const compilationUnit: ExtensionImport[] = [];
  const imports = globals
    ? [...parsed.parsedImports.filter((imp) => !imp.global), ...globals]
    : parsed.parsedImports;
  for (const imp of imports as readonly CsharpParsedImport[]) {
    if (imp.kind !== 'namespace' || imp.targetRaw === null) continue;
    const target = { path: imp.targetRaw, staticClass: imp.importsMembers === true };
    const at = imp.global ? undefined : imp.atRange;
    const owner = at ? precedingNamespace(namespaceScopes, at) : -1;
    const name = owner === -1 ? undefined : declaredNameAt(declared, namespaceScopes.length, owner);
    if (name === undefined) {
      compilationUnit.push(target);
      continue;
    }
    const ownerScope = namespaceScopes[owner];
    if (ownerScope !== undefined) {
      const ownTargets = byDeclaration.get(ownerScope.id) ?? [];
      ownTargets.push(target);
      byDeclaration.set(ownerScope.id, ownTargets);
    }
  }
  return { byDeclaration, compilationUnit };
}

function precedingNamespace(scopes: readonly Scope[], at: Scope['range']): number {
  let lo = 0;
  let hi = scopes.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const scope = scopes[mid];
    if (scope && comparePositions(at.startLine, at.startCol, scope.range) > 0) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** The declared namespace name for the `index`-th Namespace scope, or the first
 *  declared name when scopes and declarations do not pair one-to-one. */
function declaredNameAt(
  declared: readonly string[],
  scopeCount: number,
  index: number,
): string | undefined {
  return declared.length === scopeCount ? declared[index] : declared[0];
}

/** Sign of position (`line`, `col`) relative to the start of `range`. */
function comparePositions(line: number, col: number, range: Scope['range']): number {
  return line !== range.startLine ? line - range.startLine : col - range.startCol;
}

/** The namespaces enclosing a dotted namespace name, innermost first:
 *  `A.B.C` → `A.B`, `A`. The global namespace is not included. */
function enclosingNamespaces(ns: string): string[] {
  const segments = ns.split('.');
  const out: string[] = [];
  for (let i = segments.length - 1; i > 0; i--) out.push(segments.slice(0, i).join('.'));
  return out;
}

function isTypeDef(def: SymbolDefinition): boolean {
  return (
    def.type === 'Class' ||
    def.type === 'Interface' ||
    def.type === 'Struct' ||
    def.type === 'Record' ||
    def.type === 'Delegate' ||
    def.type === 'Enum'
  );
}
