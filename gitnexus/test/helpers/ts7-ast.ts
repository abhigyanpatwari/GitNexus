/**
 * TypeScript 7 AST + Checker surface for test-only walks that need types.
 *
 * TypeScript 7.0 dropped the classic Compiler API (`createProgram` /
 * `getTypeChecker`). The native `typescript/sync` client exposes the
 * same Checker methods against the Go compiler, and `typescript/ast`
 * is the matching syntax tree.
 */
export { SyntaxKind } from 'typescript/ast';
export type {
  CallExpression,
  Expression,
  Node,
  PropertyAccessExpression,
  SourceFile,
  StringLiteral,
} from 'typescript/ast';
export {
  isArrayLiteralExpression,
  isArrowFunction,
  isAsExpression,
  isBinaryExpression,
  isCallExpression,
  isCaseClause,
  isConstructorDeclaration,
  isFunctionDeclaration,
  isFunctionExpression,
  isGetAccessorDeclaration,
  isIdentifier,
  isIfStatement,
  isMethodDeclaration,
  isNewExpression,
  isPostfixUnaryExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isSetAccessorDeclaration,
  isStringLiteral,
  isStringLiteralLikeNode as isStringLiteralLike,
  isSwitchStatement,
  isVariableDeclaration,
} from 'typescript/ast/is';
export { API, type Checker, type Program } from 'typescript/sync';

import type { Node } from 'typescript/ast';

export function forEachChild(node: Node, visitor: (child: Node) => void): void {
  node.forEachChild(visitor);
}
