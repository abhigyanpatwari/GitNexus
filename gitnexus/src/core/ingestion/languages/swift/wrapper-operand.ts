import { canonicalName } from './identifiers.js';
import { swiftQualifiedBaseTail } from './base-type.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { getSwiftParser } from './query.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

export interface NominalSegment {
  readonly name: string;
  readonly args: readonly NominalType[];
}
export type NominalType = readonly NominalSegment[];
export interface WrapperOperand {
  readonly anchor: SyntaxNode;
  readonly type?: NominalType;
  readonly detail?: string;
  readonly array?: string;
  readonly annotation?: NominalType;
  readonly sort?: readonly string[];
}
const isComment = (node: SyntaxNode | null) =>
  node?.type === 'comment' || node?.type === 'multiline_comment';

export function nominalType(
  node: SyntaxNode | null | undefined,
  depth = 0,
): NominalType | undefined {
  if (node?.type !== 'user_type' || node.hasError || depth > 32) return;
  const segments: NominalSegment[] = [];
  for (const part of node.namedChildren) {
    if (isComment(part)) continue;
    if (part?.type === 'type_identifier') {
      segments.push({ name: canonicalName(part.text), args: [] });
    } else if (part?.type === 'type_arguments' && segments.length) {
      const args = part.namedChildren
        .filter((n) => !isComment(n))
        .map((n) => nominalType(n, depth + 1));
      if (!args.every((t): t is NominalType => t !== undefined)) return;
      segments[segments.length - 1] = { name: segments.at(-1).name, args };
    } else return;
  }
  return segments.length ? segments : undefined;
}

const TYPE_PREFIX = 'typealias WrapperOperand = ';

// In expression position the grammar splits Box<A, B>.self at the comma
// and parses the angle brackets as comparisons. Parse the intact operand
// in a type position, then map its identifier back into the original tree.
function metatype(attr: SyntaxNode): WrapperOperand | undefined {
  const opening = attr.children.find((n) => n?.type === '(');
  const closing = attr.lastChild;
  if (!opening || closing?.type !== ')') return;
  let start = opening.endIndex;
  let end = closing.startIndex;
  let arg = attr.namedChild(1);
  while (arg?.type === 'tuple_expression' && arg.namedChildCount === 1) {
    arg = arg.firstNamedChild;
    if (!arg) break;
    start = arg.startIndex;
    end = arg.endIndex;
  }
  const raw = attr.text.slice(start - attr.startIndex, end - attr.startIndex);
  if (raw.trimStart().startsWith('\\')) return;
  const dot = raw.lastIndexOf('.');
  const invalid = { anchor: arg ?? attr, detail: 'expected a nominal metatype' };
  if (dot < 0 || raw.slice(dot + 1).trim() !== 'self') return invalid;
  const tree = parseSourceSafe(getSwiftParser(), TYPE_PREFIX + raw.slice(0, dot));
  const root = tree.rootNode;
  if (root.hasError || root.namedChildCount !== 1) return invalid;
  const typeNode = root.firstNamedChild?.lastNamedChild;
  const type = nominalType(typeNode);
  const tail = type && typeNode && swiftQualifiedBaseTail(typeNode);
  if (!tail) return invalid;
  const offset = start - TYPE_PREFIX.length;
  return {
    type,
    anchor: attr.descendantForIndex(offset + tail.startIndex, offset + tail.endIndex - 1),
  };
}

function annotationOf(prop: SyntaxNode): SyntaxNode | undefined {
  const annotation = prop.namedChildren.find((n) => n?.type === 'type_annotation');
  if (annotation?.lastChild?.type === '!') return;
  return annotation?.childForFieldName('name') ?? undefined;
}

function annotatedOperand(type: SyntaxNode | null | undefined): WrapperOperand | undefined {
  const path = nominalType(type);
  if (!type || !path) return;
  return { anchor: swiftQualifiedBaseTail(type), type: path };
}

function queryOperand(annotation: SyntaxNode | undefined): WrapperOperand | undefined {
  if (annotation?.type === 'array_type')
    return annotatedOperand(annotation.childForFieldName('name'));
  const container = nominalType(annotation);
  if (container?.at(-1)?.name !== 'Array' || container.at(-1).args.length !== 1) return;
  const element = annotation?.lastNamedChild?.firstNamedChild;
  const operand = annotatedOperand(element);
  return operand && { ...operand, array: container.map((s) => s.name).join('.') };
}

// An empty argument list can contain a zero-width recovery node in the grammar.
function attributeArguments(attr: SyntaxNode): SyntaxNode[] {
  return attr.namedChildren
    .slice(1)
    .filter((node): node is SyntaxNode =>
      Boolean(node && node.startIndex < node.endIndex && !isComment(node)),
    );
}

function querySort(attr: SyntaxNode, operand: WrapperOperand): WrapperOperand {
  const args = attributeArguments(attr);
  if (!args.length) return operand;
  const key = args[1];
  if (
    args.length === 2 &&
    args[0]?.text === 'sort' &&
    key?.type === 'navigation_expression' &&
    key.text.startsWith('\\')
  ) {
    return {
      ...operand,
      sort: key.text
        .slice(1)
        .split('.')
        .map((s) => canonicalName(s.trim())),
    };
  }
  return { ...operand, detail: 'query argument binding not proven' };
}

export function swiftWrapperOperand(
  attr: SyntaxNode,
  prop: SyntaxNode,
  name: string,
): WrapperOperand | undefined {
  const annotation = annotationOf(prop);
  if (prop.childForFieldName('value'))
    return { anchor: attr, detail: 'unsupported wrapped-value initializer' };
  if (name !== 'Query' && name !== 'Environment' && attributeArguments(attr).length > 0) {
    return { anchor: attr, detail: 'object wrapper argument binding not proven' };
  }
  if (name === 'Environment') {
    const operand = metatype(attr);
    if (!operand || !prop.namedChildren.some((n) => n?.type === 'type_annotation')) return operand;
    const annotated = nominalType(annotation);
    return annotated
      ? { ...operand, annotation: annotated }
      : { ...operand, detail: 'incompatible wrapped value type' };
  }
  if (!prop.namedChildren.some((n) => n?.type === 'type_annotation'))
    return { anchor: attr, detail: 'incompatible wrapped value type' };
  const operand = name === 'Query' ? queryOperand(annotation) : annotatedOperand(annotation);
  if (!operand) return { anchor: attr, detail: 'incompatible wrapped value type' };
  return name === 'Query' ? querySort(attr, operand) : operand;
}
