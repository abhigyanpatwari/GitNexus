import type { ParsedFile, Scope, TypeBindingTakeover, TypeRef } from 'gitnexus-shared';
import type Parser from 'tree-sitter';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { getGoParser } from './query.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { sourceRangeKey, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  bindGoInvokedReceivers,
  goRangeProducerType,
  type GoExpressionTypeContext,
} from './expression-types.js';
import { bindGoVarResults } from './var-spec.js';
import { bindGoSelectReceive } from './select-receive.js';
import { bindGoRangeAssignment } from './range-assignment.js';
import { isGoPredeclaredScalar } from './basic-types.js';
import { GO_RANGE_INTEGERS, GoNamedRangeTypes } from './named-range-types.js';
import { splitTopLevelGoList } from './generic-type-parameters.js';
import {
  goMapTypeParts,
  isGoQualifiedStructPointer,
  isGoUnnamedContainerType,
  normalizeGoTypeName,
} from './interpret.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe, ParseTimeoutError } from '../../../tree-sitter/safe-parse.js';
import { logger } from '../../../logger.js';

import { recordGoReceiverCalls } from './receiver-call.js';
import { bindGoIndexCopies } from './index-call-result.js';
import { indexGoDeclarationPackages } from './declaration-packages.js';
import { GoRangeSource } from './range-source.js';

interface GoBindingInput {
  readonly model?: SemanticModel;
  readonly fileContents: ReadonlyMap<string, string>;
  readonly treeCache?: { get(filePath: string): unknown };
}

function treeForFile(path: string, parser: Parser, ctx: GoBindingInput): Parser.Tree | undefined {
  const source = ctx.fileContents.get(path);
  if (source === undefined) return undefined;
  const cached = ctx.treeCache?.get(path) as Parser.Tree | undefined;
  if (cached) return cached;
  try {
    return parseSourceSafe(parser, source, undefined, {
      bufferSize: getTreeSitterBufferSize(source),
    });
  } catch (error) {
    if (!(error instanceof ParseTimeoutError)) throw error;
    logger.warn({ file: path }, 'go range-binding: parse timed out, skipping file');
    return undefined;
  }
}

function enclosingScope(
  node: SyntaxNode,
  scopes: ReadonlyMap<string, Scope>,
  kind?: Scope['kind'],
): Scope | undefined {
  for (let current: SyntaxNode | null = node; current; current = current.parent) {
    const scope = scopes.get(nodeRangeKey(current));
    if (scope && (kind === undefined || kind === scope.kind)) return scope;
  }
  return undefined;
}

interface RangeFile {
  readonly parsed: ParsedFile;
  readonly root: SyntaxNode;
  readonly context: GoExpressionTypeContext;
  readonly scopes: ReadonlyMap<string, Scope>;
  readonly module: Scope;
}

function rangeFile(
  parsed: ParsedFile,
  parser: Parser,
  indexes: ScopeResolutionIndexes,
  input: GoBindingInput,
): RangeFile | undefined {
  const tree = treeForFile(parsed.filePath, parser, input);
  const module = parsed.scopes.find((scope) => scope.kind === 'Module');
  if (!tree || !module) return undefined;
  const scopes = new Map(parsed.scopes.map((scope) => [sourceRangeKey(scope.range), scope]));
  return {
    parsed,
    root: tree.rootNode,
    module,
    scopes,
    context: {
      indexes,
      model: input.model,
      file: parsed,
      root: tree.rootNode,
      scopeOf: (node, kind) => enclosingScope(node, scopes, kind),
    },
  };
}

export function populateGoRangeBindings(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  ctx: GoBindingInput,
): void {
  const parser = getGoParser();
  const files = new Map(parsedFiles.map((file) => [file.filePath, file]));
  const modules = new Map<string, Scope>();
  for (const file of parsedFiles) {
    const scope = file.scopes.find((s) => s.kind === 'Module');
    if (scope) modules.set(file.filePath, scope);
  }
  const load = (path: string) => {
    const parsed = files.get(path);
    return parsed && rangeFile(parsed, parser, indexes, ctx);
  };
  // Workers cannot transfer native trees. Keep hot declaration files available
  // across loops without retaining a second syntax tree for every Go file.
  const recent = new Map<string, ReturnType<typeof load>>();
  const read = (file: string) => {
    if (recent.has(file)) {
      const doc = recent.get(file);
      recent.delete(file);
      recent.set(file, doc);
      return doc;
    }
    const doc = load(file);
    if (recent.size === 8) recent.delete(recent.keys().next().value);
    recent.set(file, doc);
    return doc;
  };
  // Keep the targets selected by this source file until all its loops finish.
  const declarations = new Map<string, Pick<RangeFile, 'module' | 'parsed' | 'root'> | undefined>();
  const projection = new GoRangeSource({
    indexes,
    model: ctx.model,
    modules,
    packages: indexGoDeclarationPackages(indexes, modules, ctx.fileContents),
    read,
    declaration(file, parsed) {
      if (!declarations.has(file)) declarations.set(file, parsed ?? read(file));
      return declarations.get(file);
    },
  });
  const namedTypes = new GoNamedRangeTypes(
    parsedFiles,
    ctx.fileContents,
    indexes,
    (path) => read(path)?.context,
  );
  for (const parsed of parsedFiles) {
    declarations.clear();
    const file = read(parsed.filePath);
    if (!file) continue;
    const imports = indexes.imports?.statementsAt(file.module.id) ?? [];
    recordGoReceiverCalls(
      parsed,
      file.root,
      new Set(imports.filter((edge) => edge.kind === 'namespace').map((edge) => edge.localName)),
    );
    bindGoIndexCopies(parsed, file.root, indexes);
    for (const node of file.context.root.descendantsOfType([
      'for_statement',
      'var_spec',
      'short_var_declaration',
      'communication_case',
    ])) {
      if (node.type === 'var_spec' || node.type === 'short_var_declaration')
        bindGoVarResults(node, file.context, namedTypes);
      else if (node.type === 'communication_case')
        bindGoSelectReceive(node, file.context, namedTypes);
      else bindRange(node, file, namedTypes, projection);
    }
    bindGoInvokedReceivers(file.context);
  }
}

function bindRange(
  loop: SyntaxNode,
  file: RangeFile,
  namedTypes: GoNamedRangeTypes,
  projection: GoRangeSource,
): void {
  const { scopes, module, context } = file;
  const clause = loop.namedChildren.find((node) => node.type === 'range_clause');
  if (!clause || clause.hasError) return;
  const declares = clause.children.some((child) => child.type === ':=');
  const left = clause.childForFieldName('left');
  const right = clause.childForFieldName('right');
  if (!left || !right) return;
  const loopScope = scopes.get(nodeRangeKey(loop));
  const body = loop.childForFieldName('body');
  const bodyScope = body && scopes.get(nodeRangeKey(body));
  // The range operand is outside the iteration variables' scope. Use the
  // indexed loop parent, or walk its syntax ancestors if extraction missed it.
  const enclosing = loopScope?.parent ?? context.scopeOf(loop, 'Function')?.id ?? module.id;
  const original = goRangeProducerType(right, enclosing, context);
  const collection =
    original &&
    namedTypes.resolve(
      original,
      firstResultSpelling((original.declaredSpelling ?? original.rawName).trim()),
      context,
    );
  const host = bodyScope ?? loopScope ?? context.indexes.scopeTree.getScope(enclosing) ?? module;
  const types =
    collection?.rangeVariables ??
    (collection && original && rangeVariableTypes(collection, original, host, context.indexes));
  if (!declares) {
    if (!body || !bodyScope || !collection || !types) return;
    bindAssignedRangeTargets(left, collection, types, enclosing, body, bodyScope, context);
    return;
  }
  // Iterator literals, conversions and selected method values may have no named collection.
  // Resolve their operand in the loop's parent before installing names in the body.
  const projected = new Map<string, TypeRef>();
  if (!types && loopScope) projection.bind(file, loopScope, clause, projected);
  const names = left.namedChildren.filter((child) => child.type === 'identifier');
  bindDeclaredRangeNames(names, host, bodyScope, types, collection, projected, context.indexes);
}

function bindAssignedRangeTargets(
  left: SyntaxNode,
  collection: TypeRef,
  types: readonly RangeVariableType[],
  enclosing: string,
  body: SyntaxNode,
  bodyScope: Scope,
  context: GoExpressionTypeContext,
): void {
  const targets = left.namedChildren.filter((child) => child.type !== 'comment');
  for (const [index, target] of targets.entries()) {
    const type = types[index];
    if (!type || target.type !== 'identifier' || target.text === '_') continue;
    bindGoRangeAssignment(
      target,
      {
        declaredAtScope: collection.declaredAtScope,
        ...type,
        source: 'assignment-inferred',
      },
      enclosing,
      body,
      bodyScope,
      context,
    );
  }
}

function bindDeclaredRangeNames(
  names: readonly SyntaxNode[],
  host: Scope,
  bodyScope: Scope | null | undefined,
  types: readonly RangeVariableType[] | undefined,
  collection: TypeRef | undefined,
  projected: ReadonlyMap<string, TypeRef>,
  indexes: ScopeResolutionIndexes,
): void {
  const typed = new Set<string>();
  for (const [index, { text }] of names.entries()) {
    if (text === '_') continue;
    if (bodyScope) yieldToBodyDeclaration(bodyScope, text);
    const type = types?.[index];
    const binding: TypeRef | undefined =
      type && collection ? rangeBindingType(type, collection, indexes) : projected.get(text);
    if (!binding) continue;
    (host.typeBindings as Map<string, TypeRef>).set(text, binding);
    typed.add(text);
  }
  hideUntypedRangeVariables(bodyScope ?? undefined, names, typed);
}

/** A null slot claims the name but cannot establish a type. */
type RangeVariableType = { readonly rawName: string; readonly declaredSpelling?: string } | null;

/** The binding is the iteration value itself. Receiver lookup can strip a
 * pointer, and a later subscript or range can project a collection element.
 * `*pkg.T` keeps the short name, as a declared parameter does: receiver lookup
 * would read `*pkg` as the package. */
function rangeBindingType(
  type: NonNullable<RangeVariableType>,
  collection: TypeRef,
  indexes: ScopeResolutionIndexes,
): TypeRef {
  const ref: TypeRef = {
    declaredAtScope: collection.declaredAtScope,
    ...type,
    source: 'annotation',
  };
  const written = ref.declaredSpelling ?? ref.rawName;
  if (isGoQualifiedStructPointer(ref, written, indexes))
    return { ...ref, rawName: normalizeGoTypeName(written), declaredSpelling: written };
  return written.startsWith('*') || isGoUnnamedContainerType(written)
    ? { ...ref, rawName: written }
    : ref;
}

function implicitRangeType(rawName: 'int' | 'rune', host: Scope, indexes: ScopeResolutionIndexes) {
  const type: TypeRef = {
    rawName,
    declaredAtScope: host.id,
    source: 'annotation',
    lookupPosition: host.range,
  };
  // The implicit index or code point always comes from the universe scope.
  return isGoPredeclaredScalar(type, indexes) ? type : null;
}

/**
 * The types the variables of a range clause take, by position, when it ranges
 * over a value of type `collection` (#4483). Which variable gets the element
 * depends on the collection: `[key, value]` over a map, `[index, element]`
 * over a slice, an array or a pointer to an array, whose int index has no
 * class, and `[element]` over a channel; neither variable of a string range
 * has a class. A named range uses its declaration’s underlying kind. An integer
 * yields the expression’s own type, including a defined integer type.
 *
 * The kind comes from `declaredSpelling`: capture normalization has already
 * reduced `rawName` to the element (`map[Key]Val` to `Val`). A collection
 * typed by a call that returns several values (`([]T, error)`) has the first
 * result's kind, the result `rawName` was reduced from. An element that is
 * itself a collection keeps its written spelling, so a range over the range
 * variable reads that kind: in `for _, inner := range outer` over
 * `[]map[Key]Val`, `inner` is `map[Key]Val`, and `for k := range inner` binds
 * `Key`. Any other element keeps only its name, as before.
 */
function rangeVariableTypes(
  collection: TypeRef,
  original: TypeRef,
  host: Scope,
  indexes: ScopeResolutionIndexes,
): readonly RangeVariableType[] {
  const spelling = firstResultSpelling((collection.declaredSpelling ?? collection.rawName).trim());
  const value = rangeValueType(collection, spelling);
  const key = goMapTypeParts(spelling)?.key;
  if (key !== undefined) {
    const rawName = normalizeGoTypeName(key);
    return [rawName === key ? { rawName } : { rawName, declaredSpelling: key }, value];
  }
  const array = /^\*?\s*\[([^\]]*)\]/.exec(spelling);
  if (array) {
    // A pointer is rangeable only when it points to an array with a length.
    const pointerToSlice = spelling.startsWith('*') && array[1].trim() === '';
    return pointerToSlice ? [] : [implicitRangeType('int', host, indexes), value];
  }
  if (spelling === 'string')
    return [implicitRangeType('int', host, indexes), implicitRangeType('rune', host, indexes)];
  if (/^(?:<-\s*)?chan\b/.test(spelling)) return [value];
  return GO_RANGE_INTEGERS.has(spelling) ? [original] : [];
}

function rangeValueType(collection: TypeRef, spelling: string): RangeVariableType {
  const element = extractElementType(collection);
  if (element === null) return null;
  const written = goElementSpelling(spelling);
  if (written === undefined || written === element) return { rawName: element };
  const normalized = normalizeGoTypeName(written);
  // Keep the element's own pointer, qualification or container spelling.
  // A propagated fact can carry a different initializer's spelling.
  if (normalized === element || normalizeGoTypeName(spelling) === element)
    return { rawName: normalized, declaredSpelling: written };
  return { rawName: element };
}

/**
 * The written type of the value a range over `spelling` yields: a map's value,
 * the element of a slice, an array, a pointer to an array or a channel.
 * `undefined` when the spelling shows no collection (a named type).
 */
function goElementSpelling(spelling: string): string | undefined {
  const map = goMapTypeParts(spelling);
  if (map !== undefined) return map.value;
  const element =
    /^\*?\[[^\]]*\](.+)$/.exec(spelling) ?? /^(?:<-)?chan(?:<-)?\s+(\S.*)$/.exec(spelling);
  return element?.[1]?.trim();
}

/**
 * The first result of a result list `(T, U)`, split as `normalizeGoReturnType`
 * splits it; any other spelling unchanged.
 */
function firstResultSpelling(spelling: string): string {
  if (!spelling.startsWith('(') || !spelling.endsWith(')')) return spelling;
  return splitTopLevelGoList(spelling.slice(1, -1))[0] ?? spelling;
}

/**
 * Make the loop body's own declaration of `name`, if it has one, a
 * `TypeBindingTakeover` that owns the name from the end of the declaration
 * (#4483). The body scope's fact for `name` is then the range variable's,
 * which is in effect from the start of the body: in
 * `for _, l := range xs { l.Save(); l := GAddress{}; l.After() }` the first
 * call reads the range variable and the second the body's `l`. A declaration
 * whose value has no type fact owns the name untyped.
 */
function yieldToBodyDeclaration(bodyScope: Scope, name: string): void {
  let declaration: Scope['range'] | undefined;
  for (const ref of bodyScope.bindings.get(name) ?? []) {
    const range = ref.declarationRange;
    if (ref.origin !== 'local' || range === undefined) continue;
    if (
      declaration === undefined ||
      range.startLine < declaration.startLine ||
      (range.startLine === declaration.startLine && range.startCol < declaration.startCol)
    )
      declaration = range;
  }
  if (declaration === undefined) return;
  const types = bodyScope.typeBindings as Map<string, TypeRef>;
  const own = types.get(name);
  types.delete(name);
  const takeover: TypeBindingTakeover = {
    from: { startLine: declaration.endLine, startCol: declaration.endCol },
    declaration: own?.bindingRange ?? declaration,
    ...(own === undefined ? {} : { type: own }),
  };
  const takeovers = new Map(bodyScope.typeBindingTakeovers ?? []);
  takeovers.set(
    name,
    [...(takeovers.get(name) ?? []), takeover].sort(
      (a, b) => a.from.startLine - b.from.startLine || a.from.startCol - b.from.startCol,
    ),
  );
  (bodyScope as { typeBindingTakeovers?: Scope['typeBindingTakeovers'] }).typeBindingTakeovers =
    takeovers;
}

/**
 * A range variable with no type fact (an index, or a value whose element type
 * is unknown, as in `for _, l := range h.items`) still hides every outer
 * declaration of its name inside the loop (#4483). List it on the loop body
 * as a name bound there without a type, so a lookup in the body stops at it
 * instead of reading a parameter or outer variable of that name. The range
 * expression sits outside the body and still reads the outer one.
 */
function hideUntypedRangeVariables(
  bodyScope: Scope | undefined,
  idents: readonly { readonly text: string }[],
  typedNames: ReadonlySet<string>,
): void {
  if (bodyScope === undefined) return;
  for (const { text } of idents) {
    if (text === '_' || typedNames.has(text) || bodyScope.lexicalNames?.has(text) === true)
      continue;
    (bodyScope as { lexicalNames?: ReadonlySet<string> }).lexicalNames = new Set([
      ...(bodyScope.lexicalNames ?? []),
      text,
    ]);
  }
}

function nodeRangeKey(node: {
  readonly startPosition: { readonly row: number; readonly column: number };
  readonly endPosition: { readonly row: number; readonly column: number };
}): string {
  return `${node.startPosition.row + 1}:${node.startPosition.column}-${node.endPosition.row + 1}:${node.endPosition.column}`;
}

function extractElementType(binding: TypeRef): string | null {
  const raw = binding.rawName;
  const mapMatch = raw.match(/^map\[[^\]]+\]\s*(\S.*)$/);
  if (mapMatch) return mapMatch[1].trim();
  if (raw.startsWith('[]')) return raw.slice(2).trim();
  const arrMatch = raw.match(/^\[\d+\](.+)$/);
  if (arrMatch) return arrMatch[1].trim();
  return raw;
}
