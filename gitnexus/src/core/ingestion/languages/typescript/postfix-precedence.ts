import type Parser from 'tree-sitter';
import { jsCachedTreeMatchesGrammar } from '../javascript/grammar.js';
import type { Change } from './syntax-recovery.js';

/** A prefix operator or a preceding binary operator applies to the result of
 * the generic call. Parenthesized callees already have an explicit boundary. */
function genericCallHead(node: Parser.SyntaxNode) {
  let head: Parser.SyntaxNode | null = node;
  while (head) {
    if (head.type === 'instantiation_expression')
      return typeQueryOperand(head.childForFieldName('type_arguments')) ?? head;
    if (head.type === 'binary_expression') head = head.childForFieldName('right');
    else if (head.type === 'unary_expression') head = head.childForFieldName('argument');
    else if (head.type === 'await_expression')
      head = head.namedChildren.find((n) => !n.isExtra) ?? null;
    else break;
  }
  return head;
}

/** Include the entire postfix chain so that !, subsequent calls and
 * property accesses still bind more tightly than the preceding operator. */
function genericCallEnd(call: Parser.SyntaxNode) {
  let inner = call;
  for (let outer = call.parent; outer; outer = outer.parent) {
    if (
      outer.type !== 'non_null_expression' &&
      outer.childForFieldName('object')?.id !== inner.id &&
      outer.childForFieldName('function')?.id !== inner.id
    )
      break;
    inner = outer;
  }
  return inner.endIndex;
}

/** For a < typeof f<T>() the grammar can insert a missing '>' after
 * the type query. A real a<typeof f<T>>() has a complete outer list. */
function typeQueryOperand(args: Parser.SyntaxNode | null) {
  if (!args?.hasError || !args.lastChild?.isMissing || args.lastChild.type !== '>') return;
  const types = args.namedChildren.filter((node) => !node.isExtra);
  if (types.length !== 1) return;
  let query: Parser.SyntaxNode | null = types[0];
  while (query?.type === 'lookup_type') query = query.firstNamedChild;
  if (query?.type === 'type_query') return query.namedChildren.find((node) => !node.isExtra);
}

/** An indexed operand with multiple type arguments can split at the comma.
 * The left and right comparisons must frame a complete argument list. */
function splitCallArguments(node: Parser.SyntaxNode) {
  const left = node.parent;
  if (
    left?.childForFieldName('operator')?.type !== '<' ||
    left.parent?.type !== 'sequence_expression'
  )
    return;
  let right = left.nextNamedSibling;
  while (right && (right.isExtra || right.type === 'identifier')) right = right.nextNamedSibling;
  if (right?.childForFieldName('operator')?.type !== '>') return;
  const args = postfixRoot(right.childForFieldName('right'));
  return args?.type === 'parenthesized_expression' ? args : undefined;
}

function postfixRoot(node: Parser.SyntaxNode | null) {
  let args = node;
  while (args && args.type !== 'parenthesized_expression' && args.type !== 'template_string') {
    args =
      args.childForFieldName('left') ??
      args.childForFieldName('object') ??
      args.childForFieldName('function');
  }
  return args;
}

/** In an expression tree, X<Y>[] is split across X < Y and > []. */
function typeJoin(node: Parser.SyntaxNode | null) {
  const op = node?.childForFieldName('operator')?.type;
  return (
    op === '&' || op === '|' || (op === '>' && node?.childForFieldName('right')?.type === 'array')
  );
}

function runtimeOperand(node: Parser.SyntaxNode | null) {
  let head = node?.type === 'instantiation_expression' ? node.childForFieldName('function') : node;
  while (head?.type === 'member_expression') {
    if (head.childForFieldName('optional_chain') || head.children.some((n) => n.type === '?.'))
      return true;
    head = head.childForFieldName('object');
    // An indexed access can end a type, but cannot qualify a dotted type name.
    if (head?.type === 'parenthesized_expression' || head?.type === 'subscript_expression')
      return true;
  }
  return head?.type === 'call_expression' && head.childForFieldName('function')?.type !== 'import';
}

/** Reject expression-only candidates before they invalidate unrelated
 * repairs. A successful projection must still prove a type argument list. */
function validComparisonType(node: Parser.SyntaxNode | null) {
  let value = node;
  while (value?.type === 'parenthesized_expression') value = value.firstNamedChild;
  if (!value || runtimeOperand(value)) return false;
  const op = value.childForFieldName('operator')?.type;
  switch (value.type) {
    case 'binary_expression':
      return typeJoin(value) || op === '<' || op === '>>' || op === '>>>';
    case 'unary_expression': {
      const arg = value.childForFieldName('argument');
      return (
        op === '-' ||
        (op === 'typeof' && arg && arg.type !== 'parenthesized_expression' && !runtimeOperand(arg))
      );
    }
    case 'member_expression':
      return value.childForFieldName('object')?.type !== 'this';
    case 'subscript_expression':
      return (
        !value.childForFieldName('optional_chain') &&
        !runtimeOperand(value.childForFieldName('index'))
      );
    case 'new_expression':
      return value.childForFieldName('constructor')?.type === 'arrow_function';
    default:
      return (
        value.type !== 'update_expression' &&
        value.type !== 'await_expression' &&
        value.type !== 'sequence_expression' &&
        value.type !== 'as_expression' &&
        value.type !== 'satisfies_expression'
      );
  }
}

/** Recover the first operand of a union or intersection. The grammar
 * groups A | B & C on the right and A & B | C on the left. */
function comparisonLeft(expr: Parser.SyntaxNode) {
  let left = expr.childForFieldName('left');
  // Only climb the final operand. Earlier comparisons can share a long bitwise chain.
  for (
    let outer = expr.parent;
    outer && outer.endIndex === expr.endIndex && typeJoin(outer);
    outer = outer.parent
  ) {
    if (left?.childForFieldName('operator')?.type === '<') break;
    if (!validComparisonType(left)) return;
    left = outer.childForFieldName('left');
  }
  while (left && typeJoin(left)) {
    let right = left.childForFieldName('right');
    while (typeJoin(right)) right = right?.childForFieldName('right') ?? null;
    if (right?.childForFieldName('right')?.childForFieldName('operator')?.type === '<')
      return right;
    if (!validComparisonType(right)) return;
    left = left.childForFieldName('left');
  }
  return left;
}

/** In a < f<T | U>(x) the grammar can split both '<' tokens into
 * comparisons. Only a type argument list can accept a trailing comma
 * immediately before '>'. Require the projected call at the original span. */
function comparisonCallee(close: Parser.SyntaxNode) {
  const expr = close.parent;
  if (expr?.type !== 'binary_expression') return;
  const call = expr.childForFieldName('right');
  if (call?.type !== 'parenthesized_expression') return;
  let left = comparisonLeft(expr);
  if (expr.parent?.type === 'arrow_function' && left?.childForFieldName('operator')?.type !== '<') {
    const outer = expr.parent.parent;
    left = outer?.type === 'new_expression' ? outer.parent?.parent : outer?.parent;
  }
  if (left?.childForFieldName('operator')?.type !== '<') return;
  const nested = left.childForFieldName('right');
  if (nested?.childForFieldName('operator')?.type !== '<') return;
  if (!validComparisonType(nested.childForFieldName('right'))) return;
  const head = nested.childForFieldName('left');
  if (head) return { head, call };
}

function nonNullBounds(call: Parser.SyntaxNode) {
  if (call.lastChild?.isMissing) return;
  const operand = call.firstNamedChild;
  const head = operand && genericCallHead(operand);
  if (head && operand && head.id !== operand.id) return { head, call };
}

function genericCallBounds(args: Parser.SyntaxNode, runtime?: ReadonlySet<number>) {
  if (args.type === '>') return comparisonCallee(args);
  if (args.type === 'non_null_expression') return nonNullBounds(args);
  if (args.type !== 'type_arguments' || runtime?.has(args.startIndex)) return;
  const call = args.parent;
  if (call?.type === 'instantiation_expression') {
    const head = typeQueryOperand(args);
    const list = head && splitCallArguments(call);
    if (head && list) return { head, call: list };
    return;
  }
  if (call?.type !== 'call_expression' || call.childForFieldName('arguments')?.type !== 'arguments')
    return;
  const callee = call.childForFieldName('function');
  if (!callee) return;
  const head = typeQueryOperand(args) ?? genericCallHead(callee);
  if (head && head.id !== callee.id) return { head, call };
}

type CallChange = Change & {
  expected?: { start: number; end: number; kind: string; chainEnd?: number };
};

/** Tree-sitter accepts arbitrary invocations and optional chains in type
 * queries. In an expression these force a runtime comparison. Group only
 * the operand and require the parser to recover the original typeof span. */
function runtimeTypeQuery(
  query: Parser.SyntaxNode,
  changes: CallChange[],
  runtime?: ReadonlySet<number>,
) {
  let term = query;
  while (term.parent?.type === 'lookup_type') term = term.parent;
  const operand = query.namedChildren.find((n) => !n.isExtra);
  if (!operand) return;
  const dynamic = runtimeOperand(operand);
  // Most members of long typeof unions are plain names. Avoid walking
  // the same ancestor chain for each of them.
  if (!dynamic && !runtime && (term === query || !query.tree.rootNode.hasError)) return;
  const args = comparisonTypeRange(term).parent;
  if (args?.type !== 'type_arguments') return;
  const owner = args.parent;
  // The same generic tag can arrive as an instantiation or as an
  // incomplete generic type after another comparison.
  if (
    owner?.type !== 'call_expression' &&
    owner?.type !== 'instantiation_expression' &&
    !(owner?.type === 'generic_type' && owner.parent?.type === 'ERROR')
  )
    return;
  const missing = args.lastChild?.isMissing;
  // A logical comparison also forces a plain typeof name into expression position.
  if (
    missing
      ? term === query || owner?.type !== 'call_expression'
      : !runtime?.has(args.startIndex) && !dynamic
  )
    return;
  const at = operand.startIndex;
  const end = missing ? owner.endIndex : term.endIndex;
  const expected = { start: term.startIndex, end, kind: 'unary_expression', chainEnd: end };
  changes.push({ at, end: at, token: '(', expected }, { at: end, end, token: ')' });
  return args.startIndex;
}

function addPostfixChange(
  changes: CallChange[],
  head: Parser.SyntaxNode,
  call: Parser.SyntaxNode,
  close?: Parser.SyntaxNode,
) {
  const start = head.startIndex;
  const tag = call.type === 'template_string' && close;
  const chainEnd = tag ? tag.endIndex : genericCallEnd(call);
  let kind = call.type === 'non_null_expression' ? call.type : 'call_expression';
  if (tag) kind = 'tag';
  const expected = { start, end: call.endIndex, kind, chainEnd };
  if (!tag && close?.type.startsWith('>')) {
    // Only a real argument list accepts this comma. Keep it inside the
    // final delimiter even when the token closes several nested lists.
    const at = close.endIndex - 1;
    changes.push({ at, end: at, token: ',', expected });
    return;
  }
  changes.push(
    { at: start, end: start, token: '(', expected },
    { at: chainEnd, end: chainEnd, token: ')' },
  );
}

/** In fn<<T>(x:T) => T>(x) a shift can stand for two openings.
 * Split it only after a matching generic arrow and a postfix argument,
 * and validate the projected invocation before publishing the tree. */
function shiftedCall(open: Parser.SyntaxNode, close: Parser.SyntaxNode, changes: CallChange[]) {
  const callee = open.parent?.childForFieldName('left');
  const head = callee && genericCallHead(callee);
  const args = postfixRoot(close.parent?.childForFieldName('right') ?? null);
  if (!head || !args) return;
  const at = open.startIndex + 1;
  changes.push({ at, end: at, token: ' ' });
  const boundary = args.type === 'template_string' || callee?.id === head.id;
  addPostfixChange(changes, head, args, boundary ? close : undefined);
}

/** At a generic tag or generic function type the grammar can split '<' and '>' into two
 * comparisons, or insert a missing assertion after the instantiation.
 * Use the grammar's tokens so nested types and comments keep their spans. */
function taggedCallBounds(
  nodes: Parser.SyntaxNode[],
  source: string,
  changes: CallChange[],
  runtime?: ReadonlySet<number>,
) {
  const opens: Parser.SyntaxNode[] = [];
  let open: Parser.SyntaxNode | undefined;
  let end: Parser.SyntaxNode | undefined;
  let gap = 0;
  let logical = 0;
  const keys: { end: number; logical: number }[] = [];
  let arrow: Parser.SyntaxNode | undefined;
  // A logical operator splits comparisons even across commas or indexes.
  // Computed keys can contain value expressions inside a genuine type.
  function logicalBoundary(node: Parser.SyntaxNode) {
    while (keys.length && node.startIndex >= keys.at(-1)!.end) logical = keys.pop()!.logical;
    if (node.type === 'computed_property_name') keys.push({ end: node.endIndex, logical });
    else if (node.type !== 'template_string') logical = node.endIndex;
  }
  function tagProjection(template: Parser.SyntaxNode) {
    logicalBoundary(template);
    if (!open || !end || open.type === '<<' || runtime?.has(open.startIndex)) return;
    if (open.startIndex < logical) return;
    if (source.slice(gap, template.startIndex).trim()) return;
    const head = typeArgumentCallee(open, end);
    if (head) addPostfixChange(changes, head, template, end);
  }

  for (const node of nodes) {
    switch (node.type) {
      case 'computed_property_name':
      case '&&':
      case '||':
        logicalBoundary(node);
        break;
      case '<<':
        opens.push(node, node);
        break;
      case '=>':
        if (
          open?.type === '<<' &&
          node.parent?.type === 'arrow_function' &&
          !source.slice(gap, node.parent.startIndex).trim()
        )
          arrow = open;
        open = undefined;
        break;
      case '<':
        opens.push(node);
        break;
      case '>':
      case '>>':
      case '>>>':
        // A shift token can close two or three nested argument lists.
        open = opens.at(-node.type.length);
        opens.length = Math.max(0, opens.length - node.type.length);
        end = node;
        gap = node.endIndex;
        if (open && open === arrow) shiftedCall(open, node, changes);
        break;
      case 'comment':
        if (open && !source.slice(gap, node.startIndex).trim()) gap = node.endIndex;
        break;
      case 'template_string':
        tagProjection(node);
        open = undefined;
        break;
    }
  }
}

function typeArgumentCallee(open: Parser.SyntaxNode, close: Parser.SyntaxNode) {
  const pair = open.parent;
  if (pair?.type === 'type_arguments') {
    const owner = pair.parent;
    if (owner?.type === 'instantiation_expression' && owner.firstNamedChild)
      return genericCallHead(owner.firstNamedChild);
    if (owner?.type === 'generic_type' && owner.parent?.type === 'ERROR')
      return owner.childForFieldName('name');
    return;
  }
  if (pair?.type !== 'binary_expression') return;
  if (!validComparisonType(pair.childForFieldName('right'))) return;
  // Operators outside a possible type separate two comparisons. Inserting
  // parentheses there would invalidate other calls in an otherwise valid file.
  const outer = open.tree.rootNode.namedDescendantForIndex(open.startIndex, close.endIndex);
  if (outer.type === 'ternary_expression') return;
  if (
    outer.type === 'binary_expression' &&
    outer.id !== pair.id &&
    outer.id !== close.parent?.id &&
    !typeJoin(outer)
  )
    return;
  const last = close.parent?.childForFieldName('left');
  if (last && !validComparisonType(last)) return;
  const callee = pair.childForFieldName('left');
  return callee && genericCallHead(callee);
}

function validTaggedCall(node: Parser.SyntaxNode) {
  const callee = node.childForFieldName('function');
  return (
    node.type === 'call_expression' &&
    node.childForFieldName('arguments')?.type === 'template_string' &&
    callee?.firstNamedChild?.type === 'instantiation_expression'
  );
}

/** An expression inside these wrappers can be mistaken for a type
 * argument. Stop at the enclosing argument or declaration. */
function comparisonTypeRange(node: Parser.SyntaxNode) {
  let outer = node;
  for (let parent = outer.parent; parent; parent = parent.parent) {
    if (
      parent.type !== 'union_type' &&
      parent.type !== 'intersection_type' &&
      parent.type !== 'parenthesized_type' &&
      parent.type !== 'lookup_type'
    )
      break;
    outer = parent;
  }
  return outer;
}

/** Group only the first comparison. A comma or bitwise operator
 * before the logical split already separates its first operand. */
function comparisonBoundary(args: Parser.SyntaxNode) {
  let first = args.firstNamedChild;
  while (first) {
    if (first.isExtra) first = first.nextNamedSibling;
    else if (first.type === 'union_type' || first.type === 'intersection_type')
      first = first.firstNamedChild;
    else return first.endIndex;
  }
}

function logicalComparison(nodes: Parser.SyntaxNode[], changes: CallChange[]) {
  let runtime: Set<number> | undefined;
  let through = 0;
  for (const token of nodes) {
    if (token.startIndex < through || (token.type !== '&' && token.type !== '|')) continue;
    // In f<T[k] && B>(x) the grammar can split && into adjacent
    // intersection tokens. Comments and literals have no such pair.
    const next = token.nextSibling?.firstChild;
    if (next?.type !== token.type || next.startIndex !== token.endIndex) continue;
    const type = comparisonTypeRange(token);
    // Group the first comparison once, even in a long chain of && or ||.
    through = type.endIndex;
    const args = type.parent;
    const owner = args?.parent;
    // A nested instantiation in a type query cannot prove the outer comparison.
    if (
      args?.type !== 'type_arguments' ||
      (owner?.type !== 'call_expression' && owner?.type !== 'instantiation_expression') ||
      owner.parent?.type === 'type_query'
    )
      continue;
    through = args.endIndex;
    const end = comparisonBoundary(args);
    if (end === undefined) continue;
    const start = owner.startIndex;
    const expected = { start, end, kind: 'binary_expression', chainEnd: end };
    changes.push({ at: start, end: start, token: '(', expected }, { at: end, end, token: ')' });
    runtime ??= new Set();
    runtime.add(args.startIndex);
  }
  return runtime;
}

/** Use one ordered token scan for comparisons, invocations and tags. */
function postfixCandidates(
  root: Parser.SyntaxNode,
  source: string,
  kinds: string[],
  changes: CallChange[],
) {
  const logical = source.includes('&&') || source.includes('||');
  const queries = source.includes('typeof');
  if (logical) kinds.push('&', '|');
  if (queries) kinds.push('type_query');
  const nodes = root.descendantsOfType(kinds);
  let runtime = logical ? logicalComparison(nodes, changes) : undefined;
  if (!queries) return { nodes, runtime };
  let through = 0;
  for (const node of nodes) {
    if (node.type === 'type_arguments' && runtime?.has(node.startIndex)) through = node.endIndex;
    if (node.type !== 'type_query') continue;
    const at = runtimeTypeQuery(node, changes, node.startIndex < through ? runtime : undefined);
    if (at === undefined) continue;
    runtime ??= new Set();
    runtime.add(at);
  }
  return { nodes, runtime };
}

export function genericCallChanges(root: Parser.SyntaxNode, source: string): CallChange[] {
  const changes: CallChange[] = [];
  const generic = source.includes('<') && />\s*[(/`]/u.test(source);
  const assertion = source.includes('!') && /[^\s(=:{[,?+|&<>!-][ \t]*!(?!=)/u.test(source);
  if ((!generic && !assertion) || jsCachedTreeMatchesGrammar(root.tree)) return changes;
  const tags = generic && source.includes('`') && />\s*[`/]/u.test(source);
  const functions = generic && source.includes('<<') && source.includes('=>');
  const kinds = ['non_null_expression'];
  if (generic) kinds.push('type_arguments', '>');
  if (functions) kinds.push('<<', '=>');
  if (tags) kinds.push('&&', '||', 'computed_property_name');
  if (tags || functions) kinds.push('<', '>>', '>>>', 'template_string', 'comment');
  const { nodes, runtime } = postfixCandidates(root, generic ? source : '', kinds, changes);
  if (tags || functions) taggedCallBounds(nodes, source, changes, runtime);
  for (const args of nodes) {
    const bounds = genericCallBounds(args, runtime);
    if (bounds) addPostfixChange(changes, bounds.head, bounds.call, args);
  }
  return changes;
}

export function validGenericCalls(root: Parser.SyntaxNode, changes: CallChange[]): boolean {
  for (const { expected } of changes) {
    if (!expected) continue;
    const { start, end, kind, chainEnd } = expected;
    const call = root.namedDescendantForIndex(start, end);
    if (kind === 'tag') {
      if (!validTaggedCall(call) || call.startIndex !== start || call.endIndex !== end)
        return false;
      continue;
    }
    if (
      call.type !== kind ||
      call.startIndex !== start ||
      call.endIndex !== end ||
      (call.type === 'call_expression' && !call.childForFieldName('type_arguments')) ||
      genericCallEnd(call) !== chainEnd
    )
      return false;
  }
  return true;
}
