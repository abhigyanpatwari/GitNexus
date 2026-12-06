import type { ParsedFile, Scope, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { getGoParser } from './query.js';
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

      // Identify the value variable (skip the `_` discard if present)
      const idents = left.namedChildren.filter((c) => c.type === 'identifier');
      let valueVar: string | null = null;
      if (idents.length >= 2) {
        valueVar = idents[1].text; // for _, v := range ...
      } else if (idents.length === 1) {
        valueVar = idents[0].text; // for v := range ...
      }

      const bodyNode = rangeNode.childForFieldName('body');
      const bodyScope = bodyNode === null ? undefined : scopeByRange.get(nodeRangeKey(bodyNode));
      if (valueVar === null || valueVar === '_') {
        hideUntypedRangeVariables(bodyScope, idents, undefined);
        continue;
      }

      // Resolve range expression type
      let elementType: string | null = null;
      const functionScope = findEnclosingFunctionScope(rangeNode, scopeMap);
      const loopScope = scopeByRange.get(nodeRangeKey(rangeNode));

      if (rangeExpr.type === 'identifier') {
        // The ranged expression is evaluated outside the loop, so read it from
        // the scopes enclosing the loop, which run up to the function and the
        // module: an outer loop's range variable (`for _, cell := range row`)
        // lives on that loop's scope, and a nearer declaration hides it (#4483).
        const binding =
          loopScope === undefined
            ? (functionScope?.typeBindings.get(rangeExpr.text) ??
              moduleScope.typeBindings.get(rangeExpr.text))
            : enclosingTypeBinding(loopScope.parent, rangeExpr.text, scopeMap, {
                startLine: rangeExpr.startPosition.row + 1,
                startCol: rangeExpr.startPosition.column,
              });
        if (binding !== null && binding !== undefined) {
          elementType = extractElementType(binding);
        }
      } else if (rangeExpr.type === 'call_expression') {
        const fnNode = rangeExpr.childForFieldName('function');
        if (fnNode !== null) {
          const fnName =
            fnNode.type === 'selector_expression'
              ? fnNode.childForFieldName('field')?.text
              : fnNode.text;
          if (fnName !== undefined) {
            const binding = moduleScope.typeBindings.get(fnName);
            if (binding !== null && binding !== undefined) {
              elementType = extractElementType(binding);
            }
          }
        }
      }

      if (elementType !== null && valueVar !== null) {
        // Range variables are scoped to the for statement, so host the binding
        // on its block scope: `for _, l := range xs` then shadows a parameter
        // `l` only inside the loop instead of overwriting it function-wide
        // (#4483). The function scope remains the fallback.
        const targetScope = loopScope ?? functionScope ?? moduleScope;
        const mutable = targetScope.typeBindings as Map<string, TypeRef>;
        mutable.set(valueVar, {
          rawName: elementType,
          declaredAtScope: targetScope.id,
          source: 'annotation',
        });
      }
      hideUntypedRangeVariables(bodyScope, idents, elementType === null ? undefined : valueVar);
    }
  }
}

/**
 * A range variable with no type fact (the key, or a value whose element type
 * is unknown, as in `for _, l := range h.items`) still hides every outer
 * declaration of its name inside the loop (#4483). List it on the loop body
 * as a name bound there without a type, so a lookup in the body stops at it
 * instead of reading a parameter or outer variable of that name. The range
 * expression sits outside the body and still reads the outer one.
 */
function hideUntypedRangeVariables(
  bodyScope: Scope | undefined,
  idents: readonly { readonly text: string }[],
  typedName: string | undefined,
): void {
  if (bodyScope === undefined) return;
  for (const { text } of idents) {
    if (text === '_' || text === typedName || bodyScope.lexicalNames?.has(text) === true) continue;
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
 * the package, so at module scope its position does not matter.
 */
function enclosingTypeBinding(
  id: Scope['parent'],
  name: string,
  scopeMap: ReadonlyMap<Scope['id'], Scope>,
  at: { readonly startLine: number; readonly startCol: number },
): TypeRef | undefined {
  for (let scope = id === null ? undefined : scopeMap.get(id); scope !== undefined; ) {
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
      scope.lexicalNames?.has(name) === true;
    if (locals.length === 0 || declared) {
      const binding = scope.typeBindings.get(name);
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
