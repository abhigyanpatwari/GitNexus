import type Parser from 'tree-sitter';
import path from 'node:path';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { ExtractedRouteRequireBinding } from '../../language-provider.js';
import {
  EMPTY_ROUTE_GROUP_CONTEXT,
  extendRouteGroupContext,
  isPhpRouteFile,
  type ComposedRouteGroupContext,
  type PhpRouteReceiverKind,
} from './route-group.js';
import { splitNamespaceUseDeclaration } from './import-decomposer.js';
import {
  foldPhpStringLiteral,
  getRouterCallArguments,
  getRouterCallMethodName,
  phpRouteGroup,
  visitPhpRouteScope,
  type PhpRouteScope,
} from '../../route-extractors/laravel.js';

export type ExtractedPhpRouteRequireBinding = ExtractedRouteRequireBinding & {
  receiverKind?: PhpRouteReceiverKind;
};

export function shouldExtractPhpRouterRequireBindings(content: string): boolean {
  return /\b(require|include)(_once)?\b/i.test(content);
}

function isPhpIncludeKeyword(name: string | undefined): boolean {
  if (!name) return false;
  switch (name.toLowerCase()) {
    case 'require':
    case 'require_once':
    case 'include':
    case 'include_once':
      return true;
    default:
      return false;
  }
}

const INCLUDE_EXPRESSION_TYPES = new Set([
  'include_expression',
  'require_expression',
  'include_once_expression',
  'require_once_expression',
]);

/** The path argument when `node` is a require/include, else `undefined`. */
function requireArgument(node: SyntaxNode): SyntaxNode | null | undefined {
  if (INCLUDE_EXPRESSION_TYPES.has(node.type)) {
    return node.namedChildren?.find((c: SyntaxNode) => c.type !== 'comment') ?? null;
  }
  if (node.type === 'function_call_expression') {
    const name =
      getRouterCallMethodName(node) ?? node.children?.find((c) => c.type === 'name')?.text;
    if (!isPhpIncludeKeyword(name)) return undefined;
    return (
      getRouterCallArguments(node)?.children?.find((c) => c.type === 'argument')?.children?.[0] ??
      null
    );
  }
  return undefined;
}

function isOnceRequire(node: SyntaxNode): boolean {
  if (node.type === 'include_once_expression' || node.type === 'require_once_expression') {
    return true;
  }
  const name = getRouterCallMethodName(node)?.toLowerCase();
  return name === 'require_once' || name === 'include_once';
}

function resolveRequirePath(hostRelPath: string, expr: SyntaxNode | null): string | null {
  if (!expr) return null;
  const hostDir = path.posix.dirname(hostRelPath);
  const resolved = foldPhpStringLiteral(expr, (node) =>
    node.type === 'name' && node.text.toUpperCase() === '__DIR__' ? hostDir : undefined,
  );
  if (!resolved) return null;
  return path.posix.normalize(resolved.replaceAll('\\', '/')).replace(/^\.\//, '');
}

/** Bodies that do not run when the code around them runs. */
const DEFERRED_SCOPE_TYPES = new Set([
  'anonymous_function',
  'arrow_function',
  'function_definition',
  'method_declaration',
  'class_declaration',
  'interface_declaration',
  'trait_declaration',
  'enum_declaration',
]);

// A levelled break or continue can leave several enclosing loops or switches.
const HARD_EXIT_NODE_TYPES = new Set(['return_statement', 'throw_expression', 'exit_statement']);
const LOOP_LOCAL_EXIT_NODE_TYPES = new Set(['break_statement', 'continue_statement']);
const LOOP_OR_SWITCH_TYPES = new Set([
  'for_statement',
  'foreach_statement',
  'while_statement',
  'do_statement',
  'switch_statement',
]);

// These containers evaluate children in order. The walker checks individual
// operands and clauses of conditional containers separately.
const MUST_RUN_CONTAINER_TYPES = new Set([
  'program',
  'compound_statement',
  'expression_statement',
  'parenthesized_expression',
  'namespace_definition',
  'do_statement',
  'finally_clause',
  'assignment_expression',
  'function_call_expression',
  'scoped_call_expression',
  'member_call_expression',
  'arguments',
  'argument',
]);

const SHORT_CIRCUIT_OPERATORS = new Set(['&&', '||', 'and', 'or', '??']);

/** The PHP grammar keeps each arm of a union catch as a separate named type. */
function catchTypeNames(catchClause: SyntaxNode): string[] {
  return (catchClause.childForFieldName('type')?.namedChildren ?? [])
    .filter((type) => type.type === 'named_type')
    .map((type) => type.text.replace(/\s+/g, ''));
}

/** Undefined means no matching import. A malformed matching import still shadows the name. */
function importedTypeName(declaration: SyntaxNode, name: string): string | null | undefined {
  for (const match of splitNamespaceUseDeclaration(declaration)) {
    if (match['@import.symbol-kind']?.text !== 'type') continue;
    const local = match['@import.alias']?.text ?? match['@import.name']?.text;
    if (local?.toLowerCase() === name) {
      return match['@import.source']?.text.replace(/^\\+/, '').toLowerCase() ?? null;
    }
  }
  return undefined;
}

/** Only imports before the statement, in its own namespace, can name a global class. */
function globalTypeName(raw: string, at: SyntaxNode): string | null {
  const name = raw.toLowerCase();
  if (name.startsWith('\\')) return name.slice(1);
  if (name.includes('\\')) return null;
  let statement = at;
  while (
    statement.parent &&
    statement.parent.type !== 'program' &&
    statement.parent.parent?.type !== 'namespace_definition'
  )
    statement = statement.parent;
  for (let prev = statement.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
    if (prev.type === 'namespace_definition') return prev.childForFieldName('name') ? null : name;
    if (prev.type !== 'namespace_use_declaration') continue;
    const imported = importedTypeName(prev, name);
    if (imported !== undefined) return imported;
  }
  return statement.parent?.parent?.childForFieldName('name') ? null : name;
}

function catchIsUniversalThrowable(catchClause: SyntaxNode): boolean {
  return catchTypeNames(catchClause).some(
    (name) => globalTypeName(name, catchClause) === 'throwable',
  );
}

/** `exit` and `die` end the request without running `finally`. `return` does not. */
function nodeEndsRequest(node: SyntaxNode): boolean {
  if (node.type === 'exit_statement') return true;
  if (node.type === 'function_call_expression') {
    const name = (node.children ?? []).find((child) => child.type === 'name')?.text;
    return name?.toLowerCase() === 'die';
  }
  if (node.type === 'expression_statement') {
    const named = (node.children ?? []).filter((child) => child.isNamed);
    return named.length === 1 && named[0]?.type === 'name' && named[0].text.toLowerCase() === 'die';
  }
  return false;
}

function subtreeEndsRequest(root: SyntaxNode): boolean {
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (DEFERRED_SCOPE_TYPES.has(current.type)) continue;
    if (nodeEndsRequest(current)) return true;
    for (const child of current.children ?? []) stack.push(child);
  }
  return false;
}

function exitSkipsFinally(tryNode: SyntaxNode): boolean {
  return (tryNode.children ?? []).some(
    (child) => child.type !== 'finally_clause' && subtreeEndsRequest(child),
  );
}

function tryCatchesAllThrows(tryNode: SyntaxNode): boolean {
  return (tryNode.children ?? []).some(
    (child) => child.type === 'catch_clause' && catchIsUniversalThrowable(child),
  );
}

/** A throw is definitely caught only by an enclosing universal Throwable catch. */
function throwIsDefinitelyCaught(node: SyntaxNode): boolean {
  let current: SyntaxNode | null = node.parent;
  while (current) {
    if (current.type === 'catch_clause' || current.type === 'finally_clause') {
      while (current && current.type !== 'try_statement') current = current.parent;
      current = current?.parent ?? null;
      continue;
    }
    if (current.type === 'try_statement' && tryCatchesAllThrows(current)) return true;
    current = current.parent;
  }
  return false;
}

/**
 * Nodes that can skip later siblings. `break` / `continue` of level N pass
 * through N - 1 loops, then stop: the loop they finish is not an exit, so
 * statements after that loop still run.
 */
function collectMayExit(root: SyntaxNode): Set<number> {
  const mayExit = new Set<number>();
  const hard = new Set<number>();
  /** Remaining `break` / `continue` levels to carry outward. A loop consumes one. */
  const breakLevels = new Map<number, number>();
  const childExits = (children: readonly SyntaxNode[]) => {
    let childHard = false;
    let childLocal = false;
    let pendingBreak = 0;
    for (const child of children) {
      if (DEFERRED_SCOPE_TYPES.has(child.type)) continue;
      if (hard.has(child.id)) childHard = true;
      const levels = breakLevels.get(child.id) ?? 0;
      if (levels > pendingBreak) pendingBreak = levels;
      else if (mayExit.has(child.id) && levels === 0) childLocal = true;
    }
    return { childHard, childLocal, pendingBreak };
  };

  const propagate = (node: SyntaxNode, children: readonly SyntaxNode[]) => {
    const { childHard, childLocal, pendingBreak } = childExits(children);
    const loop = LOOP_OR_SWITCH_TYPES.has(node.type);
    if (childHard) {
      mayExit.add(node.id);
      hard.add(node.id);
      if (!loop) return;
    }
    const remaining = loop ? pendingBreak - 1 : pendingBreak;
    if (remaining > 0) {
      mayExit.add(node.id);
      breakLevels.set(node.id, remaining);
    } else if (
      !loop &&
      childLocal &&
      !(node.type === 'try_statement' && tryCatchesAllThrows(node))
    ) {
      mayExit.add(node.id);
    }
  };

  const stack: { node: SyntaxNode; done: boolean }[] = [{ node: root, done: false }];
  while (stack.length > 0) {
    const frame = stack.pop();
    const children = frame.node.children ?? [];
    if (!frame.done) {
      stack.push({ node: frame.node, done: true });
      for (const child of children) stack.push({ node: child, done: false });
      continue;
    }
    if (LOOP_LOCAL_EXIT_NODE_TYPES.has(frame.node.type)) {
      mayExit.add(frame.node.id);
      breakLevels.set(frame.node.id, loopExitLevels(frame.node));
      continue;
    }
    if (HARD_EXIT_NODE_TYPES.has(frame.node.type) || nodeEndsRequest(frame.node)) {
      mayExit.add(frame.node.id);
      if (!(frame.node.type === 'throw_expression' && throwIsDefinitelyCaught(frame.node))) {
        hard.add(frame.node.id);
      }
      continue;
    }
    propagate(frame.node, children);
  }
  return mayExit;
}

/** A statement that always leaves the block, so later siblings never run. */
const UNCONDITIONAL_EXIT_TYPES = new Set([
  'break_statement',
  'continue_statement',
  'return_statement',
  'throw_expression',
  'exit_statement',
]);

function loopExitLevels(node: SyntaxNode): number {
  const literal = (node.children ?? []).find((child) => child.type === 'integer');
  if (!literal) return 1;
  const levels = Number(literal.text);
  return Number.isFinite(levels) && levels > 0 ? levels : 1;
}

/** Later siblings are unreachable only inside a straight-line block. */
const SEQUENTIAL_BLOCK_TYPES = new Set([
  'program',
  'compound_statement',
  'namespace_definition',
  'declaration_list',
]);

/** When checking finally, stop at an earlier possible return, throw, or exit. */
function straightLineEndsRequest(node: SyntaxNode, mayExit?: ReadonlySet<number>): boolean {
  const stack = [node];
  while (stack.length) {
    const current = stack.pop();
    if (nodeEndsRequest(current)) return true;
    if (!MUST_RUN_CONTAINER_TYPES.has(current.type) && current.type !== 'try_statement') continue;
    for (const child of current.namedChildren) {
      if (child.type === 'catch_clause' || child.type === 'finally_clause') continue;
      stack.push(child);
      if (mayExit?.has(child.id)) break;
    }
  }
  return false;
}

/** Keep unknown exception hierarchies possible. The built-in Error and Exception families are disjoint. */
function throwableFamily(name: string | null): 'exception' | 'error' | null {
  switch (name) {
    case 'exception':
    case 'runtimeexception':
    case 'logicexception':
      return 'exception';
    case 'error':
    case 'typeerror':
    case 'valueerror':
      return 'error';
    default:
      return null;
  }
}

function catchMissesThrow(clause: SyntaxNode, statement?: SyntaxNode): boolean {
  const expression = statement?.firstNamedChild;
  if (expression?.type !== 'throw_expression') return false;
  const value = expression.firstNamedChild;
  if (value?.type !== 'object_creation_expression') return false;
  const source = throwableFamily(globalTypeName(value.firstNamedChild?.text ?? '', value));
  if (!source) return false;
  const names = catchTypeNames(clause);
  return (
    names.length > 0 &&
    names.every((name) => {
      const target = throwableFamily(globalTypeName(name, clause));
      return target !== null && target !== source;
    })
  );
}

function statementExitsUnconditionally(node: SyntaxNode): boolean {
  if (UNCONDITIONAL_EXIT_TYPES.has(node.type)) return true;
  if (node.type === 'expression_statement') {
    return node.firstNamedChild?.type === 'throw_expression' || straightLineEndsRequest(node);
  }
  if (node.type !== 'try_statement') return false;
  const final = node.namedChildren.find((child) => child.type === 'finally_clause');
  if (final?.childForFieldName('body')?.namedChildren.some(statementExitsUnconditionally))
    return true;
  const body =
    node.childForFieldName('body')?.namedChildren.filter((child) => child.type !== 'comment') ?? [];
  const catches = node.namedChildren.filter((child) => child.type === 'catch_clause');
  // With a catch, an earlier call could throw before the apparent exit.
  if (catches.length === 0) return body.some(statementExitsUnconditionally);
  const first = body[0];
  return (
    first?.type === 'return_statement' ||
    (first && straightLineEndsRequest(first)) ||
    catches.every((clause) => catchMissesThrow(clause, first))
  );
}

const functionScope = (node: SyntaxNode): SyntaxNode | null => {
  let current: SyntaxNode | null = node;
  while (current) {
    if (
      current.type === 'function_definition' ||
      current.type === 'anonymous_function' ||
      current.type === 'arrow_function' ||
      current.type === 'method_declaration'
    ) {
      return current;
    }
    current = current.parent;
  }
  return null;
};

function forwardLabel(gotoNode: SyntaxNode, labels: readonly SyntaxNode[]): SyntaxNode | null {
  const name = (gotoNode.children ?? []).find((child) => child.type === 'name')?.text;
  if (!name) return null;
  const scopeId = functionScope(gotoNode)?.id;
  let label: SyntaxNode | null = null;
  for (const candidate of labels) {
    if (candidate.startIndex <= gotoNode.endIndex) continue;
    const labelName = (candidate.children ?? []).find((child) => child.type === 'name')?.text;
    if (labelName !== name || functionScope(candidate)?.id !== scopeId) continue;
    if (!label || candidate.startIndex < label.startIndex) label = candidate;
  }
  return label;
}

/**
 * A forward `goto` skips statements between itself and its label. The label
 * and everything after it still run. Backward gotos are loops, not skips.
 */
function forwardGotoSkipRanges(root: SyntaxNode): { from: number; to: number }[] {
  const gotos: SyntaxNode[] = [];
  const labels: SyntaxNode[] = [];
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current.type === 'goto_statement') gotos.push(current);
    else if (current.type === 'named_label_statement') labels.push(current);
    for (const child of current.children ?? []) stack.push(child);
  }
  const ranges: { from: number; to: number }[] = [];
  for (const gotoNode of gotos) {
    const label = forwardLabel(gotoNode, labels);
    if (label) ranges.push({ from: gotoNode.endIndex, to: label.startIndex });
  }
  return ranges;
}

function skippedByForwardGoto(node: SyntaxNode, ranges: { from: number; to: number }[]): boolean {
  return ranges.some((range) => node.startIndex >= range.from && node.endIndex <= range.to);
}

interface WalkFrame {
  node: SyntaxNode;
  scope: PhpRouteScope;
  /** Composed router-group context, or null outside any group. */
  group: (ComposedRouteGroupContext & { receiverKind: PhpRouteReceiverKind }) | null;
  mustRun: boolean;
  /** Inside a function or other body that does not run when the file loads. */
  deferred: boolean;
}

function evaluatesChildren(node: SyntaxNode, operator: string): boolean {
  if (node.type === 'try_statement' || MUST_RUN_CONTAINER_TYPES.has(node.type)) return true;
  if (operator !== '' && !SHORT_CIRCUIT_OPERATORS.has(operator)) return true;
  const parent = node.parent;
  return parent?.type === 'for_statement' && parent.childForFieldName('initialize')?.id === node.id;
}

/** The condition or first operand is evaluated even when later operands are skipped. */
function requiredOperand(node: SyntaxNode, operator: string): SyntaxNode | undefined {
  if (node.type === 'for_statement') return node.childForFieldName('initialize') ?? undefined;
  if (node.type === 'return_statement') {
    return (node.children ?? []).find((child) => child.isNamed && child.type !== 'return');
  }
  if (node.type === 'conditional_expression' || SHORT_CIRCUIT_OPERATORS.has(operator)) {
    return (node.children ?? []).find((child) => child.isNamed);
  }
  return undefined;
}

function groupBodyFrame(
  frame: WalkFrame,
  nested: NonNullable<ReturnType<typeof phpRouteGroup>>,
): WalkFrame {
  const { body, context, kind, scope } = nested;
  if (context.controller) {
    context.controller = scope.aliases.get(context.controller.toLowerCase()) ?? context.controller;
  }
  const inner = extendRouteGroupContext(frame.group ?? EMPTY_ROUTE_GROUP_CONTEXT, context, kind);
  // Both frameworks run the group closure immediately.
  return { ...frame, node: body, group: { ...inner, receiverKind: kind }, scope };
}

/**
 * Every require of a route file, with the router-group context it runs under.
 * The resolver decides which contexts survive; this only records facts.
 */
export function extractPhpRouterRequireBindings(
  tree: Parser.Tree,
  hostFilePath: string,
): ExtractedPhpRouteRequireBinding[] {
  const bindings: ExtractedPhpRouteRequireBinding[] = [];
  const relHost = hostFilePath.replaceAll('\\', '/');
  const mayExit = collectMayExit(tree.rootNode);
  const gotoSkips = forwardGotoSkipRanges(tree.rootNode);
  // A prior early return makes the load conditional for the caller. Within
  // this file, any path reaching a later statement in the same block has
  // already executed that load. Never export this fact to another file.
  const blockLoads = new Map<number, Set<string>>();
  const alreadyLoaded = (node: SyntaxNode, path: string, once: boolean): boolean => {
    let eager = !skippedByForwardGoto(node, gotoSkips);
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (SEQUENTIAL_BLOCK_TYPES.has(parent.type)) {
        const loads = blockLoads.get(parent.id);
        if (once && loads?.has(path)) return true;
        if (eager) {
          const known = loads ?? new Set<string>();
          known.add(path);
          blockLoads.set(parent.id, known);
        }
      }
      if (!MUST_RUN_CONTAINER_TYPES.has(parent.type)) eager = false;
    }
    return false;
  };

  const pushChildren = (frame: WalkFrame, children: readonly SyntaxNode[]) => {
    const { node, group, mustRun } = frame;
    const isTry = node.type === 'try_statement';
    const binaryOperator =
      node.type === 'binary_expression'
        ? ((node.children ?? []).find((child) => !child.isNamed)?.text ?? '')
        : '';
    let childMustRun = mustRun && evaluatesChildren(node, binaryOperator);
    const finallyNeverRuns = isTry && straightLineEndsRequest(node, mayExit);
    const finallyCertain = mustRun && isTry && !exitSkipsFinally(node);
    // Tree-sitter may return different JS wrappers for the same syntax node.
    const operandId = requiredOperand(node, binaryOperator)?.id;
    const condition = node.type === 'if_statement' || node.type === 'while_statement';

    // Undefined rules out the child altogether. False still allows a conditional include.
    const execution = (child: SyntaxNode): boolean | undefined => {
      if (isTry && child.type === 'catch_clause') {
        const first = node
          .childForFieldName('body')
          ?.namedChildren.find((item) => item.type !== 'comment');
        return catchMissesThrow(child, first) ? undefined : false;
      }
      // An exit or die skips finally, even when it contains a require.
      if (isTry && child.type === 'finally_clause' && finallyNeverRuns) return undefined;
      if (skippedByForwardGoto(child, gotoSkips)) return false;
      if (isTry && child.type === 'finally_clause') return finallyCertain;
      if ((condition && child.type === 'parenthesized_expression') || child.id === operandId)
        return mustRun;
      return childMustRun;
    };

    const ordered: WalkFrame[] = [];
    for (const child of children) {
      const runs = execution(child);
      if (runs === undefined) continue;
      ordered.push({
        node: child,
        group,
        mustRun: runs,
        deferred: frame.deferred,
        scope: frame.scope,
      });
      if (SEQUENTIAL_BLOCK_TYPES.has(node.type) && statementExitsUnconditionally(child)) break;
      if (mayExit.has(child.id) && !(isTry && child.type === 'finally_clause'))
        childMustRun = false;
    }
    for (let i = ordered.length - 1; i >= 0; i--) walk.push(ordered[i]);
  };

  const walk: WalkFrame[] = [
    {
      node: tree.rootNode,
      group: null,
      mustRun: true,
      deferred: false,
      scope: { aliases: new Map(), router: true },
    },
  ];
  while (walk.length > 0) {
    const frame = walk.pop();
    const { node, group, mustRun, deferred } = frame;
    frame.scope = visitPhpRouteScope(node, frame.scope);

    const arg = requireArgument(node);
    if (arg !== undefined) {
      const requiredPath = resolveRequirePath(relHost, arg);
      if (!requiredPath || !isPhpRouteFile(requiredPath)) continue;
      const once = isOnceRequire(node);
      if (!mustRun && !deferred && alreadyLoaded(node, requiredPath, once)) continue;
      const ctx = group ?? EMPTY_ROUTE_GROUP_CONTEXT;
      bindings.push({
        filePath: relHost,
        requiredPath,
        prefix: ctx.prefix,
        namespace: ctx.namespace,
        namespaceResets: ctx.namespaceResets,
        middleware: [...ctx.middleware],
        namePrefix: ctx.namePrefix,
        controller: ctx.controller,
        lineNumber: node.startPosition.row,
        column: node.startPosition.column,
        once,
        appliesContext: group !== null,
        receiverKind: group?.receiverKind,
        unguarded: mustRun,
        deferred,
      });
      continue;
    }

    const nested = phpRouteGroup(node, frame.scope);
    if (nested) {
      walk.push(groupBodyFrame(frame, nested));
      continue;
    }

    if (DEFERRED_SCOPE_TYPES.has(node.type)) {
      // Runs later, if at all, and under whatever group is active then.
      pushChildren(
        { node, group: null, mustRun: false, deferred: true, scope: frame.scope },
        node.children ?? [],
      );
      continue;
    }

    pushChildren(frame, node.children ?? []);
  }

  return bindings;
}
