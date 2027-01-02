/**
 * Decompose a TypeScript `import_statement` / re-export `export_statement` /
 * dynamic `call_expression(import)` into one `CaptureMatch` per imported
 * name.
 *
 * Why split here? The `LanguageProvider.interpretImport` contract is
 * one `ParsedImport` per call. Tree-sitter delivers
 *
 *   import D, { X as Y, type Z } from './m'
 *
 * as a single `import_statement` match, so without decomposition we'd
 * lose names. The synthesized markers (`@import.kind` / `@import.name`
 * / `@import.alias` / `@import.source`) carry everything
 * `interpretTsImport` needs to recover the `ParsedImport` shape —
 * see `interpret.ts`.
 *
 * Kinds we emit and how `interpret.ts` maps them to `ParsedImport`:
 *
 *   - `default`            : `import D from './m'`          → alias (importedName=default)
 *   - `named`              : `import { X } from './m'`      → named
 *   - `named-alias`        : `import { X as Y } from './m'` → alias
 *   - `namespace`          : `import * as N from './m'`     → namespace
 *   - `reexport`           : `export { X } from './m'`      → reexport
 *   - `reexport-alias`     : `export { X as Y } from './m'` → reexport (with alias)
 *   - `reexport-wildcard`  : `export * from './m'`          → wildcard
 *   - `reexport-namespace` : `export * as ns from './m'`    → namespace (local=ns,imported=source)
 *   - `dynamic`            : `import('./m')` / `import(x)`  → dynamic-resolved or dynamic-unresolved
 *
 * Type-only constructs (`import type { X }`, `import { type X }`,
 * `export type { X }`) emit the same kinds as runtime forms — at the
 * TypeScript scope-resolution layer, types and values share the same
 * lookup, so the KIND is unchanged. They additionally carry an
 * `@import.type-only` marker, because `tsc` deletes them: no `require` /
 * `import` for the source module survives in the emitted JavaScript, so
 * the pair cannot force a module-initialization order. `check --cycles`
 * is the consumer — see `graph-bridge/imports-to-edges.ts`.
 *
 * Both spellings put the `type` keyword in a different place, so both are
 * read (see `hasTypeKeyword`):
 *
 *   import type { X, Y } from './m'   — anonymous `type` token on the
 *                                       `import_statement`, covering EVERY
 *                                       specifier it decomposes to
 *   import { type X, Y } from './m'   — anonymous `type` token on the
 *                                       `import_specifier`, covering only X
 *
 * The marker is therefore per-specifier, which is what makes the mixed
 * statement come out right: `X` is erased, `Y` is not, and the pair
 * `./m` is a real initialization dependency because of `Y`. Emission
 * dedupes per `(sourceFile, targetFile)` and lets any non-erased edge win,
 * so a statement counts as type-only exactly when every specifier it
 * decomposes to is — without this file having to aggregate anything.
 *
 * Type-only stars retain the erasure fact through the grammar's exact
 * recovery shape for the keyword.
 *
 * Side-effect imports (`import './polyfill'`) produce a single match
 * with `kind: 'side-effect'`. The shared finalize algorithm resolves
 * the target file and emits a file-level IMPORTS edge, but
 * materializes no `BindingRef` (matching the legacy DAG, which counts
 * `import './polyfill'` as a module-reachability dependency only).
 */

import type { Capture, CaptureMatch, NameClaim } from 'gitnexus-shared';
import type Parser from 'tree-sitter';
import { afterTrivia, isModuleBinding, literalMethodName, unwrapLiteral } from './identifiers.js';
import type { Change } from './syntax-recovery.js';
import {
  findChild,
  nodeToCapture,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';

import type { EsmExportEvidence, LocalExportSpecifier } from '../../ts-js-export-marker.js';
import {
  canonicalModuleExportName,
  decodeIdentifierEscapes,
  decodeStringLiteral,
} from '../../utils/ecmascript-literals.js';

/** Erased imports cannot supply a runtime value, even through constructor fallback. */
export function addImportClaim(claims: NameClaim[], claim: NameClaim): void {
  claims.push(claim);
  if (claim.purpose === 'type') claims.push({ ...claim, kind: 'blocked', purpose: 'value' });
}

type ImportKind =
  | 'default'
  | 'named'
  | 'named-alias'
  | 'namespace'
  | 'reexport'
  | 'reexport-alias'
  | 'reexport-wildcard'
  | 'reexport-namespace'
  | 'dynamic'
  | 'side-effect';

interface ImportSpec {
  readonly createsBinding?: true;
  readonly kind: ImportKind;
  /** Module path as written (quotes stripped): `./m`, `numpy`, `@scope/pkg`.
   *  `null` only for dynamic imports whose argument isn't a string literal. */
  readonly source: string | null;
  /** Imported name from the source (or `''` when N/A, e.g. default imports
   *  use `'default'`, wildcards use `'*'`). */
  readonly name: string;
  /** Local alias — only present for aliased forms. */
  readonly alias?: string;
  /** Node to anchor the synthesized captures (for range + match provenance). */
  readonly atNode: SyntaxNode;
  /** Set on `dynamic` kind imports when the argument is a string literal —
   *  enables `interpretTsImport` to emit `dynamic-resolved`. */
  readonly literalSource?: boolean;
  /** This specifier is erased by `tsc` (`import type` / `{ type X }`) —
   *  enables `interpretTsImport` to set `ParsedImport.typeOnly`. */
  readonly typeOnly?: boolean;
}

/**
 * Cheap prefilter for {@link hasTypeKeyword}.
 *
 * The keyword's text is exactly `type`, and every specifier lies inside its
 * statement's text, so a statement whose text holds no `type` substring
 * anywhere cannot carry the token at either level. Sound in one direction only,
 * which is the direction that matters: it can admit a statement that turns out
 * to have no keyword (`import { getType }`), never reject one that has it.
 *
 * Worth the extra test because the two are not the same order of cost.
 * `node.text` is one slice; {@link hasTypeKeyword} crosses the N-API boundary
 * and allocates a node wrapper once per direct child, and it runs per statement
 * AND per specifier — so a statement of N specifiers pays N+1 walks.
 *
 * It pays most where there is nothing to find, and that case is not rare:
 * `javascript/captures.ts` shares this decomposer, JavaScript has no
 * `import type` at all, and no `.js` import can contain the token — so every
 * JavaScript file was paying the full walk, never early-exiting, for an answer
 * that is structurally always `false`.
 */
function mayHaveTypeKeyword(stmtNode: SyntaxNode): boolean {
  return stmtNode.text.includes('type');
}

/**
 * Does this node carry the `type` keyword that erases the import?
 *
 * The keyword is an ANONYMOUS token, so `findChild` (named children only)
 * cannot see it and the direct child list has to be walked. Two nodes are
 * ever asked:
 *
 *   - `import_statement` / `export_statement` — `import type { X } from './m'`
 *   - `import_specifier` / `export_specifier` — `import { type X } from './m'`
 *
 * Only DIRECT children are considered. A nested `type` token means something
 * else entirely — `export type Foo = Bar` puts one inside the child
 * `type_alias_declaration` — and a subtree scan would read those as erasure.
 * No NAMED node in this grammar is called `type`, so matching the type name
 * alone identifies the keyword without asking about `isNamed`, whose spelling
 * differs between tree-sitter bindings.
 *
 * `field-extractors/configs/helpers.ts`'s `hasKeyword` walks the same direct
 * children and must NOT be reused here, for a sharper reason than the walk: it
 * matches on `child.text.trim()`, not on the node type. `import type from './m'`
 * is a DEFAULT import binding the name `type`, and its `import_clause`'s whole
 * text is `type` — so `hasKeyword` reports erasure for an import that really
 * runs, and the pair would be dropped from cycle reporting. Matching the token's
 * TYPE is what separates the keyword from an identifier that happens to spell
 * it.
 */
function hasTypeKeyword(node: SyntaxNode): boolean {
  for (let i = 0; i < node.childCount; i++) {
    if (node.child(i)?.type === 'type') return true;
  }
  return false;
}

/** Recognize only the grammar's isolated error node for a type-only star. */
function isRecoveredTypeOnlyStar(node: SyntaxNode): boolean {
  const parts = node.children.filter((child) => child.type !== 'comment');
  const [keyword, type, star, from, source, terminator] = parts;
  return (
    keyword?.type === 'export' &&
    type?.type === 'ERROR' &&
    type.text === 'type' &&
    (star?.type === '*' || star?.type === 'namespace_export') &&
    !star.hasError &&
    from?.type === 'from' &&
    source?.type === 'string' &&
    !source.hasError &&
    (parts.length === 5 || (parts.length === 6 && terminator?.type === ';'))
  );
}

// A recovered type-only export may also specify a loader. Keep both facts
// by statement offset, without retaining syntax nodes or the probe tree.
const recoveredExportLoaders = new WeakMap<Parser.Tree, Map<number, Capture | undefined>>();
const recoveredDataExports = new WeakMap<Parser.Tree, Set<number>>();

function isTypedGrammar(root: SyntaxNode): boolean {
  const grammar = (root.tree as Parser.Tree & { language?: Parser.Language }).language;
  return grammar?.nodeTypeInfo?.some((node) => node.type === 'type_alias_declaration') === true;
}

const escapedFrom = String.raw`\u0066rom`;
const escapedType = String.raw`\u0074ype`;
interface AssignmentExports {
  direct?: CaptureMatch[];
  aliases?: CaptureMatch[];
}

const exportedAssignments = new WeakMap<Parser.Tree, Map<number, AssignmentExports>>();

function assignmentExports(statement: SyntaxNode): AssignmentExports {
  const entries = exportedAssignments.get(statement.tree) ?? new Map<number, AssignmentExports>();
  const entry = entries.get(statement.startIndex) ?? {};
  entries.set(statement.startIndex, entry);
  exportedAssignments.set(statement.tree, entries);
  return entry;
}

// "type" can itself name a require binding, or modify a binding named
// "from". A single from before a string still imports a value named type.
function contextualImportBinding(first: SyntaxNode | null, changes: Change[]) {
  if (first?.text !== 'type') return;
  const second = nextImportToken(first);
  if (second?.type === '=') {
    changes.push({ at: first.startIndex, end: first.endIndex, token: escapedType });
    return;
  }
  if (second?.text !== 'from') return;
  const next = nextImportToken(second);
  if (next?.type === '=' || (next?.isError && next.text === 'from'))
    changes.push({ at: second.startIndex, end: second.endIndex, token: escapedFrom });
}

// A missing semicolon or ASI splits an exported require into an internal
// alias and a string expression. An explicit semicolon keeps them separate.
function exportedAssignmentChange(statement: SyntaxNode, changes: Change[]) {
  const alias = statement.childForFieldName('declaration');
  if (alias?.type !== 'import_alias') return;
  let last = alias.lastChild;
  while (last && (last.isMissing || last.type === 'comment')) last = last.previousSibling;
  if (
    last?.text !== 'require' ||
    nextImportToken(statement)?.firstNamedChild?.type !== 'parenthesized_expression'
  )
    return;
  const keyword = statement.firstChild;
  if (keyword?.type !== 'export') return;
  changes.push({ at: keyword.startIndex, end: keyword.endIndex, token: ' ' });
  if (alias.firstChild) contextualImportBinding(nextImportToken(alias.firstChild), changes);
}

function brokenImportHead(statement: SyntaxNode) {
  if (statement.type === 'import_statement' && statement.firstChild)
    return nextImportToken(statement.firstChild);
  // A broken import assignment can look like a dynamic import with
  // the binding and require keyword inside one error node.
  if (statement.type !== 'expression_statement') return null;
  const keyword = statement.firstNamedChild?.childForFieldName('function');
  const error = keyword?.type === 'import' ? nextImportToken(keyword) : null;
  return error?.isError ? error.firstChild : null;
}

export function importKeywordChanges(root: SyntaxNode, source: string, changes: Change[]) {
  if (!source.includes('import')) return;
  if (
    !root.hasError &&
    (!source.includes('require') || !/\bexport\b\s*(?:import\b|\/[*/])/u.test(source))
  )
    return;
  if (!isTypedGrammar(root)) return;
  for (const statement of root.namedChildren) {
    if (statement.type === 'export_statement') exportedAssignmentChange(statement, changes);
    else if (statement.hasError) contextualImportBinding(brokenImportHead(statement), changes);
  }
}

// Temporarily omit "export" to parse the real require clause. Only the
// validated, top-level assignment can publish the resulting namespace.
function rememberExportedAssignment(root: SyntaxNode, source: string, end: number) {
  const keyword = root.descendantForIndex(afterTrivia(root, source, end));
  const statement = keyword.parent;
  if (
    keyword.type !== 'import' ||
    statement?.type !== 'import_statement' ||
    statement.parent?.type !== 'program'
  )
    return false;
  return rememberRequireExport(statement);
}

function rememberRequireExport(statement: SyntaxNode) {
  const clause = findChild(statement, 'import_require_clause');
  const name = clause && findChild(clause, 'identifier');
  const specifier = clause && extractSource(clause);
  if (!name || !isModuleBinding(name.text) || specifier === null) return false;
  assignmentExports(statement).direct = assignmentNamespace(
    statement,
    name,
    specifier,
    hasTypeKeyword(statement),
  );
  return true;
}

export function validateImportKeyword(
  root: SyntaxNode,
  source: string,
  { at, end, token }: Change,
) {
  if (token === ' ') return rememberExportedAssignment(root, source, end);
  if (token !== escapedFrom && token !== escapedType) return;
  const name = root.descendantForIndex(at);
  const clause = name.parent;
  const statement = clause?.parent;
  return (
    name.type === 'identifier' &&
    name.startIndex === at &&
    name.endIndex === end &&
    (clause?.type === 'import_clause' || clause?.type === 'import_require_clause') &&
    statement?.type === 'import_statement' &&
    statement.parent?.type === 'program' &&
    hasTypeKeyword(statement) === (token === escapedFrom)
  );
}

function nextImportToken(node: SyntaxNode) {
  let next = node.nextSibling;
  while (next?.type === 'comment') next = next.nextSibling;
  return next;
}

// TS7 accepts import.defer(source, options). The grammar isolates either
// ".defer" or, with a comment after the dot, "import." before a defer call.
function deferredCallMarker(keyword: SyntaxNode): Change | undefined {
  const parent = keyword.parent;
  if (!parent?.isError && parent?.type !== 'call_expression') return;
  const marker = parent.isError ? parent : nextImportToken(keyword);
  if (!marker?.isError) return;
  const parts = marker.children.filter((node) => node.type !== 'comment');
  if (parts.length !== 2 || (parent.isError && parts[0].type !== 'import')) return;
  const dot = parent.isError ? parts[1] : parts[0];
  const phase = parent.isError ? nextImportToken(marker)?.childForFieldName('function') : parts[1];
  if (dot.type === '.' && phase?.type === 'identifier' && phase.text === 'defer')
    return { at: dot.startIndex, end: phase.endIndex, token: ' ' };
}

function validDeferredCall(call: SyntaxNode, at: number, end: number): boolean {
  const keyword = call.childForFieldName('function');
  const args = call.childForFieldName('arguments');
  if (
    keyword?.type !== 'import' ||
    keyword.endIndex > at ||
    args?.type !== 'arguments' ||
    args.startIndex < end ||
    call.text[at - call.startIndex] !== '.' ||
    importTypeMember(call)
  )
    return false;
  return validDeferredArguments(args);
}

/** The grammar represents import.defer as a meta property, like import.meta. */
export function deferredImportCall(call: SyntaxNode): boolean {
  const fn = call.childForFieldName('function');
  if (fn?.type !== 'meta_property' || fn.lastChild?.type !== 'defer' || call.hasError) return false;
  const args = call.childForFieldName('arguments');
  return !!args && !importTypeMember(call) && validDeferredArguments(args);
}

function validDeferredArguments(args: SyntaxNode): boolean {
  // One or two arguments, with an optional trailing comma and no holes.
  const values = args.children.filter((node) => node.type !== 'comment').slice(1, -1);
  return (
    values.length > 0 &&
    values.length <= 4 &&
    values.every((node, i) =>
      i % 2 === 1 ? node.type === ',' : node.isNamed && node.type !== 'spread_element',
    )
  );
}

// TS 5.9 permits a deferred namespace. Deferral affects evaluation, not
// the imported binding. Never remove an ordinary default named defer.
export function deferredImportChanges(root: SyntaxNode, source: string): Change[] {
  if (
    !root.hasError ||
    !source.includes('defer') ||
    !source.includes('import') ||
    !isTypedGrammar(root)
  )
    return [];
  const changes: Change[] = [];
  for (const statement of root.namedChildren) {
    if (statement.type !== 'import_statement' || !statement.hasError) continue;
    let token = statement.firstNamedChild;
    while (token?.type === 'comment') token = token.nextNamedSibling;
    if (token?.isError && token.text === 'defer')
      changes.push({ at: token.startIndex, end: token.endIndex, token: ' ' });
  }
  for (const keyword of root.descendantsOfType('import')) {
    const phase = deferredCallMarker(keyword);
    if (phase) changes.push(phase);
  }
  return changes;
}

export function validDeferredImports(root: SyntaxNode, changes: readonly Change[]): boolean {
  for (const { at, end } of changes) {
    const owner = root.descendantForIndex(at);
    if (owner.type === 'call_expression') {
      if (!validDeferredCall(owner, at, end)) return false;
      continue;
    }
    if (owner.type !== 'import_statement' || owner.parent?.type !== 'program') return false;
    const [keyword, clause] = owner.children.filter((node) => node.type !== 'comment');
    if (
      keyword.type !== 'import' ||
      keyword.endIndex > at ||
      clause.type !== 'import_clause' ||
      clause.startIndex < end
    )
      return false;
    const namespace = clause.firstNamedChild;
    if (clause.namedChildCount !== 1 || namespace?.type !== 'namespace_import') return false;
    const name = findChild(namespace, 'identifier');
    const path = owner.childForFieldName('source');
    if (!name || !isModuleBinding(name.text) || !path || decodeStringLiteral(path.text) === null)
      return false;
  }
  return true;
}

/** The TS grammar supports "export type { ... }" but not "export type *".
 * Validate its star production separately from the erasure marker. */
export function typeStarChanges(root: SyntaxNode, source: string): Change[] {
  if (
    !root.hasError ||
    !source.includes('export') ||
    !source.includes('*') ||
    !source.includes('type') ||
    !isTypedGrammar(root)
  )
    return [];
  const changes: Change[] = [];
  for (const token of root.descendantsOfType(['type', 'identifier'])) {
    // After a line break the scanner can read "type * from" as a broken product.
    const parent = token.parent;
    if (!parent) continue;
    const misplaced =
      token.type === 'identifier'
        ? parent.type === 'binary_expression' && parent.hasError
        : parent.isError;
    if (!misplaced || token.text !== 'type') continue;
    let star = token.nextSibling ?? parent.nextSibling;
    while (star?.type === 'comment') star = star.nextSibling;
    if (!star || source[star.startIndex] !== '*') continue;
    // A second, non-ASCII line break can make the scanner terminate
    // "export" before its star. Never collapse an intervening comment.
    const gap = source.slice(token.endIndex, star.startIndex);
    const end = /^\s*$/u.test(gap) ? star.startIndex : token.endIndex;
    changes.push({ at: token.startIndex, end, token: ' ' });
  }
  return changes;
}

/** External re-exports can occur at the top level of a file or a
 * string-named ambient module. Tree-sitter also accepts them in functions. */
export function isModuleExportSite(statement: SyntaxNode): boolean {
  const body = statement.parent;
  if (body?.type === 'program') return true;
  const owner = body?.type === 'statement_block' ? body.parent : null;
  return (
    owner?.type === 'module' &&
    owner.childForFieldName('name')?.type === 'string' &&
    owner.parent?.type === 'ambient_declaration' &&
    owner.parent.parent?.type === 'program'
  );
}

/** The marker must be the only token between "export" and its star. Never
 * publish a projected star without its type-only classification. */
export function rememberTypeStars(tree: Parser.Tree, markers: readonly Change[]): boolean {
  if (!markers.length) return true;
  const stars = new Map<number, Capture | undefined>();
  for (const { at, end } of markers) {
    const owner = tree.rootNode.descendantForIndex(at);
    if (
      owner.type !== 'export_statement' ||
      !owner.childForFieldName('source') ||
      !isModuleExportSite(owner)
    )
      return false;
    const [keyword, star] = owner.children.filter((node) => node.type !== 'comment');
    if (
      keyword.type !== 'export' ||
      keyword.endIndex > at ||
      star.startIndex < end ||
      (star.type !== '*' && star.type !== 'namespace_export') ||
      stars.has(owner.startIndex)
    )
      return false;
    stars.set(owner.startIndex, undefined);
  }
  recoveredExportLoaders.set(tree, stars);
  return true;
}

/** Runtime consumers must also respect whole-clause and per-specifier erasure. */
export function typeOnlyModuleElement(
  node: SyntaxNode,
  mayHaveType = mayHaveTypeKeyword(node),
): boolean {
  if (!mayHaveType) return false;
  if (hasTypeKeyword(node)) return true;
  return (
    node.type === 'export_statement' &&
    (recoveredExportLoaders.get(node.tree)?.has(node.startIndex) === true ||
      (node.hasError && isRecoveredTypeOnlyStar(node)))
  );
}

export function rememberExportLoaders(
  tree: SyntaxNode['tree'],
  clauses: readonly { owner: number; loader?: Capture; data?: boolean }[],
): void {
  let loaders = recoveredExportLoaders.get(tree);
  let dataExports: Set<number> | undefined;
  for (const { owner, loader, data } of clauses) {
    if (loader) {
      loaders ??= new Map();
      loaders.set(owner, loader);
    }
    if (data) {
      dataExports ??= new Set();
      dataExports.add(owner);
    }
  }
  if (loaders) recoveredExportLoaders.set(tree, loaders);
  if (dataExports) recoveredDataExports.set(tree, dataExports);
}

// An absent option is undefined. A computed or spread option we cannot
// establish is null, so an unknown dynamic request never supplies JS names.
function moduleOption(object: SyntaxNode | null, key: string): SyntaxNode | null | undefined {
  const literal = unwrapLiteral(object);
  if (literal?.type !== 'object') return null;
  let result: SyntaxNode | null | undefined;
  for (const entry of literal.namedChildren) {
    if (entry.type === 'comment') continue;
    if (entry.type !== 'pair') return null;
    const property = entry.childForFieldName('key');
    const name =
      property?.type === 'property_identifier'
        ? decodeIdentifierEscapes(property.text)
        : literalMethodName(property);
    if (name === undefined || (name === '__proto__' && key === 'with')) return null;
    if (name === key) result = entry.childForFieldName('value');
  }
  return result;
}

// HTML and Node use the absence of a type attribute for ordinary JS.
// An explicit or unknown type cannot establish the source's JS exports.
function hasDataAttributes(object: SyntaxNode | null): boolean {
  return moduleOption(object, 'type') !== undefined;
}

export function dynamicImportAllowsCode(options: SyntaxNode): boolean {
  const attributes = moduleOption(options, 'with');
  return attributes === undefined || !hasDataAttributes(attributes);
}

export function isDataModuleRequest(statement: SyntaxNode, attribute?: SyntaxNode): boolean {
  // Recovered exports keep the clause out of the tree. Native ones have
  // the same import_attribute child as an import declaration.
  if (
    !attribute &&
    statement.type === 'export_statement' &&
    recoveredDataExports.get(statement.tree)?.has(statement.startIndex)
  )
    return true;
  const clause = attribute ?? findChild(statement, 'import_attribute');
  return clause?.firstChild?.type === 'with' && hasDataAttributes(clause.lastNamedChild);
}

/** TypeScript accepts one resolution-mode attribute on an import/export type clause.
 * A per-specifier type marker does not change the loader of a value import.
 * Return null for invalid attributes so a recovery pass leaves them alone. */
export function typeImportLoader(
  statement: SyntaxNode,
  attribute = findChild(statement, 'import_attribute'),
): Capture | null | undefined {
  if (statement.hasError || !typeOnlyModuleElement(statement)) return;
  if (!attribute) return recoveredExportLoaders.get(statement.tree)?.get(statement.startIndex);
  if (attribute.firstChild?.type !== 'with') return null;
  return resolutionMode(findChild(attribute, 'object'));
}

function resolutionMode(object: SyntaxNode | undefined | null): Capture | null {
  const entries = object?.namedChildren.filter((n) => n.type !== 'comment');
  if (entries?.length !== 1 || entries[0].type !== 'pair') return null;
  const key = entries[0].childForFieldName('key');
  const value = entries[0].childForFieldName('value');
  if (key?.type !== 'string' || value?.type !== 'string') return null;
  if (decodeStringLiteral(key.text) !== 'resolution-mode') return null;
  return resolutionModeValue(value);
}

function resolutionModeValue(value: SyntaxNode): Capture | null {
  const loader = decodeStringLiteral(value.text);
  if (loader === 'import' || loader === 'require') {
    return syntheticCapture('@import.loader', value, loader);
  }
  return null;
}

/**
 * Decompose static imports, re-exports, dynamic calls and inline type imports.
 *
 *   - `import_statement`             : all static import forms (incl. side-effect)
 *   - `export_statement` (w/ source) : re-exports
 *   - `call_expression` (import fn)  : dynamic `import()`
 *   - `import_type`                  : erased type dependency
 */
export function splitImportStatement(
  stmtNode: SyntaxNode,
  exportEvidence?: EsmExportEvidence,
): CaptureMatch[] {
  if (stmtNode.type === 'call_expression') return splitDynamicImport(stmtNode);
  if (stmtNode.type === 'import_type') return splitImportType(stmtNode);
  const importing = stmtNode.type === 'import_statement';
  if (!importing && stmtNode.type !== 'export_statement') return [];
  const matches = importing
    ? moduleImportMatches(stmtNode, exportEvidence)
    : splitReexport(stmtNode);
  if (isDataModuleRequest(stmtNode)) return dataModuleMatches(stmtNode, matches);
  const loader = matches[0]?.['@import.type-only'] && typeImportLoader(stmtNode);
  if (!loader) return matches;
  return matches.map((match) =>
    match['@import.type-only'] ? { ...match, '@import.loader': loader } : match,
  );
}

function moduleImportMatches(statement: SyntaxNode, evidence?: EsmExportEvidence): CaptureMatch[] {
  const matches = splitImport(statement);
  if (!isModuleImport(statement)) return matches;
  // A native export import publishes the same namespace and aliases as
  // the recovered form, after the local loader has checked the binding.
  if (statement.parent?.type === 'export_statement') rememberRequireExport(statement);
  const aliases = evidence?.localSpecifiers;
  if (!aliases) return matches;
  if (matches.length) return matches.concat(forwardedImportMatches(matches, aliases));
  rememberAssignmentAliases(statement, aliases);
  return matches;
}

function isModuleImport(statement: SyntaxNode): boolean {
  const parent = statement.parent;
  if (parent?.type === 'program') return true;
  return (
    parent?.type === 'export_statement' &&
    parent.parent?.type === 'program' &&
    !parent.hasError &&
    parent.childForFieldName('declaration')?.id === statement.id
  );
}

// Resolve the URL for file reachability only. Keep explicit names so an
// imported value shadows a loader and a re-export takes precedence over stars.
function dataModuleMatches(statement: SyntaxNode, matches: CaptureMatch[]): CaptureMatch[] {
  const first = matches[0];
  const source = first?.['@import.source']?.text;
  if (source === undefined || first['@import.kind'].text === 'side-effect') return matches;
  const result: CaptureMatch[] = [];
  if (
    statement.type === 'export_statement' &&
    matches.some((match) => !match['@import.type-only'])
  ) {
    result.push(
      buildImportMatch(statement, { kind: 'side-effect', source, name: '', atNode: statement }),
    );
  }
  const data = syntheticCapture('@import.data', statement, '');
  for (const match of matches) {
    const kind = match['@import.kind']?.text;
    if (match['@declaration.namespace']) result.push(match);
    else if (kind && kind !== 'reexport-wildcard') result.push({ ...match, '@import.data': data });
  }
  return result;
}

/** A local export of an imported binding forwards the original module entry. */
export function forwardedImportMatches(
  imports: readonly CaptureMatch[],
  specifiers: NonNullable<EsmExportEvidence['localSpecifiers']>,
): CaptureMatch[] {
  const forwarded: CaptureMatch[] = [];
  for (const match of imports) {
    const kind = match['@import.kind'].text;
    if (kind === 'side-effect') continue;
    const name = match['@import.name'].text;
    const local = match['@import.alias']?.text ?? name;
    const aliases = specifiers.get(decodeIdentifierEscapes(local));
    for (const { publicName, typeOnly, createsBinding } of aliases ?? []) {
      const namespace = kind === 'namespace';
      forwarded.push(
        buildImportMatch(publicName, {
          kind: namespace ? 'reexport-namespace' : 'reexport-alias',
          source: match['@import.source'].text,
          name,
          alias: publicName.text,
          atNode: publicName,
          createsBinding,
          typeOnly: typeOnly || match['@import.type-only'] !== undefined,
        }),
      );
      if (namespace) forwarded.push(buildNamespaceDeclarationMatch(publicName, publicName));
    }
  }
  return forwarded;
}

// ─── static imports ─────────────────────────────────────────────────────

function splitImport(stmtNode: SyntaxNode): CaptureMatch[] {
  // `import_statement` shape:
  //   import_clause? "from" string          (static form with bindings)
  //   string                                (side-effect `import './m'`)
  //
  // The `source` field is the string literal — we strip its surrounding
  // quotes. An import without an `import_clause` child is side-effect
  // only and still emits one non-binding match.
  const source = extractSource(stmtNode);
  if (source === null) return [];

  const importClause = findChild(stmtNode, 'import_clause');
  if (importClause === null) {
    // `import './polyfill'` — no clause, no local binding. Emit a
    // side-effect match so the finalize layer still produces a
    // file-level IMPORTS edge (parity with the legacy DAG).
    return [
      buildImportMatch(stmtNode, {
        kind: 'side-effect',
        source,
        name: '',
        atNode: stmtNode,
      }),
    ];
  }

  // `import type ...` erases every specifier in the statement. `import
  // { type X, Y }` erases only the marked ones, which is read per specifier
  // in `decomposeNamedSpecifier`. Default and namespace forms have no
  // per-specifier spelling, so the statement keyword is all there is.
  const mayHaveType = mayHaveTypeKeyword(stmtNode);
  const statementTypeOnly = mayHaveType && hasTypeKeyword(stmtNode);

  const out: CaptureMatch[] = [];
  // An import_clause can have any combination of:
  //   - leading identifier  (default import)
  //   - namespace_import    (* as N)
  //   - named_imports       ({ X, Y as Z })
  for (let i = 0; i < importClause.namedChildCount; i++) {
    const child = importClause.namedChild(i);
    if (child === null) continue;

    if (child.type === 'identifier') {
      // Default import: `import D from './m'`.
      out.push(
        buildImportMatch(stmtNode, {
          kind: 'default',
          source,
          name: 'default',
          alias: child.text,
          atNode: child,
          typeOnly: statementTypeOnly,
        }),
      );
      continue;
    }

    if (child.type === 'namespace_import') {
      // `* as N` — the identifier child is the local binding.
      const aliasId = findChild(child, 'identifier');
      if (aliasId !== null) {
        out.push(
          buildImportMatch(stmtNode, {
            kind: 'namespace',
            source,
            name: source,
            alias: aliasId.text,
            atNode: child,
            typeOnly: statementTypeOnly,
          }),
        );
      }
      continue;
    }

    if (child.type === 'named_imports') {
      for (let j = 0; j < child.namedChildCount; j++) {
        const spec = child.namedChild(j);
        if (spec === null || spec.type !== 'import_specifier') continue;
        const decomposed = decomposeNamedSpecifier(
          spec,
          source,
          stmtNode,
          statementTypeOnly,
          mayHaveType,
        );
        if (decomposed !== null) out.push(decomposed);
      }
      continue;
    }
    // No other named children exist on an `import_clause`. The `type`
    // keyword of `import type { ... }` is an ANONYMOUS token on the
    // statement, not a clause child, and is read by `hasTypeKeyword` above.
  }

  return out;
}

/**
 * Decompose a single `import_specifier` into one match. Handles:
 *
 *   - `{ X }`            → named
 *   - `{ X as Y }`       → named-alias
 *   - `{ type X }`       → named       (+ `@import.type-only`)
 *   - `{ type X as Y }`  → named-alias (+ `@import.type-only`)
 *
 * `statementTypeOnly` is the `import type { … }` form, which erases this
 * specifier regardless of what the specifier itself spells; the two are
 * ORed rather than one overriding the other, because `import type { type X }`
 * is legal-ish input and both spellings mean the same erasure.
 */
function decomposeNamedSpecifier(
  spec: SyntaxNode,
  source: string,
  stmtNode: SyntaxNode,
  statementTypeOnly: boolean,
  mayHaveType: boolean,
): CaptureMatch | null {
  // `import_specifier` layout:
  //   name: identifier | string     (string requires a local alias)
  //   alias: identifier?            (only when `as` is present)
  //   plus an optional `type` keyword token in front (per-specifier type-only)
  //
  // tree-sitter-typescript exposes `name` and `alias` as named fields.
  // If `name` is absent, fail closed rather than guessing positionally:
  // binding the alias as the imported name would invert the edge.
  const nameNode = spec.childForFieldName('name');
  const aliasNode = spec.childForFieldName('alias');
  if (nameNode === null || (nameNode.type === 'string' && aliasNode === null)) return null;
  const name = nameNode.text;
  const typeOnly = statementTypeOnly || (mayHaveType && hasTypeKeyword(spec));

  if (aliasNode !== null && aliasNode.startIndex !== nameNode.startIndex) {
    return buildImportMatch(stmtNode, {
      kind: 'named-alias',
      source,
      name,
      alias: aliasNode.text,
      atNode: spec,
      typeOnly,
    });
  }
  return buildImportMatch(stmtNode, {
    kind: 'named',
    source,
    name,
    atNode: spec,
    typeOnly,
  });
}

// ─── re-exports ──────────────────────────────────────────────────────────

function namespaceReexport(
  statement: SyntaxNode,
  origin: SyntaxNode,
  alias: SyntaxNode,
  source: string,
  typeOnly: boolean,
  createsBinding?: true,
) {
  return [
    buildImportMatch(statement, {
      kind: 'reexport-namespace',
      source,
      name: source,
      alias: alias.text,
      atNode: origin,
      createsBinding,
      typeOnly,
    }),
    buildNamespaceDeclarationMatch(origin, alias),
  ];
}

function assignmentNamespace(
  statement: SyntaxNode,
  name: SyntaxNode,
  source: string,
  typeOnly: boolean,
  createsBinding?: true,
) {
  const [match, declaration] = namespaceReexport(
    statement,
    name,
    name,
    source,
    typeOnly,
    createsBinding,
  );
  return [
    { ...match, '@import.loader': syntheticCapture('@import.loader', statement, 'require') },
    declaration,
  ];
}

// Import assignments are checked for a shadowed loader later in local-loaders.
// Retain just the selected captures until that check accepts the assignment.
function rememberAssignmentAliases(
  statement: SyntaxNode,
  specifiers: NonNullable<EsmExportEvidence['localSpecifiers']>,
) {
  const clause = findChild(statement, 'import_require_clause');
  const name = clause && findChild(clause, 'identifier');
  const aliases = name && specifiers.get(decodeIdentifierEscapes(name.text));
  const source = clause && extractSource(clause);
  if (!aliases || source === null) return;
  const erased = hasTypeKeyword(statement);
  assignmentExports(statement).aliases = forwardedAssignmentMatches(aliases, source, erased);
}

export function forwardedAssignmentMatches(
  aliases: readonly LocalExportSpecifier[],
  source: string,
  erased: boolean,
) {
  return aliases.flatMap(({ publicName, typeOnly, createsBinding }) =>
    assignmentNamespace(publicName, publicName, source, erased || typeOnly, createsBinding),
  );
}

export function publishExportedAssignment(out: CaptureMatch[], statement: SyntaxNode) {
  const entry = exportedAssignments.get(statement.tree)?.get(statement.startIndex);
  if (entry?.direct) out.push(...entry.direct);
  if (entry?.aliases) out.push(...entry.aliases);
}

function splitReexport(stmtNode: SyntaxNode): CaptureMatch[] {
  // `export_statement` with a `source:` field is a re-export. Forms:
  //
  //   export { X, Y as Z } from './m'          → export_clause children
  //   export * from './m'                      → no clause
  //   export * as ns from './m'                → namespace_export child
  //   export type { X } from './m'             → same clause path
  //
  // Local `export { X }` (no `from`) is visibility metadata, not an
  // import; the captures-layer query guards with a `source: (string)`
  // predicate so we always have a source here — but we defend
  // structurally anyway.
  const source = extractSource(stmtNode);
  if (source === null || !isModuleExportSite(stmtNode)) return [];

  const mayHaveType = mayHaveTypeKeyword(stmtNode);
  const statementTypeOnly = typeOnlyModuleElement(stmtNode, mayHaveType);

  const exportClause = findChild(stmtNode, 'export_clause');
  if (exportClause !== null) {
    return splitReexportClause(exportClause, stmtNode, source, statementTypeOnly, mayHaveType);
  }

  // The published namespace names a module object without declaring a local.
  const namespaceExport = findChild(stmtNode, 'namespace_export');
  if (namespaceExport !== null) {
    // JavaScript's grammar represents `default` as an anonymous token here.
    const aliasId =
      findChild(namespaceExport, 'identifier') ??
      findChild(namespaceExport, 'string') ??
      namespaceExport.children.find((child) => child.type === 'default');
    if (aliasId === undefined || canonicalModuleExportName(aliasId.text) === null) {
      return [
        buildImportMatch(stmtNode, {
          kind: 'side-effect',
          source,
          name: '',
          atNode: namespaceExport,
          typeOnly: statementTypeOnly,
        }),
      ];
    }
    return namespaceReexport(stmtNode, namespaceExport, aliasId, source, statementTypeOnly);
  }

  // `export * from './m'` — no clause, no namespace_export. The bare
  // `*` token is the only remaining marker; we don't need to inspect
  // it since the shape alone says "wildcard".
  return [
    buildImportMatch(stmtNode, {
      kind: 'reexport-wildcard',
      source,
      name: '*',
      atNode: stmtNode,
      typeOnly: statementTypeOnly,
    }),
  ];
}

/** Mirror of {@link decomposeNamedSpecifier} for `export { … } from './m'`,
 *  including the per-specifier `export { type X } from './m'` spelling. */
function splitReexportClause(
  exportClause: SyntaxNode,
  stmtNode: SyntaxNode,
  source: string,
  statementTypeOnly: boolean,
  mayHaveType: boolean,
): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  let emptyClause = !exportClause.hasError;
  for (let i = 0; i < exportClause.namedChildCount; i++) {
    const spec = exportClause.namedChild(i);
    if (spec === null || spec.type === 'comment') continue;
    emptyClause = false;
    if (spec.type !== 'export_specifier') continue;
    const decomposed = decomposeReexportSpecifier(
      spec,
      source,
      stmtNode,
      statementTypeOnly,
      mayHaveType,
    );
    if (decomposed !== null) out.push(decomposed);
  }
  if (emptyClause && !statementTypeOnly) {
    out.push(
      buildImportMatch(stmtNode, { kind: 'side-effect', source, name: '', atNode: stmtNode }),
    );
  }
  return out;
}

function decomposeReexportSpecifier(
  spec: SyntaxNode,
  source: string,
  stmtNode: SyntaxNode,
  statementTypeOnly: boolean,
  mayHaveType: boolean,
): CaptureMatch | null {
  const nameNode = spec.childForFieldName('name');
  const aliasNode = spec.childForFieldName('alias');
  if (nameNode === null) return null;
  const name = nameNode.text;
  const typeOnly = statementTypeOnly || (mayHaveType && hasTypeKeyword(spec));

  if (aliasNode !== null && aliasNode.startIndex !== nameNode.startIndex) {
    return buildImportMatch(stmtNode, {
      kind: 'reexport-alias',
      source,
      name,
      alias: aliasNode.text,
      atNode: spec,
      typeOnly,
    });
  }
  return buildImportMatch(stmtNode, {
    kind: 'reexport',
    source,
    name,
    atNode: spec,
    typeOnly,
  });
}

// ─── dynamic imports ─────────────────────────────────────────────────────

// An import type has the same call syntax as import() but no runtime load.
// Its loader comes from the file's module format unless an attribute overrides it.
export function importTypeMember(call: SyntaxNode): boolean {
  let expression = call;
  let parent = call.parent;
  while (parent) {
    if (parent.type === 'member_expression') expression = parent;
    // In import(import('m').Key).Type the outer argument is invalid,
    // but the inner module is still a type dependency.
    else if (
      parent.type === 'arguments' &&
      parent.parent?.childForFieldName('function')?.type === 'import'
    )
      expression = parent.parent;
    else break;
    parent = expression.parent;
  }
  if (!parent) return false;
  if (parent.type === 'instantiation_expression') return parent.parent?.type === 'type_query';
  const { type } = parent;
  // An assertion has a runtime operand and a type operand. Both can use import().
  if (type === 'as_expression' || type === 'satisfies_expression')
    return parent.lastNamedChild?.id === expression.id;
  return (
    type.endsWith('_type') ||
    type.endsWith('type_annotation') ||
    type === 'type_alias_declaration' ||
    type === 'type_arguments' ||
    type === 'type_predicate' ||
    type === 'type_query' ||
    type === 'constraint' ||
    type === 'index_signature' ||
    type === 'mapped_type_clause'
  );
}

export function validImportTypeArguments(call: SyntaxNode): boolean {
  return typeImportOptions(call) !== null;
}

// Skip the remaining operands already grouped by the grammar. A comparison
// followed by a value is not a specialization. Rejecting it here prevents a
// speculative edit from blocking a separate repair in the same file.
function importCallBoundary(root: SyntaxNode, source: string, start: number) {
  let end = afterTrivia(root, source, start);
  while (source[end] === ',' || source[end] === '|' || source[end] === '&') {
    const at = afterTrivia(root, source, end + 1);
    if (at >= source.length) return false;
    let part = root.namedDescendantForIndex(at);
    if (part.startIndex !== at || part.endIndex <= at) return false;
    while (part.parent?.startIndex === at && part.parent.type !== 'binary_expression')
      part = part.parent;
    end = afterTrivia(root, source, part.endIndex);
  }
  if (source[end] !== '>') return false;
  const next = afterTrivia(root, source, end + 1);
  if (source.startsWith('?.', next)) return source[afterTrivia(root, source, next + 2)] === '(';
  return next === source.length || '(`),;]}'.includes(source[next]);
}

// A leading import type can make the grammar read load<typeof import('m')>(x)
// as two comparisons, even on a clean tree. A single leading union bar
// disambiguates the type without adding an operand or changing the callee.
function importCallTypeStart(call: SyntaxNode, source: string) {
  let type = call;
  while (type.parent?.type === 'member_expression' || type.parent?.type === 'subscript_expression')
    type = type.parent;
  if (type.parent?.type === 'unary_expression' && type.parent.firstChild?.type === 'typeof')
    type = type.parent;
  while (type.parent?.type === 'parenthesized_expression') type = type.parent;
  const comparison = type.parent;
  const op = comparison?.childForFieldName('operator');
  if (op?.type !== '<' || comparison?.childForFieldName('right')?.id !== type.id) return;
  const root = call.tree.rootNode;
  if (!importCallBoundary(root, source, type.endIndex)) return;
  if (validImportTypeArguments(call)) return op.endIndex;
}

// An ambiguous tuple rest can absorb a subsequent "type T = ..." into an
// error node. Require the type keyword before projecting that assignment.
function isSplitTypeAlias(node: SyntaxNode | null | undefined): boolean {
  if (node?.type !== 'assignment_expression' || !node.parent?.isError) return false;
  const keyword = node.previousSibling;
  return (keyword?.isError ? keyword.lastChild : keyword)?.text === 'type';
}

function previousImportToken(node: SyntaxNode) {
  let value = node;
  while (value.parent?.startIndex === node.startIndex) value = value.parent;
  let prefix = value.previousSibling;
  while (prefix?.type === 'comment') prefix = prefix.previousSibling;
  return prefix;
}

// A tuple rest can look like a binding pattern. Disambiguate its type
// without touching spread expressions such as [...typeof import('m')].
function restImportChange(prefix: SyntaxNode | null) {
  const query = prefix?.type === 'typeof' ? prefix : undefined;
  let rest = query ? previousImportToken(query) : prefix;
  while (rest?.type === '(') rest = previousImportToken(rest);
  if (rest?.type !== '...') return;
  const spread = rest.parent;
  if (spread?.type === 'spread_element' && !isSplitTypeAlias(spread.parent?.parent)) return;
  return query ?? rest;
}

// keyof requires a primary type, even when the type starts with readonly.
function importTypePrefix(call: SyntaxNode) {
  let value = call;
  while (value.parent?.startIndex === call.startIndex) value = value.parent;
  const prefix = previousImportToken(value);
  if (prefix?.type === 'keyof' || (prefix?.isError && prefix.text === 'keyof')) return prefix;
  if (prefix?.type === 'readonly' && previousImportToken(prefix)?.type === 'keyof') return prefix;
  const rest = restImportChange(prefix);
  if (rest) return rest;
  if (
    value.type === 'binary_expression' &&
    (value.parent?.isError || isSplitTypeAlias(value.parent)) &&
    (value.childForFieldName('operator')?.type === '<' ||
      value.firstNamedChild?.childForFieldName('operator')?.type === '<')
  )
    return value;
}

function importTypeSuffix(call: SyntaxNode, source: string): boolean {
  if (call.parent?.type !== 'member_expression') return false;
  let member = call.parent;
  while (member.parent?.type === 'member_expression') member = member.parent;
  const owner = member.parent;
  if (
    member.hasError ||
    owner?.type === 'type_query' ||
    owner?.type === 'instantiation_expression' ||
    (!owner?.hasError && !importTypeMember(member))
  )
    return false;
  const at = afterTrivia(member.tree.rootNode, source, member.endIndex);
  return (
    (source[at] === '[' || source[at] === '<') &&
    !/[\r\n\u2028\u2029]/u.test(source.slice(member.endIndex, at))
  );
}

// A grouped import type can be read as a list of formal parameters.
// Only a type operand after as or satisfies may use this recovery.
function groupedImportType(call: SyntaxNode) {
  if (call.parent?.type !== 'member_expression') return false;
  let token = previousImportToken(call);
  if (token?.type !== '(') return false;
  while (token?.type === '(') token = previousImportToken(token);
  return token?.type === 'as' || token?.type === 'satisfies';
}

// The typed grammars allow import("m") directly in a type query, but
// only a member of the call can take type arguments. A zero-width member
// keeps the import and its arguments intact, with no source identifier.
const unqualifiedImport = '._';

function projectImportApplication(call: SyntaxNode, source: string, changes: Change[]) {
  const parent = call.parent;
  if (parent?.type === 'member_expression' || call.hasError) return false;
  if (!parent?.isError && !importTypeMember(call)) return false;
  const at = afterTrivia(call.tree.rootNode, source, call.endIndex);
  const applied = source[at] === '<';
  if (!applied && (source[at] !== '[' || parent?.type === 'type_query')) return false;
  if (
    /[\r\n\u2028\u2029]/u.test(source.slice(call.endIndex, at)) ||
    !validImportTypeArguments(call)
  )
    return false;
  if (parent?.type !== 'type_query')
    changes.push({ at: call.startIndex, end: call.startIndex, token: 'typeof ' });
  if (applied) changes.push({ at, end: at, token: unqualifiedImport });
  return true;
}

function importTypeSuffixChange(
  call: SyntaxNode,
  source: string,
  checkPrefix: boolean,
  changes: Change[],
) {
  if (projectImportApplication(call, source, changes)) return;
  if (checkPrefix && groupedImportType(call) && validImportTypeArguments(call)) {
    const at = call.startIndex;
    changes.push({ at, end: at, token: '|typeof ' });
    return;
  }
  const prefix = checkPrefix ? importTypePrefix(call) : undefined;
  if ((!prefix && !importTypeSuffix(call, source)) || !validImportTypeArguments(call)) return;
  if (prefix?.type === 'typeof' || prefix?.type === 'readonly') {
    const at = prefix.startIndex;
    changes.push({ at, end: at, token: '|' });
    if (prefix.type === 'typeof') return;
  }
  const at = call.startIndex;
  changes.push({ at, end: at, token: prefix?.type === '...' ? '|typeof ' : 'typeof ' });
}

// The grammar splits an import type from its suffix, sometimes inserting
// a semicolon after the member. Its type_query production keeps both the
// original import call and the qualifier under an array, lookup or generic.
export function importTypeChanges(root: SyntaxNode, source: string): Change[] {
  // The grammar can silently parse A | import('m').B[] as (A | import('m').B)[].
  const keys = source.includes('keyof');
  if (
    (!root.hasError && !keys && !source.includes('[') && !source.includes('<')) ||
    !/\bimport\s*[(/]/u.test(source) ||
    !isTypedGrammar(root)
  )
    return [];
  const checkPrefix = keys || root.hasError;
  const changes: Change[] = [];
  for (const keyword of root.descendantsOfType('import')) {
    const call = keyword.parent;
    if (call?.type !== 'call_expression') continue;
    const start = importCallTypeStart(call, source);
    if (start !== undefined) {
      changes.push({ at: start, end: start, token: '|' });
      continue;
    }
    importTypeSuffixChange(call, source, checkPrefix, changes);
  }
  return changes;
}

// The grammar also permits a second leading operator where TypeScript
// requires the right-hand type, and postfix operations on an ungrouped cast.
function validImportTypeBoundary(query: SyntaxNode): boolean {
  let type = query;
  while (
    type.parent?.type === 'array_type' ||
    type.parent?.type === 'lookup_type' ||
    (type.parent?.endIndex === type.endIndex && type.parent.type.endsWith('_type'))
  )
    type = type.parent;
  const owner = type.parent;
  if (owner?.type === 'as_expression' || owner?.type === 'satisfies_expression') {
    const user = owner.parent?.type;
    return (
      user !== 'member_expression' &&
      user !== 'call_expression' &&
      user !== 'instantiation_expression'
    );
  }
  if (owner?.type !== 'union_type' && owner?.type !== 'intersection_type') return true;
  const op = nextImportToken(type);
  const first = op && nextImportToken(op)?.firstChild?.type;
  return first !== '|' && (first !== '&' || op?.type === '|');
}

function validGroupedImportType(query: SyntaxNode, group: SyntaxNode) {
  let type = query.firstNamedChild;
  while (type?.type === 'intersection_type') type = type.firstNamedChild;
  if (type?.type !== 'type_query' || type.firstChild?.text !== '') return false;
  let member = type.firstNamedChild;
  if (member?.type === 'instantiation_expression') member = member.childForFieldName('function');
  if (member?.type !== 'member_expression') return false;
  while (member?.type === 'member_expression') {
    if (member.children.some((child) => child.type === '?.')) return false;
    member = member.childForFieldName('object');
  }
  return (
    member?.childForFieldName('function')?.type === 'import' &&
    validImportTypeBoundary(type) &&
    validImportTypeBoundary(group)
  );
}

function importTypeArgument(query: SyntaxNode, token: string) {
  let arg = query;
  while (arg.parent?.type === 'union_type' || arg.parent?.type === 'intersection_type')
    arg = arg.parent;
  const owner = arg.parent;
  if (owner?.type === 'type_arguments')
    return (
      token === '|' &&
      !owner.hasError &&
      (owner.parent?.type === 'call_expression' ||
        owner.parent?.type === 'instantiation_expression')
    );
  if (owner?.type === 'index_type_query')
    return (
      token === '|' &&
      arg.id === query.id &&
      query.firstNamedChild?.type === 'readonly_type' &&
      query.firstNamedChild.lastNamedChild?.type === 'array_type'
    );
  while (arg.parent?.type === 'parenthesized_type' || arg.parent?.type === 'array_type')
    arg = arg.parent;
  if (arg.parent?.type === 'as_expression' || arg.parent?.type === 'satisfies_expression')
    return (
      owner?.type === 'parenthesized_type' &&
      token === '|typeof ' &&
      validGroupedImportType(query, arg)
    );
  return arg.parent?.type === 'rest_type' && query.firstNamedChild?.startIndex === query.startIndex;
}

function validImportApplication(marker: SyntaxNode) {
  if (marker.type !== '<' || marker.parent?.type !== 'type_arguments') return false;
  const application = marker.parent.parent;
  const target = application?.childForFieldName('function');
  const name = target?.lastNamedChild;
  return (
    application?.type === 'instantiation_expression' &&
    application.parent?.type === 'type_query' &&
    validImportTypeBoundary(application.parent) &&
    target?.type === 'member_expression' &&
    target.childForFieldName('object')?.childForFieldName('function')?.type === 'import' &&
    name?.type === 'property_identifier' &&
    name.startIndex === name.endIndex
  );
}

// Reject unary expressions and require the synthetic marker to disappear
// completely when the parser's offsets are restored.
export function validImportTypeChanges(root: SyntaxNode, changes: readonly Change[]): boolean {
  return changes.every(({ at, token }) => {
    const marker = root.descendantForIndex(at);
    if (token === unqualifiedImport) return validImportApplication(marker);
    const query = marker.parent;
    if (token === '|' || token === '|typeof ')
      return (
        marker.type === '|' &&
        marker.endIndex === at &&
        query?.type === 'union_type' &&
        importTypeArgument(query, token)
      );
    return (
      marker.type === 'typeof' &&
      marker.endIndex === at &&
      query?.type === 'type_query' &&
      query.firstNamedChild?.startIndex === at &&
      (query.firstNamedChild.type === 'instantiation_expression' ||
        query.parent?.type === 'index_type_query' ||
        query.parent?.type === 'array_type' ||
        query.parent?.type === 'lookup_type') &&
      validImportTypeBoundary(query)
    );
  });
}

/** Test same-width import placeholders against identifiers in a parsed type.
 * A bare annotation can end in prose. Only its leading type is evidence. */
export function importTypeNameMatcher(root: SyntaxNode, prefixLength: number, allowProse: boolean) {
  const type = root.firstNamedChild?.childForFieldName('value');
  if (!type || type.hasError) return;
  if (allowProse) {
    if (type.startIndex !== prefixLength || type.type === 'flow_maybe_type') return;
  } else if (root.hasError) return;
  return (start: number, length: number) => {
    const at = prefixLength + start;
    if (at < type.startIndex || at >= type.endIndex) return false;
    const name = type.descendantForIndex(at);
    return (
      name.startIndex === at &&
      name.endIndex === at + length &&
      (name.type === 'identifier' || name.type === 'type_identifier')
    );
  };
}

export function typeImportOptions(call: SyntaxNode): Capture | null | undefined {
  if (call.type === 'import_type') {
    if (call.childForFieldName('source')?.type !== 'string') return null;
    // In import(import('./key').Name).Value a damaged qualifier can span
    // the outer ')'. Keep just the complete inner module request.
    if (call.hasError && !completeInnerImport(call)) return null;
    const options = call.childForFieldName('attributes');
    return options ? importAttributesMode(options) : undefined;
  }
  const args = call.childForFieldName('arguments');
  if (!args || args.hasError) return null;
  const tokens = args.children.filter((node) => node.type !== 'comment');
  if (tokens[1]?.type !== 'string') return null;
  if (tokens.length === 3) return;
  const options = tokens[3];
  if (tokens.length !== 5 || tokens[2].type !== ',' || options.type !== 'object') return null;
  return importAttributesMode(options);
}

function completeInnerImport(call: SyntaxNode): boolean {
  if (!call.childForFieldName('qualifier')?.hasError) return false;
  for (const child of call.children) {
    if (child.hasError || child.isMissing) return false;
    if (child.type === ')') return true;
  }
  return false;
}

function importAttributesMode(options: SyntaxNode): Capture | null | undefined {
  const [clause, extra] = options.namedChildren.filter((node) => node.type !== 'comment');
  if (extra || clause?.type !== 'pair' || clause.childForFieldName('key')?.text !== 'with')
    return null;
  const attributes = clause.childForFieldName('value');
  if (attributes?.type !== 'object') return null;
  return inlineImportMode(attributes);
}

// Inline import types allow other string attributes. The first resolution-mode
// chooses the loader. Without one, use the importing file's ordinary mode.
function inlineImportMode(attributes: SyntaxNode) {
  let mode: SyntaxNode | undefined;
  for (const entry of attributes.namedChildren) {
    if (entry.type === 'comment') continue;
    const key = entry.childForFieldName('key');
    const value = entry.childForFieldName('value');
    if (entry.type !== 'pair' || value?.type !== 'string') return null;
    if (key?.type === 'property_identifier') continue;
    if (key?.type !== 'string') return null;
    if (decodeStringLiteral(key.text) === 'resolution-mode') mode ??= value;
  }
  return mode && resolutionModeValue(mode);
}

/** Only a string or a template without substitutions denotes a fixed path. */
export function literalModuleSpecifier(node: SyntaxNode): string | undefined {
  if (node.type === 'string' || node.type === 'template_string') return literalMethodName(node);
}

/** An import_type includes the qualifier and type arguments. The request
 * ends at its own closing parenthesis, even with nested import types. */
export function importRequest(call: SyntaxNode): Capture {
  const request = nodeToCapture('@import.statement', call);
  if (call.type !== 'import_type') return request;
  const close = call.children.find((child) => child.type === ')');
  if (!close || close.endIndex === call.endIndex) return request;
  const end = close.endPosition;
  return {
    ...request,
    range: { ...request.range, endLine: end.row + 1, endCol: end.column },
    text: request.text.slice(0, close.endIndex - call.startIndex),
  };
}

function splitImportType(call: SyntaxNode, literal?: string): CaptureMatch[] {
  const loader = typeImportOptions(call);
  if (loader === null) return [];
  const specifier = call.childForFieldName('source');
  const source = literal ?? (specifier && literalModuleSpecifier(specifier));
  if (source == null) return [];
  // Scope extraction selects the widest import marker as its anchor.
  // Keep all of them inside the request, before any qualifier or type argument.
  const request = importRequest(call);
  const part = (name: string, text: string): Capture => ({ name, text, range: request.range });
  const match = {
    '@import.statement': request,
    '@import.kind': part('@import.kind', 'side-effect'),
    '@import.source': part('@import.source', source),
    '@import.name': part('@import.name', ''),
    '@import.type-only': part('@import.type-only', ''),
  };
  return [loader ? { ...match, '@import.loader': loader } : match];
}

function splitDynamicImport(callNode: SyntaxNode): CaptureMatch[] {
  if (
    callNode.childForFieldName('function')?.type === 'meta_property' &&
    !deferredImportCall(callNode)
  )
    return [];
  // `call_expression` shape for dynamic imports:
  //   function: (import)                   — named leaf node in tree-sitter-typescript
  //   arguments: (arguments (string) ...)  — first arg is the path
  //
  // Keep the spelling of unresolved expressions for diagnostics.
  const args = callNode.childForFieldName('arguments');
  if (args === null) {
    return [
      buildImportMatch(callNode, {
        kind: 'dynamic',
        source: null,
        name: '',
        atNode: callNode,
      }),
    ];
  }

  let firstArg = args.namedChild(0);
  while (firstArg?.type === 'comment') firstArg = firstArg.nextNamedSibling;
  if (firstArg === null) {
    return [
      buildImportMatch(callNode, {
        kind: 'dynamic',
        source: null,
        name: '',
        atNode: callNode,
      }),
    ];
  }

  const source = literalModuleSpecifier(firstArg);
  if (source !== undefined) {
    if (importTypeMember(callNode)) return splitImportType(callNode, source);
    return [
      buildImportMatch(callNode, {
        kind: 'dynamic',
        source,
        name: '',
        atNode: callNode,
        literalSource: true,
      }),
    ];
  }

  if (importTypeMember(callNode)) return [];
  // Non-literal argument — preserve source text so downstream
  // diagnostics show what the user wrote.
  return [
    buildImportMatch(callNode, {
      kind: 'dynamic',
      source: firstArg.text,
      name: '',
      atNode: callNode,
    }),
  ];
}

// ─── helpers ─────────────────────────────────────────────────────────────

function extractSource(stmtNode: SyntaxNode): string | null {
  // Both `import_statement` and `export_statement` expose the module
  // path through the `source:` field. Resolution uses its string value.
  const sourceField = stmtNode.childForFieldName('source');
  if (sourceField === null || sourceField.type !== 'string') return null;
  return decodeStringLiteral(sourceField.text);
}

export function buildImportMatch(stmtNode: SyntaxNode, spec: ImportSpec): CaptureMatch {
  const m: Record<string, Capture> = {
    '@import.statement': nodeToCapture('@import.statement', stmtNode),
    '@import.kind': syntheticCapture('@import.kind', spec.atNode, spec.kind),
    '@import.name': syntheticCapture('@import.name', spec.atNode, spec.name),
  };
  if (spec.source !== null) {
    m['@import.source'] = syntheticCapture('@import.source', spec.atNode, spec.source);
  }
  if (spec.alias !== undefined) {
    m['@import.alias'] = syntheticCapture('@import.alias', spec.atNode, spec.alias);
  }
  if (spec.literalSource === true) {
    m['@import.literal'] = syntheticCapture('@import.literal', spec.atNode, '');
  }
  if (spec.createsBinding) {
    m['@import.creates-binding'] = syntheticCapture('@import.creates-binding', spec.atNode, '');
  }
  if (spec.kind.startsWith('reexport')) {
    m['@import.exports-only'] = syntheticCapture('@import.exports-only', spec.atNode, '');
  }
  // Presence-only, like `@import.literal`: absent means "not erased", so the
  // marker is added rather than spelled `'false'`, and every non-TypeScript
  // provider's matches keep the shape they already have.
  if (spec.typeOnly === true) {
    m['@import.type-only'] = syntheticCapture('@import.type-only', spec.atNode, '');
  }
  return m;
}

/** Synthesize a `@declaration.namespace` match for `export * as ns from './m'`.
 *  The central scope-extractor turns this into a `SymbolDefinition` of type
 *  `Namespace` in the barrel's `localDefs`, which makes `findExportByName`
 *  resolve `ns` for downstream `import { ns } from './barrel'` consumers. */
function buildNamespaceDeclarationMatch(
  namespaceExportNode: SyntaxNode,
  aliasId: SyntaxNode,
): CaptureMatch {
  return {
    '@declaration.namespace': nodeToCapture('@declaration.namespace', namespaceExportNode),
    '@declaration.name': nodeToCapture('@declaration.name', aliasId),
    '@declaration.binding-name': syntheticCapture('@declaration.binding-name', aliasId, ''),
    ...(aliasId.type === 'string'
      ? {
          '@declaration.named-exports': syntheticCapture(
            '@declaration.named-exports',
            aliasId,
            JSON.stringify([aliasId.text]),
          ),
        }
      : {}),
    '@declaration.is-exported': syntheticCapture('@declaration.is-exported', aliasId, 'true'),
  };
}
