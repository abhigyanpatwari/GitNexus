import type { SyntaxNode } from './ast-helpers.js';

export type UntypedReturnKind = 'self' | 'declaring-type' | 'super';

export interface UntypedMethodReturnConfig {
  readonly nestedScopeTypes: ReadonlySet<string>;
  readonly returnNodeType: string;
  readonly unwrapReturnExpr: (node: SyntaxNode) => SyntaxNode | null;
  readonly isSelfExpr: (expr: SyntaxNode) => boolean;
  readonly isSelfConstructionExpr?: (expr: SyntaxNode) => boolean;
  readonly isSuperCallExpr: (expr: SyntaxNode) => boolean;
  readonly aliasName?: (expr: SyntaxNode) => string | undefined;
  /** Check for writes, including captured writes inside the initialization prefix. */
  readonly isAliasWritten?: (name: string, initializedThrough: number) => boolean;
  readonly parseSimpleAssignment?: (
    stmt: SyntaxNode,
  ) => { readonly targetName: string; readonly valueNode: SyntaxNode | null } | null;
  readonly extractExhaustiveBranchArms?: (stmt: SyntaxNode) => readonly SyntaxNode[] | null;
  readonly blockTypes?: ReadonlySet<string>;
  readonly allowImplicitLastExpr?: boolean;
  readonly isExpressionBody?: boolean;
}

function classifyExpr(
  expr: SyntaxNode | null,
  config: UntypedMethodReturnConfig,
): UntypedReturnKind | undefined {
  if (!expr) return undefined;
  if (config.isSelfExpr(expr)) return 'self';
  if (config.isSelfConstructionExpr?.(expr)) return 'declaring-type';
  if (config.isSuperCallExpr(expr)) return 'super';
  return undefined;
}

function initialAliases(statements: readonly SyntaxNode[], config: UntypedMethodReturnConfig) {
  const aliases = new Map<string, UntypedReturnKind>();
  const nameOf = config.aliasName;
  let prefix = 0;
  if (!nameOf || !config.parseSimpleAssignment) return { aliases, prefix };
  for (const statement of statements) {
    const assignment = config.parseSimpleAssignment(statement);
    if (!assignment) break;
    const value = assignment.valueNode;
    const kind = value && (classifyExpr(value, config) ?? aliases.get(nameOf(value) ?? ''));
    if (kind) aliases.set(assignment.targetName, kind);
    else aliases.delete(assignment.targetName);
    prefix++;
  }
  return { aliases, prefix };
}

/** Keep read-only aliases when the provider can distinguish reads from writes. */
function returnAliases(
  statements: readonly SyntaxNode[],
  expressions: readonly (SyntaxNode | null)[],
  config: UntypedMethodReturnConfig,
): Map<string, UntypedReturnKind> {
  const { aliases, prefix } = initialAliases(statements, config);
  if (!aliases.size) return aliases;
  if (config.isAliasWritten) {
    const initializedThrough = statements[prefix - 1].endIndex;
    for (const name of aliases.keys()) {
      if (config.isAliasWritten(name, initializedThrough)) aliases.delete(name);
    }
    return aliases;
  }
  // Other providers can only prove an alias used exclusively by direct returns.
  const returns = new Set(expressions.map((expr) => expr?.id));
  const pending = statements.slice(prefix);
  for (let node = pending.pop(); node; node = pending.pop()) {
    const name = config.aliasName?.(node);
    if (name && !returns.has(node.id)) aliases.delete(name);
    pending.push(...node.namedChildren);
  }
  return aliases;
}

function lastStatement(node: SyntaxNode): SyntaxNode | undefined {
  let last = node.lastNamedChild;
  while (last?.isExtra) last = last.previousNamedSibling;
  return last ?? undefined;
}

function endsWithGuaranteedReturn(stmt: SyntaxNode, config: UntypedMethodReturnConfig): boolean {
  if (stmt.type === config.returnNodeType) return true;
  if (config.blockTypes?.has(stmt.type)) {
    const last = lastStatement(stmt);
    return last !== undefined && endsWithGuaranteedReturn(last, config);
  }
  const arms = config.extractExhaustiveBranchArms?.(stmt);
  return !!arms?.length && arms.every((arm) => endsWithGuaranteedReturn(arm, config));
}

function* returnExpressions(
  body: SyntaxNode,
  config: UntypedMethodReturnConfig,
): Generator<SyntaxNode | null> {
  const pending = [...body.namedChildren];
  for (let child = pending.pop(); child; child = pending.pop()) {
    if (config.nestedScopeTypes.has(child.type)) continue;
    if (child.type === config.returnNodeType) yield config.unwrapReturnExpr(child);
    else pending.push(...child.namedChildren);
  }
}

/** All exits must agree. Each provider supplies its syntax and callable boundaries. */
export function classifyUntypedMethodReturn(
  body: SyntaxNode | null,
  config: UntypedMethodReturnConfig,
): UntypedReturnKind | undefined {
  if (!body) return undefined;
  if (config.isExpressionBody) return classifyExpr(body, config);
  const statements = body.namedChildren.filter((child) => !child.isExtra);
  const last = statements.at(-1);
  if (!last || (!config.allowImplicitLastExpr && !endsWithGuaranteedReturn(last, config))) {
    return undefined;
  }
  const expressions = [...returnExpressions(body, config)];
  if (config.allowImplicitLastExpr && last.type !== config.returnNodeType) expressions.push(last);
  const aliases = returnAliases(statements, expressions, config);
  const kinds = new Set(
    expressions.map((expr) => {
      const name = expr && config.aliasName?.(expr);
      return (name ? aliases.get(name) : undefined) ?? classifyExpr(expr, config);
    }),
  );
  return kinds.size === 1 ? kinds.values().next().value : undefined;
}
