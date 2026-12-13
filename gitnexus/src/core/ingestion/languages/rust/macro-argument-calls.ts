import type { Capture, LookupPurpose, NameClaim } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { getRustParser } from './query.js';

import { canonicalRustIdent, rustVisibilityTokens } from './visibility.js';

export function parseMacroSource(text: string): SyntaxNode {
  return parseSourceSafe(getRustParser(), text, undefined, {
    bufferSize: getTreeSitterBufferSize(text),
  }).rootNode;
}

export interface RustMacroInput {
  readonly path: string;
  readonly tokens: string;
  readonly origin: { readonly row: number; readonly column: number };
  /** The offset of each comma that is a direct child of the token tree, in string indices. One
   * inside a nested delimiter belongs to a token tree of its own and is not listed. */
  readonly commas?: readonly number[];
  /** The offset of each `if` that is a direct child of the token tree (the guard of `matches!`). */
  readonly guards?: readonly number[];
}

/** Only resolved source calls inside the argument tokens belong to the enclosing statement.
 * A closure or async block among the tokens is not entered when evaluation builds its value
 * (`isEvaluatedIn`), so no call inside its body resolves at a position in this range. */
export function macroArgumentRange(node: SyntaxNode) {
  if (node.type !== 'macro_invocation') return;
  const tokens = node.namedChildren.find((child) => child.type === 'token_tree');
  if (tokens)
    return [
      tokens.startPosition.row + 1,
      tokens.startPosition.column,
      tokens.endPosition.row + 1,
      tokens.endPosition.column,
    ] as const;
}

/** The path an invocation names, as written. */
export const rustMacroPath = (invocation: SyntaxNode): string | undefined => {
  const macro = invocation.childForFieldName('macro');
  return macro ? rustVisibilityTokens(macro) : undefined;
};

/** The block an invocation is a statement of (`m!(..);`, `m! { .. }` with or without a `;`). Such a
 * statement can expand to items, which are in scope in the whole block. A trailing `m!(..)` without
 * `;`, a `let` initializer and an argument are expression positions, where rustc accepts no item. */
export function rustStatementBlock(invocation: SyntaxNode): SyntaxNode | undefined {
  const parent = invocation.parent;
  if (parent?.type === 'expression_statement')
    return parent.parent?.type === 'block' ? parent.parent : undefined;
  const braced =
    invocation.namedChildren.find((child) => child.type === 'token_tree')?.text[0] === '{';
  return parent?.type === 'block' && braced ? parent : undefined;
}

/** Keep source coordinates across worker and parse-cache boundaries. */
export function rustMacroInput(
  invocation: SyntaxNode,
  template = false,
): RustMacroInput | undefined {
  const macro = invocation.childForFieldName('macro');
  const tokens = invocation.namedChildren.find((child) => child.type === 'token_tree');
  if (
    !macro ||
    !tokens ||
    (!template && !tokens.namedChildren.some((child) => child.type === 'token_tree'))
  )
    return;
  const commas = tokens.children
    .filter((child) => child.type === ',')
    .map((comma) => comma.startIndex - tokens.startIndex);
  const guards = tokens.children
    .filter((child) => child.type === 'if')
    .map((guard) => guard.startIndex - tokens.startIndex);
  return {
    path: rustVisibilityTokens(macro),
    tokens: tokens.text,
    origin: tokens.startPosition,
    ...(commas.length > 0 && { commas }),
    ...(guards.length > 0 && { guards }),
  };
}

/** How a macro's tokens are read as expressions: `list` is every comma-separated expression, `array`
 * the same with the array repeat syntax (`[x; n]`), `first` only the expression before the first
 * comma that follows a complete expression (the rest is a pattern and a guard), `operands` the
 * expressions of the operands of an `asm!` (`in(reg) e`, `inout(reg) a => b`, `out(reg) place`,
 * `const e`), where templates, directions, names and options are no expression. */
export type RustArgumentForm = 'list' | 'array' | 'first' | 'operands';

/** Parentheses give comma-separated fragments expression grammar, regardless
 * of the invocation delimiter. */
function parseArguments(content: string, array: boolean): SyntaxNode | undefined {
  const source = array ? '[' + content + '];' : '(' + content + ');';
  const root = parseMacroSource(source);
  if (!root.hasError) return root.firstNamedChild?.firstNamedChild ?? undefined;
}

/** The first expression of the tokens and the comma that ends it. A comma between the generic
 * arguments of a turbofish or a qualified path, or between closure parameters, is a direct child of
 * the token tree too; the text before it is no expression. */
function firstExpression(input: RustMacroInput): { list: SyntaxNode; comma: number } | undefined {
  for (const comma of input.commas ?? []) {
    const list = parseArguments(input.tokens.slice(1, comma), false);
    if (list) return { list, comma };
  }
}

/** Parse only after the registry and the matched arm establish an evaluation contract. */
export function rustArgumentList(
  input: RustMacroInput,
  form: RustArgumentForm = 'list',
): SyntaxNode | undefined {
  if (form === 'first') return firstExpression(input)?.list;
  if (form === 'operands') return operandExpressions(input);
  return parseArguments(input.tokens.slice(1, -1), form === 'array');
}

const OPERAND_DIRECTIONS = new Set(['in', 'out', 'lateout', 'inout', 'inlateout']);

/** The ranges (offsets in the tokens) of the expressions of the operands of an `asm!`-like macro,
 * read from the token tree's own children: a group between direct commas holds an operand unless it
 * starts with a template string, a `sym` path or the options of the macro. */
function operandRanges(tokens: SyntaxNode): [number, number][] {
  const ranges: [number, number][] = [];
  const children = tokens.children.slice(1, -1);
  const origin = tokens.startIndex;
  let group: SyntaxNode[] = [];
  const flush = () => {
    ranges.push(...operandOf(group, origin));
    group = [];
  };
  for (const child of children) {
    if (child.type === ',') flush();
    else group.push(child);
  }
  flush();
  return ranges;
}

function operandOf(group: SyntaxNode[], origin: number): [number, number][] {
  let rest = group;
  if (rest[1]?.type === '=') rest = rest.slice(2); // a named operand: `name = in(reg) e`
  const [head, class_] = rest;
  // A label operand evaluates a block. Keep its braces when reparsing the expression.
  if (head?.type === 'const' || (head?.text === 'label' && class_?.firstChild?.type === '{'))
    rest = rest.slice(1);
  else if (head && OPERAND_DIRECTIONS.has(head.text) && class_?.type === 'token_tree')
    rest = rest.slice(2);
  else return [];
  const arrow = rest.findIndex((child) => child.type === '=>');
  const parts = arrow < 0 ? [rest] : [rest.slice(0, arrow), rest.slice(arrow + 1)];
  return parts.flatMap((part): [number, number][] => {
    const last = part.at(-1);
    return last ? [[part[0].startIndex - origin, last.endIndex - origin]] : [];
  });
}

/** The expressions of an asm-like macro, in the place they are written: everything else is blanks
 * and a comma stands between two expressions. */
function operandExpressions(input: RustMacroInput): SyntaxNode | undefined {
  const root = parseMacroSource('m!' + input.tokens + ';');
  const tokens = root.descendantsOfType('token_tree')[0];
  if (root.hasError || !tokens) return undefined;
  const ranges = operandRanges(tokens);
  const text = Array.from(blank(input.tokens));
  ranges.forEach(([start, end], i) => {
    for (let at = start; at < end; at++) text[at] = input.tokens[at];
    if (i > 0) text[start - 1] = ',';
  });
  text[0] = '(';
  text[text.length - 1] = ')';
  const parsed = parseMacroSource(text.join('') + ';');
  return parsed.hasError ? undefined : (parsed.firstNamedChild?.firstNamedChild ?? undefined);
}

const blank = (text: string): string => text.replaceAll(/[^\n]/g, ' ');

/** Whether an identifier of a pattern binds a value: not a segment of a path, and not the name of a
 * tuple struct or struct it matches. A lone identifier may be a constant or a unit struct as well;
 * the syntax cannot tell, so it counts as a binding (the guard's calls to that name are left out). */
function bindsValue(identifier: SyntaxNode): boolean {
  const parent = identifier.parent;
  if (parent === null || parent.type === 'scoped_identifier') return false;
  if (parent.type === 'macro_invocation')
    return parent.childForFieldName('macro')?.id !== identifier.id;
  return parent.childForFieldName('type')?.id !== identifier.id;
}

const BINDING_NODES = ['identifier', 'shorthand_field_identifier'];

/** The names a pattern binds, read from the pattern's own syntax tree; undefined when the text is no
 * pattern. */
function patternBindings(pattern: string): ReadonlySet<string> | undefined {
  const root = parseMacroSource('fn f() { match () { ' + pattern + ' => () } }');
  const matched = root.hasError ? undefined : root.descendantsOfType('match_pattern')[0];
  if (!matched) return undefined;
  return new Set(
    matched
      .descendantsOfType(BINDING_NODES)
      .filter(bindsValue)
      .map((identifier) => canonicalRustIdent(identifier.text)),
  );
}

/** The guard of a `matches!` (`pattern if guard`) as an expression whose text keeps its place in the
 * tokens, and the names the pattern binds, which the guard may call. */
export function rustMatchesGuard(
  input: RustMacroInput,
): { expression: SyntaxNode; bindings: ReadonlySet<string> } | undefined {
  const first = firstExpression(input);
  const at = input.guards?.find((guard) => guard > (first?.comma ?? Infinity));
  if (!first || at === undefined) return;
  // Parentheses parse a single guard as an expression, or as a one-element tuple
  // when the invocation has a trailing comma. Commas within the guard belong to Rust.
  const guard = input.tokens.slice(at + 2, -1);
  const root = parseMacroSource(blank(input.tokens.slice(0, at + 1)) + '(' + guard + ');');
  const enclosed = root.firstNamedChild?.firstNamedChild?.namedChildren.filter(
    (child) => !child.type.endsWith('_comment'),
  );
  const expression = !root.hasError && enclosed?.length === 1 ? enclosed[0] : undefined;
  const bindings = patternBindings(input.tokens.slice(first.comma + 1, at));
  if (!expression || !bindings) return;
  return { expression, bindings };
}

/** Nearest declaration first, including successive lets in one block. */
function* activeRustClaims(
  node: SyntaxNode,
  claims: ReadonlyMap<number, readonly NameClaim[]>,
): Generator<NameClaim> {
  const position = node.startPosition;
  for (let scope: SyntaxNode | null = node; scope; scope = scope.parent) {
    const local = claims.get(scope.id);
    if (!local) continue;
    for (let i = local.length - 1; i >= 0; i--) {
      const claim = local[i];
      const after = claim.availableFrom;
      if (
        !after ||
        after.startLine < position.row + 1 ||
        (after.startLine === position.row + 1 && after.startCol <= position.column)
      )
        yield claim;
    }
  }
}

/** A local value can hide a call to Foo() without hiding Foo::make().
 * Keep the namespaces distinct across separately parsed nested arguments. */
export type RustMacroBindings = Readonly<Record<LookupPurpose, ReadonlySet<string>>>;

export function rustBoundAt(
  node: SyntaxNode,
  claims: ReadonlyMap<number, readonly NameClaim[]>,
  inherited: RustMacroBindings,
): RustMacroBindings {
  if (!claims.size) return inherited;
  const names = { value: new Set(inherited.value), type: new Set(inherited.type) };
  for (const claim of activeRustClaims(node, claims)) {
    const name = canonicalRustIdent(claim.name);
    if (claim.purpose !== 'type') names.value.add(name);
    if (claim.purpose !== 'value') names.type.add(name);
  }
  return names;
}

/** A bare let initialized by a call keeps the selected return type. A
 * pattern, annotation or closure parameter needs its own type evidence. */
export function rustLocalInitializer(
  receiver: SyntaxNode,
  claims: ReadonlyMap<number, readonly NameClaim[]>,
): SyntaxNode | undefined {
  if (receiver.type !== 'identifier') return undefined;
  const name = canonicalRustIdent(receiver.text);
  for (const claim of activeRustClaims(receiver, claims)) {
    if (claim.purpose === 'type' || canonicalRustIdent(claim.name) !== name) continue;
    const { startLine, startCol, endLine, endCol } = claim.range;
    const declaration = receiver.tree.rootNode.namedDescendantForPosition(
      { row: startLine - 1, column: startCol },
      { row: endLine - 1, column: endCol },
    );
    if (declaration.type !== 'let_declaration' || declaration.childForFieldName('type'))
      return undefined;
    if (declaration.childForFieldName('pattern')?.type !== 'identifier') return undefined;
    const value = declaration.childForFieldName('value');
    return value?.type === 'call_expression' ? value : undefined;
  }
  return undefined;
}

// The expressions a destructuring assignment target is written with (`(a, Point(b, ..)) = v`).
const TARGET_PARTS = new Set([
  'tuple_expression',
  'array_expression',
  'parenthesized_expression',
  'call_expression',
  'arguments',
  'struct_expression',
  'field_initializer_list',
  'field_initializer',
  'base_field_initializer',
]);

/** Whether `node` is written where a pattern stands: in the target of an assignment, the only
 * place the expression grammar takes `_` and a rest `..` for what they are in a pattern. */
function inAssignmentTarget(node: SyntaxNode): boolean {
  let child = node;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'assignment_expression')
      return parent.childForFieldName('left')?.id === child.id;
    if (!TARGET_PARTS.has(parent.type)) return false;
    child = parent;
  }
  return false;
}

/** A call written as a pattern. `_` is no expression, so a call with one in its arguments is
 * evidence of a pattern; `..` is the full range, a valid argument, and rests only in a target. */
export function isRustPatternCall(call: SyntaxNode): boolean {
  const args = call.childForFieldName('arguments');
  const method = call.childForFieldName('function')?.type === 'field_expression';
  if (args?.namedChildren.some((arg) => arg.text === '_')) return true;
  return (
    !method &&
    args?.namedChildren.some((arg) => arg.text === '..') === true &&
    inAssignmentTarget(call)
  );
}

/** The root of `item.owner.save()` is a value, but the root of
 * `Build::new().save()` is a type or module path. */
export function rustReceiverRoot(receiver: SyntaxNode): { name: string; purpose: LookupPurpose } {
  let node = receiver;
  let purpose: LookupPurpose = 'value';
  while (node.firstNamedChild !== null) {
    if (node.type === 'scoped_identifier' || node.type === 'scoped_type_identifier')
      purpose = 'type';
    node = node.firstNamedChild;
  }
  return {
    name: canonicalRustIdent(node.text),
    purpose: node.type === 'type_identifier' ? 'type' : purpose,
  };
}

/** Move a capture from parsed-argument coordinates back to the invocation's. */
export function offsetRustCapture(
  capture: Capture,
  { row, column }: RustMacroInput['origin'],
): Capture {
  const { startLine, startCol, endLine, endCol } = capture.range;
  return {
    ...capture,
    range: {
      startLine: startLine + row,
      startCol: startLine === 1 ? startCol + column : startCol,
      endLine: endLine + row,
      endCol: endLine === 1 ? endCol + column : endCol,
    },
  };
}
