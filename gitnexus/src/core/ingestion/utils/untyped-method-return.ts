/**
 * Language-neutral body classifier for untyped methods.
 *
 * When a subclass overrides a method without a declared return type, an
 * ancestor walk that skips untyped overrides can fall through to the base
 * method's return type (including `Self` / receiver-relative types) even when
 * the override returns a completely unrelated object. Conversely, stopping at
 * every untyped override would drop valid edges when the override returns
 * `self`/`this` or delegates to `super().method()`.
 *
 * This helper classifies a method body into `'self'`, `'super'`, or
 * `undefined` using per-language syntax predicates, without descending into
 * nested callables or classes.
 */

import type { SyntaxNode } from './ast-helpers.js';

export type UntypedReturnKind = 'self' | 'super';

export interface UntypedMethodReturnConfig {
  /** Node types for nested callables/classes whose `return`s belong to them. */
  readonly nestedScopeTypes: ReadonlySet<string>;
  /** Tree-sitter node type for explicit `return` statements. */
  readonly returnNodeType: string;
  /** Extract the returned expression from a `return` node, or `null` for bare `return`. */
  readonly unwrapReturnExpr: (returnNode: SyntaxNode) => SyntaxNode | null;
  /** True when the expression directly evaluates to the receiver (`self`/`this`/`$this`). */
  readonly isSelfExpr: (expr: SyntaxNode) => boolean;
  /** True when the expression directly delegates to the overridden base method. */
  readonly isSuperCallExpr: (expr: SyntaxNode) => boolean;
  /** Node types for comments (ignored when finding the last statement). */
  readonly commentTypes?: ReadonlySet<string>;
  /**
   * When true (Ruby), the last non-`return` expression in `bodyNode` is an
   * implicit return value and is classified alongside any explicit `return`s.
   */
  readonly allowImplicitLastExpr?: boolean;
  /**
   * When true (Dart `=> expr;`), `bodyNode` itself is a single expression
   * rather than a statement block.
   */
  readonly isExpressionBody?: boolean;
}

const DEFAULT_COMMENT_TYPES = new Set(['comment', 'line_comment', 'block_comment']);

function classifyExpr(
  expr: SyntaxNode | null,
  config: UntypedMethodReturnConfig,
): UntypedReturnKind | undefined {
  if (expr === null) return undefined;
  if (config.isSelfExpr(expr)) return 'self';
  if (config.isSuperCallExpr(expr)) return 'super';
  return undefined;
}

function lastNonCommentChild(
  node: SyntaxNode,
  commentTypes: ReadonlySet<string>,
): SyntaxNode | null {
  for (let i = node.namedChildCount - 1; i >= 0; i--) {
    const child = node.namedChild(i);
    if (child !== null && !commentTypes.has(child.type)) return child;
  }
  return null;
}

/**
 * Classify an untyped method body as `'self'`, `'super'`, or `undefined`.
 * Returns `undefined` if any return path is unknown, bare `return`, mixed, or
 * if the method has no return expression.
 */
export function classifyUntypedMethodReturn(
  bodyNode: SyntaxNode | null,
  config: UntypedMethodReturnConfig,
): UntypedReturnKind | undefined {
  if (bodyNode === null) return undefined;

  if (config.isExpressionBody) {
    return classifyExpr(bodyNode, config);
  }

  const commentTypes = config.commentTypes ?? DEFAULT_COMMENT_TYPES;
  let observed: UntypedReturnKind | undefined;
  let aborted = false;

  const record = (expr: SyntaxNode | null): void => {
    const kind = classifyExpr(expr, config);
    if (kind === undefined) {
      aborted = true;
      return;
    }
    if (observed !== undefined && observed !== kind) {
      aborted = true;
      return;
    }
    observed = kind;
  };

  const walk = (node: SyntaxNode): void => {
    if (aborted) return;
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child === null || aborted) continue;
      if (config.nestedScopeTypes.has(child.type)) continue;
      if (child.type === config.returnNodeType) {
        record(config.unwrapReturnExpr(child));
        continue;
      }
      walk(child);
    }
  };

  walk(bodyNode);
  if (aborted) return undefined;

  const lastStmt = lastNonCommentChild(bodyNode, commentTypes);
  if (config.allowImplicitLastExpr) {
    if (lastStmt === null) return undefined;
    if (lastStmt.type !== config.returnNodeType) {
      record(lastStmt);
      if (aborted) return undefined;
    }
    return observed;
  }

  // For block-bodied languages with explicit returns, require at least one
  // return AND ensure the body does not silently fall off the end (e.g.
  // `if cond: return self` with no trailing `return`).
  if (observed === undefined) return undefined;
  if (lastStmt === null) return undefined;
  if (lastStmt.type !== config.returnNodeType) {
    // Allow `if ... else ...` when every branch ends in a return (already
    // checked above that no non-matching return exists, just ensure no bare
    // fallthrough after an un-elsed `if`).
    if (!endsWithGuaranteedReturn(lastStmt, config.returnNodeType, commentTypes)) {
      return undefined;
    }
  }
  return observed;
}

function endsWithGuaranteedReturn(
  stmt: SyntaxNode,
  returnNodeType: string,
  commentTypes: ReadonlySet<string>,
): boolean {
  if (stmt.type === returnNodeType) return true;
  if (stmt.type === 'if_statement') {
    const consequence = stmt.childForFieldName('consequence');
    const alternative = stmt.childForFieldName('alternative');
    if (consequence === null || alternative === null) return false;
    const lastCons = lastNonCommentChild(consequence, commentTypes);
    const lastAlt = lastNonCommentChild(alternative, commentTypes);
    return (
      lastCons !== null &&
      lastAlt !== null &&
      endsWithGuaranteedReturn(lastCons, returnNodeType, commentTypes) &&
      endsWithGuaranteedReturn(lastAlt, returnNodeType, commentTypes)
    );
  }
  return false;
}
