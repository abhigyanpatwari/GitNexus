import { nameClaimsFor, typeBindingAt } from 'gitnexus-shared';
import type { ParsedFile, Scope, TypeBindingTakeover, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { getGoParser } from './query.js';
import { goMapTypeParts, normalizeGoTypeName } from './interpret.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe, ParseTimeoutError } from '../../../tree-sitter/safe-parse.js';
import { logger } from '../../../logger.js';

export function populateGoRangeBindings(
  parsedFiles: readonly ParsedFile[],
  _indexes: ScopeResolutionIndexes,
  ctx: {
    readonly fileContents: ReadonlyMap<string, string>;
    readonly treeCache?: { get(filePath: string): unknown };
  },
): void {
  const parser = getGoParser();

  for (const parsed of parsedFiles) {
    const sourceText = ctx.fileContents.get(parsed.filePath);
    if (sourceText === undefined) continue;

    const cachedTree = ctx.treeCache?.get(parsed.filePath) as
      | ReturnType<typeof parser.parse>
      | undefined;
    let tree: ReturnType<typeof parser.parse>;
    if (cachedTree !== undefined) {
      tree = cachedTree;
    } else {
      try {
        tree = parseSourceSafe(parser, sourceText, undefined, {
          bufferSize: getTreeSitterBufferSize(sourceText),
        });
      } catch (err) {
        if (err instanceof ParseTimeoutError) {
          logger.warn(
            { file: parsed.filePath },
            'go range-binding: parse timed out, skipping file',
          );
          continue;
        }
        throw err;
      }
    }
    const moduleScope = parsed.scopes.find((s) => s.kind === 'Module');
    if (moduleScope === undefined) continue;

    const scopeMap = new Map(parsed.scopes.map((s) => [s.id, s]));
    const scopeByRange = new Map(
      parsed.scopes.map((s) => [
        `${s.range.startLine}:${s.range.startCol}-${s.range.endLine}:${s.range.endCol}`,
        s,
      ]),
    );

    for (const rangeNode of tree.rootNode.descendantsOfType('for_statement')) {
      const rangeClause = rangeNode.namedChildren.find((c) => c.type === 'range_clause');
      if (rangeClause === undefined) continue;

      const left = rangeClause.namedChildren.find((c) => c.type === 'expression_list');
      if (left === undefined) continue;
      // `for _, h = range hs` assigns to a variable declared elsewhere, which
      // keeps its own declared type; only `:=` declares a loop variable.
      if (!rangeClause.children.some((c) => c.type === ':=')) continue;

      const rangeExpr = rangeClause.namedChildren.find(
        (c, idx) => c.type !== 'expression_list' && idx > rangeClause.namedChildren.indexOf(left),
      );
      if (rangeExpr === undefined) continue;

      const idents = left.namedChildren.filter((c) => c.type === 'identifier');
      const bodyNode = rangeNode.childForFieldName('body');
      const bodyScope = bodyNode === null ? undefined : scopeByRange.get(nodeRangeKey(bodyNode));

      // Resolve range expression type
      let collection: TypeRef | undefined;
      const functionScope = findEnclosingFunctionScope(rangeNode, scopeMap);
      const loopScope = scopeByRange.get(nodeRangeKey(rangeNode));

      if (rangeExpr.type === 'identifier') {
        // The ranged expression is evaluated outside the loop, so read it from
        // the scopes enclosing the loop, which run up to the function and the
        // module: an outer loop's range variable (`for _, cell := range row`)
        // lives on that loop's body, and a nearer declaration hides it (#4483).
        const binding =
          loopScope === undefined
            ? (functionScope?.typeBindings.get(rangeExpr.text) ??
              moduleScope.typeBindings.get(rangeExpr.text))
            : enclosingTypeBinding(loopScope.parent, rangeExpr.text, scopeMap, {
                startLine: rangeExpr.startPosition.row + 1,
                startCol: rangeExpr.startPosition.column,
              });
        if (binding !== null && binding !== undefined) collection = binding;
      } else if (rangeExpr.type === 'call_expression') {
        const fnNode = rangeExpr.childForFieldName('function');
        if (fnNode !== null) {
          const fnName =
            fnNode.type === 'selector_expression'
              ? fnNode.childForFieldName('field')?.text
              : fnNode.text;
          if (fnName !== undefined) {
            const binding = moduleScope.typeBindings.get(fnName);
            if (binding !== null && binding !== undefined) collection = binding;
          }
        }
      }

      // Range variables are declared for the loop body only, so host their
      // types on the body's scope (#4483): `for _, l := range xs` then shadows
      // a parameter `l` only inside the loop, and the range expression, which
      // the loop's own scope also covers, still reads the outer `l`. The loop
      // and function scopes remain the fallbacks for a loop without a body.
      const fallbackScope = loopScope ?? functionScope ?? moduleScope;
      const types = collection === undefined ? [] : rangeVariableTypes(collection, idents.length);
      const typed = new Set<string>();
      idents.forEach(({ text }, index) => {
        if (text === '_') return;
        // A declaration of the same name in the body's own block
        // (`l := GAddress{}`) owns it only from its end: before that the
        // range variable does, as a parameter does in a function body.
        if (bodyScope !== undefined) yieldToBodyDeclaration(bodyScope, text);
        const type = types[index];
        if (type === undefined || type === null) return;
        const host = bodyScope ?? fallbackScope;
        (host.typeBindings as Map<string, TypeRef>).set(text, {
          ...type,
          declaredAtScope: host.id,
          source: 'annotation',
        });
        typed.add(text);
      });
      hideUntypedRangeVariables(bodyScope, idents, typed);
    }
  }
}

/** The type a range variable takes, or `null` for one with no class (an index). */
type RangeVariableType = { readonly rawName: string; readonly declaredSpelling?: string } | null;

/**
 * The types the variables of a range clause take, by position, when it ranges
 * over a value of type `collection` (#4483). Which variable gets the element
 * depends on the collection: `[key, value]` over a map, `[index, element]`
 * over a slice, an array or a pointer to an array, whose int index has no
 * class, and `[element]` over a channel; neither variable of a string range
 * has a class. A collection whose kind its spelling does not show (a named
 * slice type, say) keeps the old reading: the last variable takes the element.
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
function rangeVariableTypes(collection: TypeRef, arity: number): readonly RangeVariableType[] {
  const element = extractElementType(collection);
  const spelling = firstResultSpelling((collection.declaredSpelling ?? collection.rawName).trim());
  const written = goElementSpelling(spelling);
  const value: RangeVariableType =
    element === null
      ? null
      : written !== undefined &&
          goElementSpelling(written) !== undefined &&
          // `map[string]map[K]V` and `chan map[K]V` collapse to the inner
          // collection's name, so the element's own spelling is read too.
          (normalizeGoTypeName(written) === element || normalizeGoTypeName(spelling) === element)
        ? { rawName: normalizeGoTypeName(written), declaredSpelling: written }
        : { rawName: element };
  const key = goMapTypeParts(spelling)?.key;
  if (key !== undefined) {
    const rawName = normalizeGoTypeName(key);
    return [rawName === key ? { rawName } : { rawName, declaredSpelling: key }, value];
  }
  if (/^\*?\s*\[[^\]]*\]/.test(spelling)) return [null, value];
  if (spelling === 'string') return [null, null];
  if (/^(?:<-\s*)?chan\b/.test(spelling)) return [value];
  return arity >= 2 ? [null, value] : [value];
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
    /^\*?\[[^\]]*\](.+)$/.exec(spelling) ?? /^(?:<-)?chan(?:<-)?\s+(.+)$/.exec(spelling);
  return element?.[1]?.trim();
}

/**
 * The first result of a result list `(T, U)`, split as `normalizeGoReturnType`
 * splits it; any other spelling unchanged.
 */
function firstResultSpelling(spelling: string): string {
  if (!spelling.startsWith('(') || !spelling.includes(',')) return spelling;
  return spelling.slice(1, spelling.indexOf(',')).trim();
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

/**
 * The type fact of the declaration of `name` visible at `at`, walking outward
 * from scope `id`. In a function or block, a declaration is in effect from
 * where it is written: one made before `at` without a type fact
 * (`row := <-ch`, or an untyped range variable listed on a loop body) still
 * shadows every outer declaration, so the walk stops there, and one made only
 * after `at` is skipped. A package-level declaration is in effect throughout
 * the package, so at module scope its position does not matter. In a loop
 * body whose own declaration took the name over from the range variable
 * (`yieldToBodyDeclaration`), the range variable is in effect from the start
 * of the body and the declaration from its end. A function body's short
 * declaration that lists a parameter (`xs, n := f(), 1`) reuses it rather
 * than declaring a local: its claim redirects the name to the function's
 * scope (`collectGoLocalNameClaims`), so the walk skips the body and reads
 * the parameter's declared type there.
 */
function enclosingTypeBinding(
  id: Scope['parent'],
  name: string,
  scopeMap: ReadonlyMap<Scope['id'], Scope>,
  at: { readonly startLine: number; readonly startCol: number },
): TypeRef | undefined {
  for (let scope = id === null ? undefined : scopeMap.get(id); scope !== undefined; ) {
    if (nameClaimsFor(scope, name).some((claim) => claim.redirect === 'enclosing-function')) {
      // The claimed block is the function's body; its parent is the function.
      scope = scope.parent === null ? undefined : scopeMap.get(scope.parent);
      continue;
    }
    const locals = scope.bindings.get(name)?.filter((ref) => ref.origin === 'local') ?? [];
    const declaredBefore = locals.some(
      (ref) =>
        ref.declarationRange === undefined ||
        ref.declarationRange.startLine < at.startLine ||
        (ref.declarationRange.startLine === at.startLine &&
          ref.declarationRange.startCol < at.startCol),
    );
    const declared =
      declaredBefore ||
      (scope.kind === 'Module' && locals.length > 0) ||
      scope.lexicalNames?.has(name) === true ||
      scope.typeBindingTakeovers?.has(name) === true;
    if (locals.length === 0 || declared) {
      const binding = typeBindingAt(scope, name, at);
      if (binding !== undefined) return binding;
      if (declared) return undefined;
    }
    scope = scope.parent === null ? undefined : scopeMap.get(scope.parent);
  }
  return undefined;
}

function nodeRangeKey(node: {
  readonly startPosition: { readonly row: number; readonly column: number };
  readonly endPosition: { readonly row: number; readonly column: number };
}): string {
  return `${node.startPosition.row + 1}:${node.startPosition.column}-${node.endPosition.row + 1}:${node.endPosition.column}`;
}

function extractElementType(binding: TypeRef): string | null {
  const raw = binding.rawName;
  const mapMatch = raw.match(/^map\[[^\]]+\]\s*(.+)$/);
  if (mapMatch) return mapMatch[1].trim();
  if (raw.startsWith('[]')) return raw.slice(2).trim();
  const arrMatch = raw.match(/^\[\d+\](.+)$/);
  if (arrMatch) return arrMatch[1].trim();
  return raw;
}

function findEnclosingFunctionScope(
  node: unknown,
  scopeMap: ReadonlyMap<string, Scope>,
): Scope | null {
  const tsNode = node as {
    readonly parent: unknown;
    readonly type: string;
    readonly startPosition: { readonly row: number; readonly column: number };
  };
  // Walk up the AST to find the enclosing function or method declaration.
  let current: typeof tsNode | null = tsNode;
  while (current !== null) {
    if (current.type === 'function_declaration' || current.type === 'method_declaration') {
      // Match by source position: the scope whose range starts at the
      // same line/column as the tree-sitter node.
      for (const scope of scopeMap.values()) {
        if (
          scope.kind === 'Function' &&
          scope.range.startLine === current.startPosition.row + 1 &&
          scope.range.startCol === current.startPosition.column
        ) {
          return scope;
        }
      }
      break;
    }
    current = (current.parent as typeof tsNode) ?? null;
  }
  return null;
}
