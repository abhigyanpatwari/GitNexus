/**
 * Parse-only TypeScript AST walks for tests and the import boundary lint rules.
 *
 * TypeScript 7.0 does not ship the classic Compiler API (`createSourceFile`).
 * These guards only need syntax, so they parse with `@babel/parser` (already a
 * CLI dependency) rather than spawning the native TypeScript 7 program API.
 */
import { parse, type ParserOptions } from '@babel/parser';
import {
  VISITOR_KEYS,
  isBinaryExpression,
  isIdentifier,
  isNode,
  isStringLiteral,
  isTemplateLiteral,
  type Comment,
  type File,
  type MemberExpression,
  type Node,
  type OptionalMemberExpression,
  type TemplateLiteral,
} from '@babel/types';

export type AstNode = Node & { parent?: AstNode };

export interface ParsedSource {
  ast: File & { parent?: AstNode };
  source: string;
  fileName: string;
}

const PARSE_PLUGINS: NonNullable<ParserOptions['plugins']> = [
  'typescript',
  'decoratorAutoAccessors',
  'decorators',
];

export function forEachChild(node: Node, visit: (child: AstNode) => void): void {
  const keys = VISITOR_KEYS[node.type] ?? [];
  for (const key of keys) {
    const value = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) visit(item);
      }
    } else if (isNode(value)) {
      visit(value);
    }
  }
}

/** Push siblings in reverse so a depth-first walk preserves Babel's visitor order. */
function walk(root: Node, visit: (node: AstNode, parent?: AstNode) => void) {
  const pending: { node: AstNode; parent?: AstNode }[] = [{ node: root }];
  const children: AstNode[] = [];
  for (let frame = pending.pop(); frame; frame = pending.pop()) {
    visit(frame.node, frame.parent);
    forEachChild(frame.node, (child) => children.push(child));
    for (let child = children.pop(); child; child = children.pop()) {
      pending.push({ node: child, parent: frame.node });
    }
  }
}

/** Descendants in source order (does not include `node` itself). */
export function collectDescendants(node: Node): AstNode[] {
  const out: AstNode[] = [];
  walk(node, (child, parent) => {
    if (parent) out.push(child);
  });
  return out;
}

/** Collect names in one pass, optionally selecting a child before checking its kind. */
export function identifierNames(
  nodes: readonly Node[],
  select: (node: Node) => Node | null | undefined = (node) => node,
) {
  const names = new Set<string>();
  for (const node of nodes) {
    const id = select(node);
    if (isIdentifier(id)) names.add(id.name);
  }
  return names;
}

export function staticMemberName(
  node: MemberExpression | OptionalMemberExpression,
): string | undefined {
  return node.computed || node.property.type !== 'Identifier' ? undefined : node.property.name;
}

function templateLiteralText(node: TemplateLiteral): string | undefined {
  if (node.expressions.length > 0) return undefined;
  return node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join('');
}

/** Compile-time string from a literal, template without holes, or `+` chain. */
export function staticStringValue(node: Node | undefined | null): string | undefined {
  if (!node) return undefined;
  const pending = [node];
  const parts: string[] = [];
  for (let part = pending.pop(); part; part = pending.pop()) {
    if (isBinaryExpression(part, { operator: '+' })) {
      pending.push(part.right, part.left);
    } else if (isStringLiteral(part)) {
      parts.push(part.value);
    } else if (isTemplateLiteral(part)) {
      const text = templateLiteralText(part);
      if (text === undefined) return undefined;
      parts.push(text);
    } else {
      return undefined;
    }
  }
  return parts.join('');
}

export function parseTypeScript(
  fileName: string,
  source: string,
  sourceType: ParserOptions['sourceType'] = 'unambiguous',
): ParsedSource {
  const ast = parse(source, {
    sourceFilename: fileName,
    sourceType,
    plugins: /\.[jt]sx$/i.test(fileName) ? [...PARSE_PLUGINS, 'jsx'] : PARSE_PLUGINS,
    errorRecovery: true,
    attachComment: true,
    ranges: true,
  }) as File & { parent?: AstNode };
  walk(ast, (node, parent) => {
    node.parent = parent;
  });
  return { ast, source, fileName };
}

export function nodeStart(node: Node): number {
  return node.start ?? 0;
}

export function nodeEnd(node: Node): number {
  return node.end ?? 0;
}

export function nodeText(source: string, node: Node): string {
  return source.slice(nodeStart(node), nodeEnd(node));
}

let lineAtSource = '';
let lineAtStarts: number[] = [0];

function lineStarts(source: string): number[] {
  if (source === lineAtSource) return lineAtStarts;
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') starts.push(i + 1);
  }
  lineAtSource = source;
  lineAtStarts = starts;
  return starts;
}

export function lineAt(source: string, position: number): number {
  if (position <= 0) return 1;
  const starts = lineStarts(source);
  const pos = Math.min(position, source.length);
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

export interface CommentRange {
  pos: number;
  end: number;
}

function toRange(comment: Comment): CommentRange | undefined {
  if (comment.start == null || comment.end == null) return undefined;
  return { pos: comment.start, end: comment.end };
}

export function leadingCommentRanges(node: Node): CommentRange[] {
  return (node.leadingComments ?? []).map(toRange).filter((range) => range !== undefined);
}

export function trailingCommentRanges(node: Node): CommentRange[] {
  return (node.trailingComments ?? []).map(toRange).filter((range) => range !== undefined);
}
