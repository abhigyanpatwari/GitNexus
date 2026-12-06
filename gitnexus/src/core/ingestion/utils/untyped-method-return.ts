/**
 * Language-neutral body classifier for untyped methods.
 *
 * When a subclass overrides a method without a declared return type, an
 * ancestor walk that skips untyped overrides can fall through to the base
 * method's return type (including `Self` / receiver-relative types) even when
 * the override returns a completely unrelated object. Conversely, stopping at
 * every untyped override would drop valid edges when the override returns the
 * receiver, constructs the enclosing class, or delegates to the overridden base
 * method.
 *
 * This helper classifies a method body into `'self'`, `'super'`, or
 * `undefined` using per-language syntax predicates supplied by the caller.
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
  /** True when the expression directly constructs the enclosing class. */
  readonly isSelfConstructionExpr?: (expr: SyntaxNode) => boolean;
  /** True when the expression directly delegates to the overridden base method. */
  readonly isSuperCallExpr: (expr: SyntaxNode) => boolean;
  /**
   * Optional assignment extractor for tracking simple local aliases and
   * receiver rebinds (e.g. `same = self` vs `self = Other()`).
   * Returns `{ targetName, valueNode }` when `stmt` is a simple identifier
   * assignment, or `null` otherwise.
   */
  readonly parseSimpleAssignment?: (
    stmt: SyntaxNode,
  ) => { readonly targetName: string; readonly valueNode: SyntaxNode | null } | null;
  /** Receiver identifier name if it can be rebound/aliased (e.g. `'self'` or `'$this'`). */
  readonly receiverName?: string;
  /**
   * Optional branch-arm extractor for conditional statements. Given a
   * statement node that is not a `return`, returns its branch body nodes when
   * every arm is present (so a missing `else` returns `null`).
   */
  readonly extractExhaustiveBranchArms?: (stmt: SyntaxNode) => readonly SyntaxNode[] | null;
  /** Node types for comments (ignored when finding the last statement). */
  readonly commentTypes?: ReadonlySet<string>;
  /**
   * When true, the last non-`return` expression in `bodyNode` is an implicit
   * return value and is classified alongside any explicit `return`s.
   */
  readonly allowImplicitLastExpr?: boolean;
  /**
   * When true, `bodyNode` itself is a single expression rather than a
   * statement block.
   */
  readonly isExpressionBody?: boolean;
}

const DEFAULT_COMMENT_TYPES = new Set(['comment', 'line_comment', 'block_comment']);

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

function collectTopLevelSelfAliases(
  bodyNode: SyntaxNode,
  config: UntypedMethodReturnConfig,
): { aliases: Set<string>; receiverRebound: boolean } {
  const aliases = new Set<string>();
  let receiverRebound = false;
  if (config.receiverName !== undefined) aliases.add(config.receiverName);

  const parseAssign = config.parseSimpleAssignment;
  if (parseAssign === undefined) return { aliases, receiverRebound };

  for (let i = 0; i < bodyNode.namedChildCount; i++) {
    const stmt = bodyNode.namedChild(i);
    if (stmt === null) continue;
    const assign = parseAssign(stmt);
    if (assign === null) continue;
    const isSelfValue =
      assign.valueNode !== null &&
      (config.isSelfExpr(assign.valueNode) ||
        (assign.valueNode.type === 'identifier' && aliases.has(assign.valueNode.text)));
    if (config.receiverName !== undefined && assign.targetName === config.receiverName) {
      if (!isSelfValue) {
        aliases.delete(config.receiverName);
        receiverRebound = true;
      }
      continue;
    }
    if (isSelfValue) {
      aliases.add(assign.targetName);
    } else {
      aliases.delete(assign.targetName);
    }
  }
  const markRebinds = (node: SyntaxNode): void => {
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child === null || config.nestedScopeTypes.has(child.type)) continue;
      const assign = parseAssign(child);
      if (assign !== null) {
        const isSelfValue =
          assign.valueNode !== null &&
          (config.isSelfExpr(assign.valueNode) ||
            (assign.valueNode.type === 'identifier' && aliases.has(assign.valueNode.text)));
        if (!isSelfValue) {
          if (config.receiverName !== undefined && assign.targetName === config.receiverName) {
            aliases.delete(config.receiverName);
            receiverRebound = true;
          } else {
            aliases.delete(assign.targetName);
          }
        }
      }
      markRebinds(child);
    }
  };
  markRebinds(bodyNode);
  return { aliases, receiverRebound };
}

function classifyExpr(
  expr: SyntaxNode | null,
  config: UntypedMethodReturnConfig,
  aliases: ReadonlySet<string>,
  receiverRebound: boolean,
): UntypedReturnKind | undefined {
  if (expr === null) return undefined;
  if (!receiverRebound && config.isSelfExpr(expr)) return 'self';
  if (expr.type === 'identifier' && aliases.has(expr.text)) return 'self';
  if (config.isSelfConstructionExpr?.(expr)) return 'self';
  if (config.isSuperCallExpr(expr)) return 'super';
  return undefined;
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

  const emptyAliases = new Set<string>();
  if (config.isExpressionBody) {
    return classifyExpr(bodyNode, config, emptyAliases, false);
  }

  const commentTypes = config.commentTypes ?? DEFAULT_COMMENT_TYPES;
  const { aliases, receiverRebound } = collectTopLevelSelfAliases(bodyNode, config);

  let observed: UntypedReturnKind | undefined;
  let aborted = false;

  const record = (expr: SyntaxNode | null): void => {
    const kind = classifyExpr(expr, config, aliases, receiverRebound);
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
  // return AND ensure the body does not silently fall off the end.
  if (observed === undefined || lastStmt === null) return undefined;
  if (!endsWithGuaranteedReturn(lastStmt, config, commentTypes)) {
    return undefined;
  }
  return observed;
}

function endsWithGuaranteedReturn(
  stmt: SyntaxNode,
  config: UntypedMethodReturnConfig,
  commentTypes: ReadonlySet<string>,
): boolean {
  if (stmt.type === config.returnNodeType) return true;
  const arms = config.extractExhaustiveBranchArms?.(stmt);
  if (arms === null || arms === undefined || arms.length === 0) return false;
  return arms.every((arm) => {
    if (arm.type === config.returnNodeType) return true;
    const last = lastNonCommentChild(arm, commentTypes);
    return last !== null && endsWithGuaranteedReturn(last, config, commentTypes);
  });
}
