import type { ParsedFile, Scope, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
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
    const loopScopes = new Map(
      parsed.scopes.filter((s) => s.kind === 'Block').map((s) => [rangeKey(s.range), s]),
    );

    for (const rangeNode of tree.rootNode.descendantsOfType('for_statement')) {
      const rangeClause = rangeNode.namedChildren.find((c) => c.type === 'range_clause');
      if (rangeClause === undefined) continue;

      const left = rangeClause.namedChildren.find((c) => c.type === 'expression_list');
      if (left === undefined) continue;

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

      if (valueVar === null || valueVar === '_') continue;

      // Resolve range expression type
      let elementType: string | null = null;
      const functionScope = findEnclosingFunctionScope(rangeNode, scopeMap);

      const loopScope = loopScopes.get(scopeRangeKey(rangeNode));
      if (rangeExpr.type === 'identifier') {
        // An enclosing range variable is bound on its own loop scope.
        const binding =
          nearestTypeBinding(loopScope, rangeExpr.text, scopeMap) ??
          functionScope?.typeBindings.get(rangeExpr.text) ??
          moduleScope.typeBindings.get(rangeExpr.text);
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
        // `:=` binds the variable in the loop. For assignment and missing loop
        // scopes, keep recording the inferred type on the enclosing function or module.
        const targetScope = rangeTargetScope(rangeClause, loopScope, functionScope, moduleScope);
        const mutable = targetScope.typeBindings as Map<string, TypeRef>;
        mutable.set(valueVar, {
          rawName: elementType,
          declaredAtScope: targetScope.id,
          source: 'annotation',
        });
      }
    }
  }
}

function rangeTargetScope(
  rangeClause: SyntaxNode,
  loop: Scope | undefined,
  fn: Scope | undefined | null,
  moduleScope: Scope,
): Scope {
  if (loop && rangeClause.children.some((c) => c.type === ':=')) return loop;
  return fn ?? moduleScope;
}

/** The closest type binding of a name, searching outward from a scope. A loop scope
 * binds its own variable after its range expression was evaluated, so the
 * expression's name is looked up from the enclosing scope. */
function nearestTypeBinding(
  loop: Scope | undefined,
  name: string,
  scopes: ReadonlyMap<string, Scope>,
): TypeRef | undefined {
  let scope = loop?.parent ? scopes.get(loop.parent) : undefined;
  while (scope) {
    const binding = scope.typeBindings.get(name);
    if (binding) return binding;
    scope = scope.parent ? scopes.get(scope.parent) : undefined;
  }
}

function rangeKey(range: Scope['range']): string {
  return `${range.startLine}:${range.startCol}:${range.endLine}:${range.endCol}`;
}

/** The scope of a node has the node's own range, which tree-sitter counts from row 0. */
function scopeRangeKey(node: {
  readonly startPosition: { readonly row: number; readonly column: number };
  readonly endPosition: { readonly row: number; readonly column: number };
}): string {
  return rangeKey({
    startLine: node.startPosition.row + 1,
    startCol: node.startPosition.column,
    endLine: node.endPosition.row + 1,
    endCol: node.endPosition.column,
  });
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
