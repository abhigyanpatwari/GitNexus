import type {
  ParsedFile,
  Range,
  Scope,
  ScopeId,
  SymbolDefinition,
  TypeBindingTakeover,
  TypeRef,
} from 'gitnexus-shared';
import { lookupLexicalName } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { WorkspaceResolutionIndex } from '../../scope-resolution/workspace-index.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { resolveRustQualifiedCallee } from './qualified-call.js';
import { isRustTryName, rustTryName } from './try-receivers.js';
import { RustValueTypes, type RustVariant, type WrittenType } from './value-types.js';
import { getRustParser } from './query.js';
import { stripDynBound } from './interpret.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe, ParseTimeoutError } from '../../../tree-sitter/safe-parse.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { logger } from '../../../logger.js';
import { lookupBindingsAt, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import {
  buildRustPointerFieldSafety,
  canFlattenRustPointerTarget,
  type RustPointerFieldSafety,
} from './pointer-field-safety.js';

/**
 * Populate type bindings for patterns and iterators that the tree-sitter
 * query can't handle (they need runtime type lookup, not just syntax).
 *
 * Covers: for-loop element types, if-let/while-let pattern bindings,
 * match arm patterns, and struct destructuring.
 *
 * Runs in Phase 2 (after propagateImportedReturnTypes) so all cross-file
 * type bindings are available for lookup.
 */
type RustTree = ReturnType<ReturnType<typeof getRustParser>['parse']>;

interface ProducerReturn {
  readonly rawType: string;
  readonly typeRef: TypeRef;
}

function nodeRangeKey(node: SyntaxNode): string {
  return `${node.startPosition.row + 1}:${node.startPosition.column}-${node.endPosition.row + 1}:${node.endPosition.column}`;
}

function indexScopeRanges(
  parsed: ParsedFile,
  memberScopes: Map<string, Scope[]>,
): ReadonlyMap<string, Scope> {
  const ranges = new Map<string, Scope>();
  for (const scope of parsed.scopes) {
    // The extracted method annotations survive a cache miss or parse timeout.
    if (scope.kind === 'Class') indexClassScope(scope, memberScopes);
    ranges.set(
      `${scope.range.startLine}:${scope.range.startCol}-${scope.range.endLine}:${scope.range.endCol}`,
      scope,
    );
  }
  return ranges;
}

function lexicalScopeForNode(
  node: SyntaxNode,
  scopeRanges: ReadonlyMap<string, Scope>,
): Scope | undefined {
  let current: SyntaxNode | null = node;
  while (current !== null) {
    const scope = scopeRanges.get(nodeRangeKey(current));
    if (scope !== undefined) return scope;
    current = current.parent;
  }
  return undefined;
}

/** null means claimed but unusable; undefined alone permits the legacy fallback. */
function producerAt(
  func: SyntaxNode,
  scopeRanges: ReadonlyMap<string, Scope>,
  indexes: ScopeResolutionIndexes,
  returnTypes: ReadonlyMap<string, ProducerReturn>,
): ProducerReturn | null | undefined {
  const scope = lexicalScopeForNode(func, scopeRanges);
  if (scope === undefined || !indexes.scopeTree.has(scope.id)) return undefined;
  const claim = lookupNameClaim(scope.id, func.text, indexes, {
    position: { startLine: func.startPosition.row + 1, startCol: func.startPosition.column },
    purpose: 'value',
  });
  if (claim.status === 'absent') return undefined;
  if (claim.status === 'blocked') return null;
  // A bare name never calls a method, so one in the same file is no rival of a function.
  const callable = claim.bindings.filter(({ def }) => def.type !== 'Method');
  const defs = new Map(callable.map(({ def }) => [def.nodeId, def]));
  if (defs.size !== 1) return null;
  return returnTypes.get(defs.keys().next().value!) ?? null;
}

/**
 * Hold parsed trees for reuse across both prepass loops only when the whole
 * Rust source fits this budget. Trees are much larger than their source, so a
 * modest source cap keeps peak held-tree memory bounded; larger repos fall
 * back to re-parsing per loop (unchanged RSS).
 */
const TREE_REUSE_SOURCE_BUDGET_BYTES = 16 * 1024 * 1024;

/**
 * Parse `filePath`'s source once, honoring the caller's `treeCache` and, when
 * provided, an in-function `store` so the two prepass loops share a single
 * parse instead of re-parsing every file. Returns null when the source is
 * missing or parsing times out.
 */
function getOrParseTree(
  parser: ReturnType<typeof getRustParser>,
  filePath: string,
  ctx: {
    readonly fileContents: ReadonlyMap<string, string>;
    readonly treeCache?: { get(filePath: string): unknown };
  },
  store: Map<string, RustTree> | undefined,
): RustTree | null {
  const cached = (ctx.treeCache?.get(filePath) ?? store?.get(filePath)) as RustTree | undefined;
  if (cached !== undefined) return cached;
  const sourceText = ctx.fileContents.get(filePath);
  if (sourceText === undefined) return null;
  let tree: RustTree;
  try {
    tree = parseSourceSafe(parser, sourceText, undefined, {
      bufferSize: getTreeSitterBufferSize(sourceText),
    });
  } catch (err) {
    if (err instanceof ParseTimeoutError) {
      logger.warn({ file: filePath }, 'rust range-binding: parse timed out, skipping file');
      return null;
    }
    throw err;
  }
  store?.set(filePath, tree);
  return tree;
}

function registerVariantResults(parsed: ParsedFile, returns: Map<string, ProducerReturn>): void {
  for (const scope of parsed.scopes) {
    if (scope.kind !== 'Class' || !scope.parent) continue;
    for (const def of scope.ownedDefs) {
      if (def.type !== 'Constructor' || !def.returnType) continue;
      returns.set(def.nodeId, {
        rawType: def.returnType,
        typeRef: {
          rawName: def.returnType,
          declaredAtScope: scope.parent,
          lookupPurpose: 'type',
          source: 'receiver-propagated',
        },
      });
    }
  }
}

export function populateRustRangeBindings(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  ctx: {
    readonly model?: SemanticModel;
    readonly workspaceIndex?: WorkspaceResolutionIndex;
    readonly allFilePaths?: ReadonlySet<string>;
    readonly fileContents: ReadonlyMap<string, string>;
    readonly treeCache?: { get(filePath: string): unknown };
  },
): void {
  const parser = getRustParser();
  const allReturnTypes = new Map<string, string>();
  const producerReturns = new Map<string, ProducerReturn>();
  const fieldsByDefinition = new Map<string, ReadonlyMap<string, TypeRef>>();
  const memberScopes = new Map<string, Scope[]>();
  const scopeRangesByFile = new Map(
    parsedFiles.map((parsed) => [parsed.filePath, indexScopeRanges(parsed, memberScopes)]),
  );
  const ambiguousReturnTypes = new Set<string>();
  const allFieldTypes = new Map<string, Map<string, string>>();
  const ambiguousFieldTypes = new Set<string>();
  // Per-defining-file, un-collapsed, FULL-generic return/field types. When a
  // bare name is ambiguous (#2514) but the call site's `use` import pins a
  // single definition, we resolve that definition's file here and read its
  // untruncated type so a generic `Vec<Repo>` element type survives (#2514
  // follow-up: import-disambiguated duplicates resolve like the compiler).
  const returnTypeByFile = new Map<string, Map<string, string>>();
  const fieldTypeByFile = new Map<string, Map<string, Map<string, string>>>();
  // Parse each file once and reuse across both loops when the workspace fits
  // the byte budget; otherwise re-parse per loop to bound RSS (see helper).
  let totalSourceBytes = 0;
  for (const parsed of parsedFiles) {
    totalSourceBytes += ctx.fileContents.get(parsed.filePath)?.length ?? 0;
  }
  const treeStore: Map<string, RustTree> | undefined =
    totalSourceBytes <= TREE_REUSE_SOURCE_BUDGET_BYTES ? new Map() : undefined;
  const pointerSafety = buildRustPointerFieldSafety(
    parsedFiles,
    indexes,
    (parsed) => getOrParseTree(parser, parsed.filePath, ctx, treeStore)?.rootNode ?? null,
    (parsed, node) => lexicalScopeForNode(node, scopeRangesByFile.get(parsed.filePath)!)?.id,
  );

  for (const parsed of parsedFiles) {
    registerVariantResults(parsed, producerReturns);
    const tree = getOrParseTree(parser, parsed.filePath, ctx, treeStore);
    if (tree === null) continue;
    const scopeRanges = scopeRangesByFile.get(parsed.filePath)!;
    const scopeMap = new Map(parsed.scopes.map((scope) => [scope.id, scope]));

    for (const fn of tree.rootNode.descendantsOfType([
      'function_item',
      'function_signature_item',
    ])) {
      const nameNode = fn.childForFieldName('name');
      const retType = fn.childForFieldName('return_type');
      if (nameNode !== null && retType !== null) {
        const name = nameNode.text;
        // Ambiguity is a latch, not a toggle: once a name has two or more
        // workspace definitions it stays ambiguous for the rest of the
        // prepass, regardless of duplicate count or file order (#2514).
        // A signature in a trait is no function that a bare name can call.
        if (fn.type === 'function_item') {
          if (allReturnTypes.has(name)) {
            allReturnTypes.delete(name);
            ambiguousReturnTypes.add(name);
          } else if (!ambiguousReturnTypes.has(name)) {
            allReturnTypes.set(name, retType.text);
          }
          // Full-generic record per defining file for import-disambiguated lookup.
          recordByFile(returnTypeByFile, parsed.filePath, name, retType.text);
        }
        const declarationScope = scopeRanges.get(nodeRangeKey(fn));
        if (declarationScope !== undefined) {
          const declaredReturn =
            declarationScope.parent === null
              ? undefined
              : scopeMap.get(declarationScope.parent)?.typeBindings.get(name);
          for (const def of declarationScope.ownedDefs) {
            if (def.type !== 'Function' && def.type !== 'Method') continue;
            producerReturns.set(def.nodeId, {
              rawType: retType.text,
              typeRef: {
                rawName:
                  declaredReturn?.source === 'return-annotation'
                    ? declaredReturn.rawName
                    : normalizeFieldType(retType.text),
                declaredSpelling: retType.text,
                declaredAtScope: declarationScope.id,
                lookupPosition: {
                  startLine: retType.startPosition.row + 1,
                  startCol: retType.startPosition.column,
                },
                lookupPurpose: 'type',
                source: 'annotation',
              },
            });
          }
        }
      }
    }

    for (const structNode of tree.rootNode.descendantsOfType('struct_item')) {
      const nameNode = structNode.childForFieldName('name');
      const body = structNode.childForFieldName('body');
      if (nameNode === null || body === null) continue;
      const fields = new Map<string, string>();
      const fieldRefs = new Map<string, TypeRef>();
      const declarationScope = scopeRanges.get(nodeRangeKey(structNode));
      for (const field of body.descendantsOfType('field_declaration')) {
        const fieldName = field.childForFieldName('name');
        const fieldType = field.childForFieldName('type');
        if (fieldName !== null && fieldType !== null) {
          fields.set(
            fieldName.text,
            normalizeFieldType(
              fieldType.text,
              parsed,
              indexes,
              declarationScope?.id,
              pointerSafety,
            ),
          );
          if (declarationScope !== undefined) {
            fieldRefs.set(fieldName.text, {
              rawName: normalizeFieldType(
                fieldType.text,
                parsed,
                indexes,
                declarationScope.id,
                pointerSafety,
              ),
              declaredSpelling: fieldType.text,
              declaredAtScope: declarationScope.id,
              lookupPosition: {
                startLine: fieldType.startPosition.row + 1,
                startCol: fieldType.startPosition.column,
              },
              lookupPurpose: 'type',
              source: 'annotation',
            });
          }
        }
      }
      if (fields.size > 0) {
        const name = nameNode.text;
        // Same ambiguity latch as return types (#2514): a third same-named
        // struct must not restore a resolvable global field map.
        if (allFieldTypes.has(name)) {
          allFieldTypes.delete(name);
          ambiguousFieldTypes.add(name);
        } else if (!ambiguousFieldTypes.has(name)) {
          allFieldTypes.set(name, fields);
        }
        // Full-generic record per defining file for import-disambiguated lookup.
        recordByFile(fieldTypeByFile, parsed.filePath, name, fields);
        for (const def of declarationScope?.ownedDefs ?? []) {
          if (def.type === 'Struct') fieldsByDefinition.set(def.nodeId, fieldRefs);
        }
      }
    }

    // Publish per-type member bindings for the whole workspace before resolving
    // assignments. Otherwise an importer processed before its defining file can
    // miss a field or identity-method type solely because of file order.
    processFieldTypeBindings(tree.rootNode, parsed, scopeMap, indexes, pointerSafety);
    processIdentityMethodBindings(parsed);
  }

  const valueTypes = rustValueTypes(parsedFiles, indexes, ctx, producerReturns, fieldsByDefinition);

  for (const parsed of parsedFiles) {
    const tree = getOrParseTree(parser, parsed.filePath, ctx, treeStore);
    if (tree === null) continue;

    const scopeMap = new Map(parsed.scopes.map((s) => [s.id, s]));
    const scopeRanges = scopeRangesByFile.get(parsed.filePath)!;
    const moduleScope = parsed.scopes.find((s) => s.kind === 'Module');
    if (moduleScope === undefined) continue;

    processForLoops(
      tree.rootNode,
      parsed,
      scopeMap,
      moduleScope,
      allReturnTypes,
      indexes,
      returnTypeByFile,
      producerReturns,
      scopeRanges,
    );
    processPatternBindings(tree.rootNode, parsed, scopeMap, moduleScope, scopeRanges);
    processStructDestructuring(
      tree.rootNode,
      parsed,
      scopeMap,
      moduleScope,
      allFieldTypes,
      indexes,
      fieldTypeByFile,
      fieldsByDefinition,
      scopeRanges,
    );
    processPendingAssignments(
      tree.rootNode,
      parsed,
      memberScopes,
      scopeMap,
      moduleScope,
      allReturnTypes,
      indexes,
      producerReturns,
      scopeRanges,
      valueTypes,
    );
    if (valueTypes) bindTryReceivers(tree.rootNode, parsed, scopeMap, valueTypes);
  }
}

function rustValueTypes(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  ctx: Parameters<typeof populateRustRangeBindings>[2],
  returns: ReadonlyMap<string, ProducerReturn>,
  fields: ReadonlyMap<string, ReadonlyMap<string, TypeRef>>,
): RustValueTypes | undefined {
  const { model, workspaceIndex, allFilePaths } = ctx;
  if (!model || !workspaceIndex || !allFilePaths) return undefined;
  let aliases: Map<string, SymbolDefinition[]> | undefined;
  return new RustValueTypes({
    indexes,
    model,
    returnOf: (id) => returns.get(id),
    fieldOf: (id, field) => fields.get(id)?.get(field),
    moduleOf: (filePath) => workspaceIndex.moduleScopeByFile.get(filePath)?.id,
    calleeAt: (path, scope) =>
      resolveRustQualifiedCallee(path, scope, indexes, workspaceIndex, allFilePaths),
    aliasesNamed: (name) => {
      if (!aliases) {
        aliases = new Map();
        for (const def of parsedFiles.flatMap((parsed) => parsed.localDefs)) {
          if (def.type !== 'TypeAlias') continue;
          const key = simpleName(def.qualifiedName, '');
          const named = aliases.get(key);
          if (named) named.push(def);
          else aliases.set(key, [def]);
        }
      }
      return aliases.get(name) ?? [];
    },
  });
}

/** Binds the names the capture gave to receivers such as `find()?`. */
function bindTryReceivers(
  root: SyntaxNode,
  parsed: ParsedFile,
  scopeMap: ReadonlyMap<string, Scope>,
  valueTypes: RustValueTypes,
): void {
  const scopes = new Map<string, ScopeId>();
  for (const site of parsed.referenceSites) {
    const name = site.receiverChain
      ? decodeReceiverChain(site.receiverChain)?.baseReceiverName
      : site.explicitReceiver?.name;
    if (name && isRustTryName(name)) scopes.set(name, site.inScope);
  }
  if (scopes.size === 0) return;
  const tries = root.descendantsOfType('try_expression').flatMap((node) => {
    const scope = scopes.get(rustTryName(node));
    return scope === undefined ? [] : [{ node, scope }];
  });
  valueTypes.typesOfTries(tries, (id, name, ref) => {
    const scope = scopeMap.get(id);
    if (scope) injectTypeBinding(scope, name, ref);
  });
}

const rangeOfNode = (node: SyntaxNode): Range => ({
  startLine: node.startPosition.row + 1,
  startCol: node.startPosition.column,
  endLine: node.endPosition.row + 1,
  endCol: node.endPosition.column,
});

/**
 * Types the name that `declaration` binds, from the end of that declaration on. A scope
 * holds one fact for a name, so a name bound twice, `let u = a()?; let u = b()?;`, keeps
 * the first fact in place and the others by position.
 */
function bindDeclared(scope: Scope, name: string, type: TypeRef, declaration: Range): void {
  const ref = { ...type, bindingRange: declaration };
  const existing = scope.typeBindings.get(name);
  const same = (range: Range | undefined): boolean =>
    range?.startLine === declaration.startLine && range.startCol === declaration.startCol;
  const known = scope.typeBindingTakeovers?.get(name);
  if (existing === undefined || same(existing.bindingRange)) {
    (scope.typeBindings as Map<string, TypeRef>).set(name, ref);
    if (known === undefined) return;
  }
  const entry = (of: Range, fact: TypeRef): TypeBindingTakeover => ({
    from: { startLine: of.endLine, startCol: of.endCol },
    declaration: of,
    type: fact,
  });
  const index = known?.findIndex((other) => same(other.declaration)) ?? -1;
  if (known && index >= 0) {
    // In place: the reader keeps an index of the list, and only the type is new.
    (known as TypeBindingTakeover[])[index] = { ...known[index], type: ref };
    return;
  }
  const others = known ?? (existing?.bindingRange ? [entry(existing.bindingRange, existing)] : []);
  const entries = [...others, entry(declaration, ref)].sort(
    (a, b) => a.from.startLine - b.from.startLine || a.from.startCol - b.from.startCol,
  );
  (scope as { typeBindingTakeovers?: Scope['typeBindingTakeovers'] }).typeBindingTakeovers =
    new Map(scope.typeBindingTakeovers ?? []).set(name, entries);
}

function processFieldTypeBindings(
  root: SyntaxNode,
  parsed: ParsedFile,
  scopeMap: ReadonlyMap<string, Scope>,
  indexes: ScopeResolutionIndexes,
  pointerSafety: RustPointerFieldSafety,
): void {
  for (const structNode of root.descendantsOfType('struct_item')) {
    const nameNode = structNode.childForFieldName('name');
    if (nameNode === null) continue;

    const structScope = findScopeForNode(structNode, parsed, scopeMap);
    if (structScope === null) continue;

    const body = structNode.childForFieldName('body');
    if (body === null) continue;

    for (const field of body.descendantsOfType('field_declaration')) {
      const fieldName = field.childForFieldName('name');
      const fieldType = field.childForFieldName('type');
      if (fieldName === null || fieldType === null) continue;

      const normalizedType = normalizeFieldType(
        fieldType.text,
        parsed,
        indexes,
        structScope.id,
        pointerSafety,
      );
      injectTypeBinding(structScope, fieldName.text, {
        rawName: normalizedType,
        declaredSpelling: fieldType.text,
        declaredAtScope: structScope.id,
        lookupPosition: {
          startLine: fieldType.startPosition.row + 1,
          startCol: fieldType.startPosition.column,
        },
        lookupPurpose: 'type',
        source: 'annotation',
      });
    }
  }
}

function findScopeForNode(
  node: SyntaxNode,
  parsed: ParsedFile,
  scopeMap: ReadonlyMap<string, Scope>,
): Scope | null {
  for (const scope of parsed.scopes) {
    if (
      scope.kind === 'Class' &&
      scope.range.startLine === node.startPosition.row + 1 &&
      scope.range.startCol === node.startPosition.column
    ) {
      return scope;
    }
  }
  return null;
}

/**
 * Owning pointers that auto-deref on a method call: `self.repo.save()` on a
 * `Box<User>`, `Rc<User>` or `Arc<User>` field reaches `User::save` with no
 * explicit step, so the field is typed as its argument.
 *
 * Interior-mutability and container wrappers are left as written on purpose.
 * `RefCell`, `Cell`, `Mutex` and `RwLock` need `.borrow()`, `.get()`,
 * `.lock()` or `.read()` first, `Option` needs a match or an unwrap, and
 * `Vec` needs an index or an iterator, so the receiver's type really is the
 * wrapper. Element access into those goes through `unwrapGeneric`.
 */
const DEREF_TRANSPARENT_POINTERS: ReadonlySet<string> = new Set(['Box', 'Rc', 'Arc']);

const STANDARD_POINTER_PATHS: ReadonlySet<string> = new Set([
  'std::boxed::Box',
  'alloc::boxed::Box',
  'std::rc::Rc',
  'alloc::rc::Rc',
  'std::sync::Arc',
  'alloc::sync::Arc',
]);

/** A familiar terminal name alone does not establish standard-library ownership. */
function isStandardPointer(
  spelling: string,
  parsed: ParsedFile,
  indexes: ScopeResolutionIndexes,
  scopeId: ScopeId,
  externCrateAliases: ReadonlySet<string>,
): boolean {
  const absolute = spelling.startsWith('::');
  const path = absolute ? spelling.slice(2) : spelling;
  const root = path.split('::')[0];
  if (externCrateAliases.has(root)) return false;
  const claim = lookupNameClaim(scopeId, root, indexes, { purpose: 'type' });
  if (path.includes('::')) {
    return STANDARD_POINTER_PATHS.has(path) && (absolute || claim.status === 'absent');
  }
  if (!DEREF_TRANSPARENT_POINTERS.has(path)) return false;
  if (claim.status === 'absent') {
    if (path !== 'Box') return false;
    // An unresolved glob can shadow the prelude without a materialized binding.
    const ancestors = new Set<ScopeId>();
    let current: ScopeId | null = scopeId;
    while (current !== null && !ancestors.has(current)) {
      ancestors.add(current);
      current = indexes.scopeTree.getScope(current)?.parent ?? null;
    }
    return !parsed.parsedImports.some(
      (entry) =>
        entry.kind === 'wildcard' &&
        (entry.declaredAtScope === undefined || ancestors.has(entry.declaredAtScope)),
    );
  }
  if (claim.bindings.length > 0 || claim.imports.length === 0 || claim.scope === undefined)
    return false;
  const owner = claim.scope;
  const imports = parsed.parsedImports.filter(
    (entry) =>
      'localName' in entry &&
      entry.localName === path &&
      (entry.declaredAtScope === owner.id ||
        (entry.declaredAtScope === undefined && owner.kind === 'Module')) &&
      claim.imports.some(
        (edge) =>
          edge.atRange !== undefined &&
          entry.atRange !== undefined &&
          edge.atRange.startLine === entry.atRange.startLine &&
          edge.atRange.startCol === entry.atRange.startCol,
      ),
  );
  return (
    imports.length > 0 &&
    claim.imports.every((edge) => edge.targetFile === null) &&
    imports.every((entry) => {
      const importedPath = entry.targetRaw.replace(/^::/, '');
      return (
        STANDARD_POINTER_PATHS.has(importedPath) &&
        !externCrateAliases.has(importedPath.split('::')[0]!) &&
        (entry.targetRaw.startsWith('::') ||
          lookupNameClaim(owner.id, importedPath.split('::')[0], indexes, { purpose: 'type' })
            .status === 'absent')
      );
    })
  );
}

/** `&T`, `&mut T`, `&'a T`, `&'a mut T`. A struct field that borrows always
 *  carries a lifetime, so the lifetime form is the common one. */
const BORROW_PREFIX_RE = /^&\s*(?:'[A-Za-z_][A-Za-z0-9_]*\s+)?(?:mut\s+)?/;

function stripBorrow(text: string): string {
  let t = text.trim();
  while (t.startsWith('&')) t = t.replace(BORROW_PREFIX_RE, '').trim();
  return t;
}

/** Final `::` segment: `std::rc::Rc` -> `Rc`. */
function lastPathSegment(text: string): string {
  const lastColon = text.lastIndexOf('::');
  return lastColon === -1 ? text : text.slice(lastColon + 2);
}

/** `Box<User>` / `std::rc::Rc<Box<User>>` -> `User`; anything else as is. */
function unwrapDerefPointers(text: string, ownsPointer: (spelling: string) => boolean): string {
  let t = stripBorrow(text);
  for (;;) {
    const open = t.indexOf('<');
    if (open === -1 || !t.endsWith('>')) return t;
    if (!ownsPointer(t.slice(0, open).trim())) return t;
    const args = t.slice(open + 1, -1).trim();
    const comma = findTopLevelComma(args);
    t = stripBorrow(comma === -1 ? args : args.slice(0, comma));
  }
}

function normalizeFieldType(
  text: string,
  parsed?: ParsedFile,
  indexes?: ScopeResolutionIndexes,
  scopeId?: ScopeId,
  pointerSafety?: RustPointerFieldSafety,
): string {
  // `Box<dyn Repo + Send>` dispatches on the trait, the same as that spelling
  // on a parameter (#2604).
  let unwrapped = false;
  let declined = false;
  let t = stripDynBound(
    unwrapDerefPointers(text, (spelling) => {
      if (
        parsed === undefined ||
        indexes === undefined ||
        scopeId === undefined ||
        pointerSafety === undefined ||
        !isStandardPointer(spelling, parsed, indexes, scopeId, pointerSafety.externCrateAliases)
      )
        return false;
      if (pointerSafety.opaqueWrappers.has(lastPathSegment(spelling))) {
        declined = true;
        return false;
      }
      unwrapped = true;
      return true;
    }),
  );
  if (
    declined ||
    (unwrapped && !canFlattenRustPointerTarget(t, scopeId!, indexes!, pointerSafety!))
  )
    return stripBorrow(text);
  const bracket = t.indexOf('<');
  if (bracket !== -1) t = t.slice(0, bracket);
  return lastPathSegment(t.trim()).trim();
}

/** Get-or-create the inner map for `file` and record `name -> value`. */
function recordByFile<V>(
  byFile: Map<string, Map<string, V>>,
  file: string,
  name: string,
  value: V,
): void {
  let inner = byFile.get(file);
  if (inner === undefined) {
    inner = new Map<string, V>();
    byFile.set(file, inner);
  }
  inner.set(name, value);
}

/** Final segment of a dot-joined qualified name (`a.make` -> `make`), or the
 *  bare name when the def carries no qualifier. */
function simpleName(qualifiedName: string | undefined, bareName: string): string {
  if (qualifiedName === undefined) return bareName;
  const dot = qualifiedName.lastIndexOf('.');
  return dot === -1 ? qualifiedName : qualifiedName.slice(dot + 1);
}

/** Distinct `(file, name)` definitions, in first-seen order. */
function uniqueDefs(
  defs: readonly { file: string; name: string }[],
): { file: string; name: string }[] {
  const seen = new Set<string>();
  const out: { file: string; name: string }[] = [];
  for (const d of defs) {
    const key = `${d.file} ${d.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

/**
 * Resolve `name` at `moduleScope` to the value recorded in `byFile` for the one
 * definition visible here, or null when zero or several are visible (which
 * keeps the #2514 ambiguity latch). Mirrors Rust name resolution: explicit
 * `use`/re-export imports and local defs shadow `use x::*` globs, so a glob is
 * consulted only when no explicit binding names `name`, and even then only when
 * exactly one glob-target file actually defines it.
 */
function resolveImportedDef<V>(
  name: string,
  moduleScope: Scope,
  indexes: ScopeResolutionIndexes,
  byFile: ReadonlyMap<string, ReadonlyMap<string, V>>,
): V | null {
  const explicit = uniqueDefs(
    lookupBindingsAt(moduleScope.id, name, indexes)
      .filter((r) => r.origin === 'import' || r.origin === 'reexport' || r.origin === 'local')
      .map((r) => ({ file: r.def.filePath, name: simpleName(r.def.qualifiedName, name) })),
  );
  const defs =
    explicit.length > 0
      ? explicit
      : uniqueDefs(
          (indexes.imports.edgesAt(moduleScope.id) ?? [])
            .filter(
              (e) =>
                e.kind === 'wildcard-expanded' &&
                e.targetFile !== null &&
                byFile.get(e.targetFile)?.has(name) === true,
            )
            .map((e) => ({ file: e.targetFile as string, name })),
        );
  if (defs.length !== 1) return null;
  return byFile.get(defs[0].file)?.get(defs[0].name) ?? null;
}

function processForLoops(
  root: SyntaxNode,
  parsed: ParsedFile,
  scopeMap: ReadonlyMap<string, Scope>,
  moduleScope: Scope,
  allReturnTypes: ReadonlyMap<string, string>,
  indexes: ScopeResolutionIndexes,
  returnTypeByFile: ReadonlyMap<string, Map<string, string>>,
  producerReturns: ReadonlyMap<string, ProducerReturn>,
  scopeRanges: ReadonlyMap<string, Scope>,
): void {
  for (const forNode of root.descendantsOfType('for_expression')) {
    const patternNode = forNode.childForFieldName('pattern');
    const valueNode = forNode.childForFieldName('value');
    if (patternNode === null || valueNode === null) continue;

    const varName = extractVarName(patternNode);
    if (varName === null) continue;

    const elementType = resolveIterableElementType(
      valueNode,
      parsed,
      scopeMap,
      moduleScope,
      allReturnTypes,
      indexes,
      returnTypeByFile,
      producerReturns,
      scopeRanges,
    );
    if (elementType === null) continue;

    const targetScope =
      lexicalScopeForNode(forNode.childForFieldName('body') ?? forNode, scopeRanges) ?? moduleScope;
    injectTypeBinding(targetScope, varName, elementType);
  }
}

function processPatternBindings(
  root: SyntaxNode,
  parsed: ParsedFile,
  scopeMap: ReadonlyMap<string, Scope>,
  moduleScope: Scope,
  scopeRanges: ReadonlyMap<string, Scope>,
): void {
  for (const nodeType of ['let_condition', 'match_arm'] as const) {
    for (const node of root.descendantsOfType(nodeType)) {
      const patternNode =
        nodeType === 'let_condition'
          ? node.childForFieldName('pattern')
          : (node.childForFieldName('pattern')?.firstNamedChild ?? null);
      if (patternNode === null) continue;

      if (patternNode.type === 'captured_pattern') {
        processCapturedPattern(patternNode, node, parsed, scopeMap, moduleScope, scopeRanges);
        continue;
      }

      if (patternNode.type === 'tuple_struct_pattern') {
        processTupleStructPattern(patternNode, node, parsed, scopeMap, moduleScope, scopeRanges);
      }
    }
  }
}

function processCapturedPattern(
  patternNode: SyntaxNode,
  contextNode: SyntaxNode,
  _parsed: ParsedFile,
  _scopeMap: ReadonlyMap<string, Scope>,
  moduleScope: Scope,
  scopeRanges: ReadonlyMap<string, Scope>,
): void {
  const varNode = patternNode.namedChildren.find((c) => c.type === 'identifier');
  const structPatternNode = patternNode.namedChildren.find((c) => c.type === 'struct_pattern');
  if (varNode === undefined || structPatternNode === undefined) return;

  const typeName = structPatternNode.childForFieldName('type')?.text;
  if (typeName === undefined) return;

  const targetScope = patternBindingScope(contextNode, scopeRanges) ?? moduleScope;
  injectTypeBinding(targetScope, varNode.text, typeName);
}

function processTupleStructPattern(
  patternNode: SyntaxNode,
  contextNode: SyntaxNode,
  parsed: ParsedFile,
  scopeMap: ReadonlyMap<string, Scope>,
  moduleScope: Scope,
  scopeRanges: ReadonlyMap<string, Scope>,
): void {
  const wrapperNode = patternNode.childForFieldName('type');
  if (wrapperNode === null) return;
  const wrapper = wrapperNode.text;

  const wrapperIdx = patternNode.namedChildren.indexOf(wrapperNode);
  const innerIdent = patternNode.namedChildren.find(
    (c, i) => i > wrapperIdx && c.type === 'identifier',
  );
  if (innerIdent === null || innerIdent === undefined) return;
  const varName = innerIdent.text;

  let sourceVarNode: SyntaxNode | null = null;
  if (contextNode.type === 'let_condition') {
    sourceVarNode = contextNode.childForFieldName('value');
  } else {
    let matchExpr: SyntaxNode | null = contextNode.parent;
    while (matchExpr !== null && matchExpr.type !== 'match_expression') {
      matchExpr = matchExpr.parent;
    }
    sourceVarNode = matchExpr?.childForFieldName('value') ?? null;
  }
  if (sourceVarNode === null || sourceVarNode === undefined) return;

  const sourceVarName = sourceVarNode.type === 'identifier' ? sourceVarNode.text : null;
  if (sourceVarName === null) return;

  const sourceType = lookupTypeInScopes(
    sourceVarName,
    contextNode,
    parsed,
    scopeMap,
    moduleScope,
    scopeRanges,
  );
  if (sourceType === null) return;

  let resolvedType: string | null = null;

  if (wrapper === 'Some') {
    resolvedType = unwrapGeneric(sourceType);
  } else if (wrapper === 'Ok' || wrapper === 'Err') {
    const rawType = lookupRawParameterType(sourceVarName, contextNode);
    if (rawType !== null) {
      const argIdx = wrapper === 'Ok' ? 0 : 1;
      resolvedType = extractNthGenericArg(rawType, argIdx);
    }
    if (resolvedType === null) {
      resolvedType = wrapper === 'Ok' ? unwrapGeneric(sourceType) : null;
    }
  }

  if (resolvedType === null) return;

  const targetScope = patternBindingScope(contextNode, scopeRanges) ?? moduleScope;
  injectTypeBinding(targetScope, varName, resolvedType);
}

function patternBindingScope(
  contextNode: SyntaxNode,
  scopeRanges: ReadonlyMap<string, Scope>,
): Scope | undefined {
  if (contextNode.type === 'match_arm') return lexicalScopeForNode(contextNode, scopeRanges);
  let control = contextNode.parent;
  while (
    control !== null &&
    control.type !== 'if_expression' &&
    control.type !== 'while_expression'
  )
    control = control.parent;
  const body = control?.childForFieldName('consequence') ?? control?.childForFieldName('body');
  return body == null ? undefined : lexicalScopeForNode(body, scopeRanges);
}

function processStructDestructuring(
  root: SyntaxNode,
  parsed: ParsedFile,
  scopeMap: ReadonlyMap<string, Scope>,
  moduleScope: Scope,
  allFieldTypes: ReadonlyMap<string, Map<string, string>>,
  indexes: ScopeResolutionIndexes,
  fieldTypeByFile: ReadonlyMap<string, ReadonlyMap<string, Map<string, string>>>,
  fieldsByDefinition: ReadonlyMap<string, ReadonlyMap<string, TypeRef>>,
  scopeRanges: ReadonlyMap<string, Scope>,
): void {
  for (const letNode of root.descendantsOfType('let_declaration')) {
    const patternNode = letNode.childForFieldName('pattern');
    if (patternNode === null || patternNode.type !== 'struct_pattern') continue;

    const typeName = patternNode.childForFieldName('type')?.text;
    if (typeName === undefined) continue;

    const valueNode = letNode.childForFieldName('value');
    if (valueNode === null) continue;

    const targetScope = lexicalScopeForNode(letNode, scopeRanges) ?? moduleScope;
    const claim = indexes.scopeTree.has(targetScope.id)
      ? lookupNameClaim(targetScope.id, typeName, indexes, {
          position: {
            startLine: patternNode.startPosition.row + 1,
            startCol: patternNode.startPosition.column,
          },
          purpose: 'type',
        })
      : undefined;
    const claimedDefs = new Set(claim?.bindings.map((binding) => binding.def.nodeId));
    const claimedFields =
      claimedDefs.size === 1
        ? fieldsByDefinition.get(claimedDefs.values().next().value!)
        : undefined;
    if (claim !== undefined && claim.status !== 'absent' && claimedFields === undefined) continue;

    for (const fieldNode of patternNode.namedChildren) {
      let fieldName: string | undefined;
      if (fieldNode.type === 'field_pattern') {
        // shorthand `{ a }` and full `{ b: c }` are both field_pattern; the
        // `name` field is shorthand_field_identifier or field_identifier.
        fieldName = fieldNode.childForFieldName('name')?.text;
      }
      if (fieldName === undefined) continue;
      const fieldPattern = fieldNode.childForFieldName('pattern');
      const boundName = fieldPattern === null ? fieldName : extractVarName(fieldPattern);
      if (boundName === null) continue;

      if (claim !== undefined && claim.status !== 'absent') {
        const fieldRef = claimedFields?.get(fieldName);
        if (fieldRef !== undefined) injectTypeBinding(targetScope, boundName, fieldRef);
        continue;
      }

      let fieldType = lookupFieldType(typeName, fieldName, parsed, scopeMap, moduleScope);
      if (fieldType === null) {
        fieldType = allFieldTypes.get(typeName)?.get(fieldName) ?? null;
      }
      if (fieldType === null) {
        // Import-disambiguated duplicate struct (#2514 follow-up): the global
        // field map is ambiguous, but a `use` import pins one definition.
        const fields = resolveImportedDef(typeName, moduleScope, indexes, fieldTypeByFile);
        fieldType = fields?.get(fieldName) ?? null;
      }
      if (fieldType !== null) {
        injectTypeBinding(targetScope, boundName, fieldType);
      }
    }
  }
}

const IDENTITY_METHODS = ['unwrap', 'expect', 'clone', 'as_ref', 'as_mut'];

/** Keep class scopes in workspace order. A qualified receiver still needs
 * the full suffix check, but only within its terminal name's bucket. */
function indexClassScope(scope: Scope, byName: Map<string, Scope[]>): void {
  for (const { qualifiedName } of scope.ownedDefs) {
    if (!qualifiedName) continue;
    const name = qualifiedName.slice(qualifiedName.lastIndexOf('.') + 1);
    const matches = byName.get(name);
    if (!matches) byName.set(name, [scope]);
    else if (matches.at(-1) !== scope) matches.push(scope);
  }
}

function processIdentityMethodBindings(parsed: ParsedFile): void {
  for (const scope of parsed.scopes) {
    if (scope.kind !== 'Class') continue;
    const classDef = scope.ownedDefs.find((d) => {
      const t = d.type;
      return t === 'Struct' || t === 'Enum' || t === 'Class';
    });
    if (classDef === undefined) continue;
    const name = classDef.qualifiedName?.split('.').pop();
    if (name === undefined) continue;

    for (const method of IDENTITY_METHODS) {
      if (!scope.typeBindings.has(method)) {
        (scope.typeBindings as Map<string, TypeRef>).set(method, {
          rawName: name,
          declaredAtScope: scope.id,
          source: 'return-annotation',
        });
      }
    }
  }
}

const PATTERN_OWNERS = ['let_declaration', 'if_expression', 'while_expression', 'match_expression'];
const VARIANT = /^(?:(?:(?:std|core)::)?(?:option::|result::)?(?:Option|Result)::)?(Some|Ok|Err)$/u;

/**
 * Types the names that `Some(u)`, `Ok(u)` and `Err(e)` take out of a value:
 * `if let`, `while let`, `let .. else` and the arms of a `match`. The names exist in
 * the block the pattern guards, so that is the only scope that gets the type.
 */
function bindVariantPatterns(
  node: SyntaxNode,
  scopeRanges: ReadonlyMap<string, Scope>,
  moduleScope: Scope,
  valueTypes: RustValueTypes,
): void {
  const around = (): Scope => lexicalScopeForNode(node, scopeRanges) ?? moduleScope;
  if (node.type === 'let_declaration') {
    const pattern = node.childForFieldName('pattern');
    const value = node.childForFieldName('value');
    if (pattern?.type !== 'tuple_struct_pattern' || !value || node.childForFieldName('type'))
      return;
    const scope = around();
    bindVariant(pattern, valueTypes.typeOf(value, scope.id), scope, rangeOfNode(node), valueTypes);
    return;
  }
  if (node.type === 'match_expression') {
    const arms = (node.childForFieldName('body')?.namedChildren ?? []).flatMap((arm) => {
      const guarded = arm.type === 'match_arm' ? arm.childForFieldName('pattern') : null;
      const pattern = guarded?.namedChildren.find((child) => !child.type.endsWith('comment'));
      const scope = scopeRanges.get(nodeRangeKey(arm));
      return guarded && pattern?.type === 'tuple_struct_pattern' && scope
        ? [{ guarded, pattern, scope }]
        : [];
    });
    const value = arms.length > 0 ? node.childForFieldName('value') : null;
    const type = value ? valueTypes.typeOf(value, around().id) : undefined;
    for (const { guarded, pattern, scope } of arms)
      bindVariant(pattern, type, scope, rangeOfNode(guarded), valueTypes);
    return;
  }
  const condition = node.childForFieldName('condition');
  const body = node.childForFieldName('consequence') ?? node.childForFieldName('body');
  const scope = body && scopeRanges.get(nodeRangeKey(body));
  if (!condition || !scope) return;
  const earlier = new Set<string>();
  for (const part of condition.type === 'let_chain' ? condition.namedChildren : [condition]) {
    const pattern = part.type === 'let_condition' ? part.childForFieldName('pattern') : null;
    const value = pattern && part.childForFieldName('value');
    if (!pattern || !value) continue;
    // A name from an earlier part of the chain is not in the scope around the `if`.
    const reads = earlier.size > 0 ? value.descendantsOfType('identifier') : [];
    if (pattern.type === 'tuple_struct_pattern' && !reads.some(({ text }) => earlier.has(text)))
      bindVariant(
        pattern,
        valueTypes.typeOf(value, around().id),
        scope,
        rangeOfNode(pattern),
        valueTypes,
      );
    for (const { text } of pattern.descendantsOfType('identifier')) earlier.add(text);
  }
}

function bindVariant(
  pattern: SyntaxNode,
  type: WrittenType | undefined,
  scope: Scope,
  declaration: Range,
  valueTypes: RustValueTypes,
): void {
  let bound: SyntaxNode | undefined = pattern;
  while (bound && type) {
    const parts: SyntaxNode[] = bound.namedChildren.filter((c) => !c.type.endsWith('comment'));
    switch (bound.type) {
      case 'tuple_struct_pattern': {
        const variant = VARIANT.exec(parts[0].text.replace(/\s+/gu, ''))?.[1];
        if (!variant || parts.length !== 2) return;
        type = valueTypes.unwrap(type, variant as RustVariant);
        bound = parts[1];
        break;
      }
      case 'mut_pattern':
      case 'ref_pattern':
      case 'reference_pattern':
        bound = parts.at(-1);
        break;
      case 'identifier': {
        // `Some(LIMIT)` compares with a constant and binds nothing.
        const ref = /^\p{Lu}/u.test(bound.text) ? undefined : valueTypes.typeRef(type, scope.id);
        if (ref) bindDeclared(scope, bound.text, ref, declaration);
        return;
      }
      default:
        return;
    }
  }
}

function processPendingAssignments(
  root: SyntaxNode,
  parsed: ParsedFile,
  memberScopes: ReadonlyMap<string, readonly Scope[]>,
  scopeMap: ReadonlyMap<string, Scope>,
  moduleScope: Scope,
  allReturnTypes: ReadonlyMap<string, string>,
  indexes: ScopeResolutionIndexes,
  producerReturns: ReadonlyMap<string, ProducerReturn>,
  scopeRanges: ReadonlyMap<string, Scope>,
  valueTypes: RustValueTypes | undefined,
): void {
  for (let pass = 0; pass < 3; pass++) {
    // In source order, so that a value is typed before the code that reads it.
    for (const letNode of root.descendantsOfType(PATTERN_OWNERS)) {
      if (valueTypes) bindVariantPatterns(letNode, scopeRanges, moduleScope, valueTypes);
      if (letNode.type !== 'let_declaration') continue;
      const patternNode = letNode.childForFieldName('pattern');
      if (patternNode === null) continue;
      const varName = extractVarName(patternNode);
      if (varName === null) continue;

      const valueNode = letNode.childForFieldName('value');
      if (valueNode === null) continue;

      const bindingScope = lexicalScopeForNode(letNode, scopeRanges) ?? moduleScope;
      if (valueNode.type === 'try_expression') {
        if (letNode.childForFieldName('type') !== null) continue;
        const value = valueTypes?.typeOf(valueNode, bindingScope.id);
        const type = valueTypes?.typeRef(value, bindingScope.id);
        if (type) bindDeclared(bindingScope, varName, type, rangeOfNode(letNode));
        continue;
      }
      const func =
        valueNode.type === 'call_expression' ? valueNode.childForFieldName('function') : null;
      if (func?.type === 'identifier' && letNode.childForFieldName('type') === null) {
        const producer = producerAt(func, scopeRanges, indexes, producerReturns);
        if (producer !== undefined) {
          const bindings = bindingScope.typeBindings as Map<string, TypeRef>;
          if (producer === null) bindings.delete(varName);
          else
            bindings.set(varName, {
              ...producer.typeRef,
              bindingRange: {
                startLine: letNode.startPosition.row + 1,
                startCol: letNode.startPosition.column,
                endLine: letNode.endPosition.row + 1,
                endCol: letNode.endPosition.column,
              },
            });
          continue;
        }
      }

      const targetScope = bindingScope;
      const existing = targetScope.typeBindings.get(varName);
      if (
        existing !== undefined &&
        existing.source !== 'constructor-inferred' &&
        existing.source !== 'assignment-inferred'
      )
        continue;

      if (valueNode.type === 'identifier') {
        const rhsType = lookupTypeInScopes(
          valueNode.text,
          letNode,
          parsed,
          scopeMap,
          moduleScope,
          scopeRanges,
        );
        if (rhsType !== null) {
          injectTypeBinding(targetScope, varName, rhsType, true);
          continue;
        }
      }

      if (valueNode.type === 'field_expression') {
        const receiver = valueNode.childForFieldName('value');
        const field = valueNode.childForFieldName('field');
        if (receiver !== null && field !== null && receiver.type === 'identifier') {
          const receiverType = lookupTypeInScopes(
            receiver.text,
            letNode,
            parsed,
            scopeMap,
            moduleScope,
            scopeRanges,
          );
          if (receiverType !== null) {
            const fieldType = memberTypeBinding(memberScopes, receiverType, field.text);
            if (fieldType !== undefined) {
              injectTypeBinding(targetScope, varName, fieldType, true);
            }
          }
        }
      }

      if (valueNode.type === 'call_expression') {
        const func = valueNode.childForFieldName('function');
        if (func !== null && func.type === 'field_expression') {
          const receiver = func.childForFieldName('value');
          const method = func.childForFieldName('field');
          if (receiver !== null && method !== null && receiver.type === 'identifier') {
            const receiverType = lookupTypeInScopes(
              receiver.text,
              letNode,
              parsed,
              scopeMap,
              moduleScope,
              scopeRanges,
            );
            if (receiverType !== null) {
              const retType = memberTypeBinding(
                memberScopes,
                receiverType,
                method.text,
                'return-annotation',
              );
              if (retType !== undefined) {
                injectTypeBinding(targetScope, varName, retType.rawName, true);
              }
            }
          }
        }

        if (func !== null && func.type === 'identifier') {
          const rawReturn = allReturnTypes.get(func.text);
          if (rawReturn !== undefined) {
            injectTypeBinding(targetScope, varName, normalizeFieldType(rawReturn), true);
          }
        }
      }
    }
  }
}

function resolveIterableElementType(
  valueNode: SyntaxNode,
  parsed: ParsedFile,
  scopeMap: ReadonlyMap<string, Scope>,
  moduleScope: Scope,
  allReturnTypes: ReadonlyMap<string, string>,
  indexes: ScopeResolutionIndexes,
  returnTypeByFile: ReadonlyMap<string, ReadonlyMap<string, string>>,
  producerReturns: ReadonlyMap<string, ProducerReturn>,
  scopeRanges: ReadonlyMap<string, Scope>,
): string | TypeRef | null {
  let iterableNode = valueNode;
  if (iterableNode.type === 'reference_expression') {
    iterableNode = iterableNode.firstNamedChild ?? iterableNode;
  }

  if (iterableNode.type === 'identifier') {
    const rawType = lookupTypeInScopes(
      iterableNode.text,
      valueNode,
      parsed,
      scopeMap,
      moduleScope,
      scopeRanges,
    );
    if (rawType !== null) return unwrapGeneric(rawType);
  }

  if (iterableNode.type === 'call_expression') {
    const func = iterableNode.childForFieldName('function');
    if (func === null) return null;

    if (func.type === 'field_expression') {
      const receiver = func.childForFieldName('value');
      if (receiver !== null && receiver.type === 'identifier') {
        const rawType = lookupTypeInScopes(
          receiver.text,
          valueNode,
          parsed,
          scopeMap,
          moduleScope,
          scopeRanges,
        );
        if (rawType !== null) return unwrapGeneric(rawType);
      }
    }

    if (func.type === 'identifier') {
      const producer = producerAt(func, scopeRanges, indexes, producerReturns);
      if (producer === null) return null;
      if (producer !== undefined) {
        const elementType = unwrapGeneric(producer.rawType);
        return {
          ...producer.typeRef,
          rawName: normalizeFieldType(elementType),
          declaredSpelling: elementType,
        };
      }
      const crossFileReturn = allReturnTypes.get(func.text);
      if (crossFileReturn !== undefined) return unwrapGeneric(crossFileReturn);
      const rawReturn = lookupRawFunctionReturnType(func.text, valueNode);
      if (rawReturn !== null) return unwrapGeneric(rawReturn);
      // Import-disambiguated duplicate: the bare-name map is ambiguous (#2514)
      // but a `use` import pins one definition. Read its FULL return type
      // here, BEFORE the scope-binding lookup below, because that binding is
      // generic-truncated (`Vec<Repo>` becomes `Vec`), losing the element.
      const importedReturn = resolveImportedDef(func.text, moduleScope, indexes, returnTypeByFile);
      if (importedReturn !== null) return unwrapGeneric(importedReturn);
      const returnType = lookupReturnTypeInScopes(func.text, parsed, scopeMap, moduleScope);
      if (returnType !== null) return unwrapGeneric(returnType);
    }
  }

  return null;
}

function memberTypeBinding(
  memberScopes: ReadonlyMap<string, readonly Scope[]>,
  structName: string,
  member: string,
  source?: TypeRef['source'],
): TypeRef | undefined {
  const name = structName.slice(structName.lastIndexOf('.') + 1);
  for (const scope of memberScopes.get(name) ?? []) {
    if (
      name !== structName &&
      !scope.ownedDefs.some(
        (d) => d.qualifiedName === structName || d.qualifiedName?.endsWith('.' + structName),
      )
    )
      continue;
    const binding = scope.typeBindings.get(member);
    if (binding && (source === undefined || binding.source === source)) return binding;
  }
}

function lookupRawFunctionReturnType(funcName: string, contextNode: SyntaxNode): string | null {
  let root: SyntaxNode = contextNode;
  while (root.parent !== null) root = root.parent;
  for (const fn of root.descendantsOfType('function_item')) {
    const nameNode = fn.childForFieldName('name');
    if (nameNode !== null && nameNode.text === funcName) {
      const retType = fn.childForFieldName('return_type');
      if (retType !== null) return retType.text;
    }
  }
  return null;
}

function lookupRawParameterType(paramName: string, contextNode: SyntaxNode): string | null {
  let current: SyntaxNode | null = contextNode;
  while (current !== null) {
    if (current.type === 'function_item') {
      const params = current.childForFieldName('parameters');
      if (params !== null) {
        for (let i = 0; i < params.namedChildCount; i++) {
          const param = params.namedChild(i);
          if (param === null || param.type !== 'parameter') continue;
          const pattern = param.childForFieldName('pattern');
          const typeNode = param.childForFieldName('type');
          if (pattern !== null && typeNode !== null && pattern.text === paramName) {
            return typeNode.text;
          }
        }
      }
      break;
    }
    current = current.parent;
  }
  return null;
}

function lookupTypeInScopes(
  name: string,
  contextNode: SyntaxNode,
  _parsed: ParsedFile,
  scopeMap: ReadonlyMap<string, Scope>,
  moduleScope: Scope,
  scopeRanges: ReadonlyMap<string, Scope>,
): string | null {
  const scope = lexicalScopeForNode(contextNode, scopeRanges) ?? moduleScope;
  const claim = lookupLexicalName(
    scope.id,
    name,
    { scopes: { getScope: (id) => scopeMap.get(id) } },
    {
      position: {
        startLine: contextNode.startPosition.row + 1,
        startCol: contextNode.startPosition.column,
      },
      purpose: 'value',
    },
  );
  return claim.typeBinding?.rawName ?? null;
}

function lookupReturnTypeInScopes(
  funcName: string,
  parsed: ParsedFile,
  _scopeMap: ReadonlyMap<string, Scope>,
  moduleScope: Scope,
): string | null {
  const tb = moduleScope.typeBindings.get(funcName);
  if (tb !== undefined && tb.source === 'return-annotation') return tb.rawName;

  for (const scope of parsed.scopes) {
    const stb = scope.typeBindings.get(funcName);
    if (stb !== undefined && stb.source === 'return-annotation') return stb.rawName;
  }

  return null;
}

function lookupFieldType(
  structName: string,
  fieldName: string,
  parsed: ParsedFile,
  _scopeMap: ReadonlyMap<string, Scope>,
  _moduleScope: Scope,
): string | null {
  for (const scope of parsed.scopes) {
    if (scope.kind !== 'Class') continue;
    const hasDef = scope.ownedDefs.some(
      (d) => d.qualifiedName === structName || d.qualifiedName?.endsWith('.' + structName),
    );
    if (!hasDef) continue;

    const tb = scope.typeBindings.get(fieldName);
    if (tb !== undefined) return tb.rawName;

    for (const def of scope.ownedDefs) {
      const defName = def.qualifiedName?.split('.').pop();
      if (def.type === 'Property' && defName === fieldName) {
        const tb = scope.typeBindings.get(fieldName);
        if (tb !== undefined) return tb.rawName;
      }
    }
  }
  return null;
}

function unwrapGeneric(rawType: string): string {
  const match = rawType.match(/^(?:Vec|Option|Arc|Rc|Box|Mutex|RwLock|RefCell|Cell)<(.+)>$/);
  if (match) {
    const inner = match[1].trim();
    const comma = findTopLevelComma(inner);
    return comma === -1 ? inner : inner.slice(0, comma).trim();
  }
  if (rawType.startsWith('&[') && rawType.endsWith(']')) {
    return rawType.slice(2, -1).trim();
  }
  return rawType;
}

function extractNthGenericArg(rawType: string, n: number): string | null {
  const open = rawType.indexOf('<');
  if (open === -1) return null;
  const close = rawType.lastIndexOf('>');
  if (close === -1) return null;
  const inner = rawType.slice(open + 1, close).trim();
  const args = splitTopLevelComma(inner);
  return n < args.length ? args[n].trim() : null;
}

function splitTopLevelComma(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '<') depth++;
    else if (text[i] === '>') depth--;
    else if (text[i] === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function findTopLevelComma(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '<') depth++;
    else if (text[i] === '>') depth--;
    else if (text[i] === ',' && depth === 0) return i;
  }
  return -1;
}

function extractVarName(node: SyntaxNode): string | null {
  if (node.type === 'identifier') return node.text;
  if (node.type === 'mut_pattern' || node.type === 'reference_pattern') {
    return node.firstNamedChild?.text ?? null;
  }
  return null;
}

function injectTypeBinding(
  scope: Scope,
  name: string,
  typeName: string | TypeRef,
  replaceInferred = false,
): void {
  const existing = scope.typeBindings.get(name);
  if (
    existing !== undefined &&
    !(
      replaceInferred &&
      (existing.source === 'constructor-inferred' || existing.source === 'assignment-inferred')
    )
  )
    return;
  (scope.typeBindings as Map<string, TypeRef>).set(
    name,
    typeof typeName === 'string'
      ? {
          rawName: typeName,
          declaredAtScope: scope.id,
          source: 'annotation',
        }
      : typeName,
  );
}
