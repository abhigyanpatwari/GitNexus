/** Statement reachability and assignment paths for JavaScript and TypeScript.
 * Callers supply source-ordered writes to one lexical binding and execution scope.
 * An unproved path yields no evidence for overload or receiver selection. */
import { outerParenthesizedExpression, type SyntaxNode } from '../../utils/ast-helpers.js';
import type { ArgumentGuard } from './argument-evidence.js';
import {
  canonicalTypeScriptName,
  isValueIdentifier,
  primitiveInitializerType,
} from './identifiers.js';

type WriteRegion = { readonly consequence: SyntaxNode };

export function unwrapWriteTarget(
  target: SyntaxNode | null,
  allowAssertions = true,
): SyntaxNode | null {
  while (
    target?.type === 'parenthesized_expression' ||
    (allowAssertions &&
      (target?.type === 'non_null_expression' ||
        target?.type === 'as_expression' ||
        target?.type === 'satisfies_expression' ||
        target?.type === 'type_assertion'))
  ) {
    target =
      target.namedChildren.find(
        (child) => child.type !== 'comment' && child.type !== 'type_arguments',
      ) ?? null;
  }
  return target;
}

export function firstWriteIndex(writes: readonly SyntaxNode[], start: number): number {
  let low = 0;
  let high = writes.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (writes[mid].startIndex < start) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function containsNode(outer: SyntaxNode, inner: SyntaxNode): boolean {
  return outer.startIndex <= inner.startIndex && inner.endIndex <= outer.endIndex;
}

function branchContainsUse(parent: SyntaxNode, use: SyntaxNode, operator?: string) {
  const yes = parent.childForFieldName('consequence');
  const no = parent.childForFieldName('alternative');
  return (
    (operator !== '||' && !!yes && containsNode(yes, use)) ||
    (operator !== '&&' && !!no && containsNode(no, use))
  );
}

/** A true conjunction (or a false disjunction) evaluated every operand. */
function conditionProvesWrite(write: SyntaxNode, use: SyntaxNode): boolean {
  let operand = write;
  let operator: string | undefined;
  for (let parent = operand.parent; parent; parent = parent.parent) {
    if (parent.type === 'if_statement' || parent.type === 'ternary_expression') {
      return (
        parent.childForFieldName('condition')?.id === operand.id &&
        branchContainsUse(parent, use, operator)
      );
    }
    if (parent.type === 'parenthesized_expression') {
      operand = parent;
      continue;
    }
    if (parent.type !== 'binary_expression') return false;
    const op = parent.childForFieldName('operator')?.type;
    if ((op !== '&&' && op !== '||') || (operator && operator !== op)) return false;
    const right = parent.childForFieldName('right');
    if (right && right.id !== operand.id && containsNode(right, use)) return true;
    operator = op;
    operand = parent;
  }
  return false;
}

/** The RHS has executed on every path to the use inside this statement list. */
export function reachesUse(write: SyntaxNode, use: SyntaxNode): boolean {
  if (write.endIndex > use.startIndex) return false;
  for (let parent = write.parent; parent; parent = parent.parent) {
    switch (parent.type) {
      case 'sequence_expression':
      case 'statement_block':
        if (containsNode(parent, use)) return true;
        break;
      case 'expression_statement':
      case 'parenthesized_expression':
        break;
      case 'binary_expression':
      case 'if_statement':
      case 'ternary_expression':
        return conditionProvesWrite(write, use);
      default:
        return false;
    }
  }
  return false;
}

export function crossesLoopWrite(
  use: SyntaxNode,
  write: SyntaxNode,
  writes: readonly SyntaxNode[],
  guard: WriteRegion,
): boolean {
  for (
    let ancestor = use.parent;
    ancestor && ancestor.id !== guard.consequence.id;
    ancestor = ancestor.parent
  ) {
    if (
      !['for_statement', 'for_in_statement', 'while_statement', 'do_statement'].includes(
        ancestor.type,
      ) ||
      containsNode(ancestor, write)
    )
      continue;
    const first = writes[firstWriteIndex(writes, ancestor.startIndex)];
    if (first && containsNode(ancestor, first)) return true;
  }
  return false;
}

export function receiverAssignmentKind(
  use: SyntaxNode,
  write: SyntaxNode,
  writes: readonly SyntaxNode[],
  guard: WriteRegion,
): 'iteration' | 'assignment' | undefined {
  if (crossesLoopWrite(use, write, writes, guard)) return;
  const iteration =
    write.type === 'for_in_statement' &&
    write.childForFieldName('operator')?.type === 'of' &&
    write.childForFieldName('body');
  if (
    iteration
      ? !containsNode(iteration, use)
      : write.type !== 'assignment_expression' || !reachesUse(write, use)
  )
    return;
  if (!isValueIdentifier(unwrapWriteTarget(write.childForFieldName('left'), false))) return;
  return iteration ? 'iteration' : 'assignment';
}

/** The traversal appends writes in source order. Looking back from each
 * use must not rescan later assignments to the same parameter. */
export function latestWrite(writes: readonly SyntaxNode[], use: SyntaxNode) {
  return writes[firstWriteIndex(writes, use.startIndex) - 1];
}

/** Match direct writes in a branch. Nested decisions require their own proof. */
export function argumentBranch(write: SyntaxNode) {
  if (write.type !== 'assignment_expression' || !isValueIdentifier(write.childForFieldName('left')))
    return;
  return expressionBranch(write);
}

export function expressionBranch(write: SyntaxNode) {
  let branch = write.parent;
  if (branch?.type !== 'expression_statement') return;
  if (branch.parent?.type === 'statement_block') branch = branch.parent;
  const parent = branch.parent;
  const alternate = parent?.type === 'else_clause';
  const statement = alternate ? parent.parent : parent;
  if (statement?.type !== 'if_statement') return;
  const other = statement.childForFieldName(alternate ? 'consequence' : 'alternative');
  return { statement, alternate, branch, opposite: alternate ? other : other?.lastNamedChild };
}

export interface ArgumentPaths {
  /** No reachable predecessor. The compiler uses the declared type at this site. */
  unreachable?: true;
  prior?: SyntaxNode;
  written?: SyntaxNode;
  earlier?: SyntaxNode;
  retained?: ArgumentGuard;
}

export function logicalChain(expression: SyntaxNode, operator: string) {
  let chain = expression;
  let parent = outerParenthesizedExpression(chain).parent;
  while (
    parent?.type === 'binary_expression' &&
    parent.childForFieldName('operator')?.type === operator &&
    unwrapWriteTarget(parent.childForFieldName('left'), false)?.id === chain.id
  ) {
    chain = parent;
    parent = outerParenthesizedExpression(chain).parent;
  }
  return { chain, parent };
}

export function logicalWrite(write: SyntaxNode) {
  if (!isValueIdentifier(write.childForFieldName('left'))) return;
  const compound = write.type === 'augmented_assignment_expression';
  const expression = compound ? write : outerParenthesizedExpression(write).parent;
  if (!expression || (!compound && expression.type !== 'binary_expression')) return;
  const operator = expression.childForFieldName('operator')?.type;
  if (!operator || !['||', '&&', '??', '||=', '&&=', '??='].includes(operator)) return;
  if (!compound && unwrapWriteTarget(expression.childForFieldName('right'), false)?.id !== write.id)
    return;
  const test = unwrapWriteTarget(expression.childForFieldName('left'), false);
  if (test) return { test, operator, expression };
}

const loopTypes = new Set(['while_statement', 'do_statement', 'for_statement', 'for_in_statement']);

function reachesTransfer(parent: SyntaxNode, child: SyntaxNode) {
  if (
    ['statement_block', 'else_clause', 'try_statement', 'finally_clause', 'catch_clause'].includes(
      parent.type,
    )
  )
    return true;
  if (parent.type !== 'if_statement') return;
  const test = unwrapWriteTarget(parent.childForFieldName('condition'), false);
  return test?.type !== (child.type === 'else_clause' ? 'true' : 'false');
}

function sameLabel(owner: SyntaxNode, label: SyntaxNode) {
  return (
    canonicalTypeScriptName(owner.childForFieldName('label')?.text ?? '') ===
    canonicalTypeScriptName(label.text)
  );
}

function loopStatement(loop: SyntaxNode, label?: SyntaxNode | null) {
  let outer = loop;
  for (let parent = outer.parent; parent; parent = outer.parent) {
    const owner =
      parent.type === 'statement_block' && singleBranch(parent)?.id === outer.id
        ? parent.parent
        : parent;
    if (owner?.type !== 'labeled_statement') break;
    outer = owner;
    if (label && sameLabel(outer, label)) return outer;
  }
  return label ? undefined : outer;
}

function loopReachesUse(loop: SyntaxNode, use: SyntaxNode) {
  if (reachesUse(loop, use)) return true;
  const outer = loopStatement(loop);
  return outer && outer.id !== loop.id && reachesUse(outer, use);
}

function crossesControl(
  parent: SyntaxNode,
  child: SyntaxNode,
  exit: SyntaxNode,
  label: SyntaxNode | null,
) {
  if (parent.type === 'labeled_statement') return !label || !sameLabel(parent, label);
  if (loopTypes.has(parent.type))
    return (
      !!label &&
      (parent.type === 'do_statement' ||
        unwrapWriteTarget(parent.childForFieldName('condition'), false)?.type !== 'false')
    );
  if (parent.type.startsWith('switch_')) return !!label || exit.type === 'continue_statement';
  return reachesTransfer(parent, child);
}

// An unlabelled transfer stops at the nearest applicable control statement.
// A label identifies the target even across another loop or switch.
function exitsLoop(exit: SyntaxNode, body: SyntaxNode, terminated: ReadonlyMap<number, number>) {
  const label = exit.childForFieldName('label');
  for (let child = exit; child.id !== body.id; ) {
    const parent = child.parent;
    if (!parent) return;
    const end = terminated.get(parent.id);
    if (end !== undefined && end <= exit.startIndex) return false;
    const reached = crossesControl(parent, child, exit, label);
    if (!reached) return reached;
    child = parent;
  }
  if (!label || (body.parent && loopStatement(body.parent, label))) return true;
}

// Overload selection uses TypeScript's flow at the transfer. A later write
// in a finally clause is not the input to an earlier break.
function reachesExit(write: SyntaxNode, exit: SyntaxNode) {
  if (reachesUse(write, exit)) return true;
  const finalizer = write.parent?.parent?.parent;
  return (
    finalizer?.type === 'finally_clause' && !!finalizer.parent && reachesUse(finalizer.parent, exit)
  );
}

const abruptStatements = [
  'break_statement',
  'continue_statement',
  'return_statement',
  'throw_statement',
];

function leavesOwner(parent: SyntaxNode, child: SyntaxNode) {
  if (parent.type === 'if_statement')
    return (
      child.type === 'else_clause' && terminatesBranch(parent.childForFieldName('consequence'))
    );
  if (parent.type === 'try_statement')
    return child.type === 'finally_clause' || !parent.childForFieldName('handler');
  return (
    parent.type === 'statement_block' ||
    parent.type === 'else_clause' ||
    parent.type === 'finally_clause'
  );
}

function recordTermination(node: SyntaxNode, terminated: Map<number, number>) {
  for (let parent = node.parent; parent && leavesOwner(parent, node); parent = parent.parent) {
    if (parent.type === 'statement_block') {
      if (terminated.has(parent.id)) return;
      // A finally clause still executes inside an otherwise terminal try.
      terminated.set(parent.id, node.endIndex);
    }
    node = parent;
  }
}

// Multiple bindings and reads can share one loop. Cache only syntax evidence,
// keeping the active write list and use position out of the cache.
const transfersByBody = new WeakMap<SyntaxNode, readonly SyntaxNode[]>();

// Tree-sitter yields transfers in source order. Once a statement block
// terminates, later transfers in that same block are unreachable.
function loopTransfers(body: SyntaxNode) {
  const cached = transfersByBody.get(body);
  if (cached) return cached;
  const terminated = new Map<number, number>();
  const transfers: SyntaxNode[] = [];
  for (const node of body.descendantsOfType(abruptStatements)) {
    if (node.type === 'break_statement' || node.type === 'continue_statement') {
      const reaches = exitsLoop(node, body, terminated);
      if (reaches === undefined) return;
      if (reaches) transfers.push(node);
    }
    recordTermination(node, terminated);
  }
  transfersByBody.set(body, transfers);
  return transfers;
}

function reachesAfterBranch(statement: SyntaxNode, exit: SyntaxNode) {
  if (reachesUse(statement, exit)) return true;
  const clause = statement.parent?.parent;
  const attempt =
    clause?.type === 'catch_clause' || clause?.type === 'finally_clause' ? clause.parent : clause;
  if (attempt?.type !== 'try_statement') return false;
  const finalizer = attempt.childForFieldName('finalizer');
  return reachesUse(attempt, exit) || (finalizer && containsNode(finalizer, exit));
}

/** Which value reaches the continuation of a direct assignment branch? */
export function branchEffect(path: NonNullable<ReturnType<typeof expressionBranch>>) {
  const condition = unwrapWriteTarget(path.statement.childForFieldName('condition'), false);
  if (!condition) return;
  const constant = condition.type === 'true' || condition.type === 'false';
  if (terminatesBranch(path.branch) || (constant && (condition.type === 'true') === path.alternate))
    return 'prior';
  if (!singleBranch(path.branch)) return;
  return constant || terminatesBranch(path.opposite ?? null) ? 'written' : 'conditional';
}

function branchExit(
  path: NonNullable<ReturnType<typeof argumentBranch>>,
  value: SyntaxNode,
  prior: SyntaxNode | undefined,
  exit: SyntaxNode,
): ArgumentPaths | undefined {
  if (path.opposite && containsNode(path.opposite, exit)) return { prior };
  if (!reachesAfterBranch(path.statement, exit)) return;
  const effect = branchEffect(path);
  if (effect === 'prior') return { prior };
  if (effect === 'written') return { prior: value };
  if (effect === 'conditional') return { prior, written: value };
}

function exitPaths(
  body: SyntaxNode,
  writes: readonly SyntaxNode[],
  exit: SyntaxNode,
): ArgumentPaths | undefined {
  const source = latestWrite(writes, exit);
  if (!source || !containsNode(body, source)) return {};
  const value = source.childForFieldName('right');
  if (source.type !== 'assignment_expression' || !value) return;
  if (reachesExit(source, exit)) return { prior: value };
  const path = argumentBranch(source);
  if (!path) return;
  const earlier = latestWrite(writes, source);
  if (!earlier || !containsNode(body, earlier)) return branchExit(path, value, undefined, exit);
  const prior = earlier.childForFieldName('right');
  if (earlier.type !== 'assignment_expression' || !prior) return;
  if (
    !reachesExit(earlier, exit) &&
    !(path.opposite && argumentBranch(earlier)?.branch.id === path.opposite.id)
  )
    return;
  return branchExit(path, value, prior, exit);
}

function loopOutput(
  body: SyntaxNode,
  writes: readonly SyntaxNode[],
  entered: boolean,
  repeats: boolean,
): ArgumentPaths | undefined {
  const exits = loopTransfers(body);
  if (!exits) return;
  const values = new Map<number, SyntaxNode>();
  let retained = !entered;
  for (const exit of exits) {
    if (repeats && exit.type === 'continue_statement') continue;
    const paths = exitPaths(body, writes, exit);
    if (!paths) return;
    retained ||= !paths.prior;
    if (paths.prior) values.set(paths.prior.id, paths.prior);
    if (paths.written) values.set(paths.written.id, paths.written);
    if (values.size > 2) return;
  }
  const [first, second] = values.values();
  if (retained) return { written: first, earlier: second };
  return first ? { prior: first, written: second } : { unreachable: true };
}

function terminalLoop(body: SyntaxNode) {
  let stop = branchTail(body);
  if (stop?.type === 'try_statement' && !stop.childForFieldName('handler'))
    stop = branchTail(stop.childForFieldName('body'));
  return stop?.type === 'return_statement' || stop?.type === 'throw_statement';
}

function outerLoopBody(body: SyntaxNode) {
  const parent = body.parent;
  if (parent && loopTypes.has(parent.type)) return { loop: parent, body };
  const attempt =
    parent?.type === 'finally_clause' || parent?.type === 'catch_clause' ? parent.parent : parent;
  if (attempt?.type !== 'try_statement') return;
  const block = attempt.parent;
  body = block?.type === 'statement_block' ? block : attempt;
  const loop = body.parent;
  if (loop && loopTypes.has(loop.type)) return { loop, body };
}

function loopContinuation(
  loop: SyntaxNode,
  body: SyntaxNode,
  written: SyntaxNode | undefined,
  writes: readonly SyntaxNode[],
) {
  const condition = unwrapWriteTarget(loop.childForFieldName('condition'), false);
  if (condition?.type === 'false' && loop.type !== 'do_statement') return {};
  const entered = mustEnterLoop(loop, condition);
  if (terminalLoop(body)) {
    // A continue can only leave the loop if its condition can become false.
    const repeats = entered && (loop.type !== 'do_statement' || condition?.type === 'true');
    return loopOutput(body, writes, entered, repeats);
  }
  if (!written) return;
  if (!entered) return { written };
  const statement = written.parent?.parent;
  const first = body.id === statement?.id || body.firstNamedChild?.id === statement?.id;
  return first ? { prior: written } : { written };
}

/** Retain only writes that can flow past their enclosing control statement. */
export function loopPaths(
  write: SyntaxNode,
  use: SyntaxNode,
  writes: readonly SyntaxNode[],
): ArgumentPaths | undefined {
  if (write.type !== 'assignment_expression' || !isValueIdentifier(write.childForFieldName('left')))
    return;
  const statement = write.parent;
  if (statement?.type !== 'expression_statement') return;
  const block = statement.parent;
  const direct = block?.type === 'statement_block' ? block : statement;
  const enclosing = outerLoopBody(direct);
  if (!enclosing) return;
  const { loop, body } = enclosing;
  const written = write.childForFieldName('right');
  if (!written) return;
  if (containsNode(body, use))
    return body === direct ? loopInput(body, use, write, writes) : undefined;
  return afterLoop(loop, body, use, writes, body === direct ? written : undefined);
}

function afterLoop(
  loop: SyntaxNode,
  body: SyntaxNode,
  use: SyntaxNode,
  writes: readonly SyntaxNode[],
  written?: SyntaxNode,
): ArgumentPaths | undefined {
  if (!loopReachesUse(loop, use)) return;
  const paths: ArgumentPaths | undefined = loopContinuation(loop, body, written, writes);
  if (!paths || paths.unreachable || paths.prior) return paths;
  const before = latestWrite(writes, loop);
  if (!before) return paths;
  const prior = before.childForFieldName('right');
  if (before.type === 'assignment_expression' && prior && reachesUse(before, loop))
    return { ...paths, prior };
}

function mustEnterLoop(loop: SyntaxNode, condition: SyntaxNode | null) {
  if (loop.type === 'do_statement' || condition?.type === 'true') return true;
  return loop.type === 'for_statement' && (!condition || condition.type === 'empty_statement');
}

/** A read before the first write can see the last completed iteration. */
function loopInput(
  body: SyntaxNode,
  use: SyntaxNode,
  write: SyntaxNode,
  writes: readonly SyntaxNode[],
): ArgumentPaths | undefined {
  if (use.endIndex > write.startIndex) return;
  const last = writes[firstWriteIndex(writes, body.endIndex) - 1];
  if (!last || !containsNode(body, last)) return;
  if (last.id !== write.id && last.parent?.parent?.id !== body.id) return;
  const final = last.childForFieldName('right');
  if (!final) return;
  return terminatesBranch(body) && body.lastNamedChild?.type !== 'continue_statement'
    ? {}
    : { written: final };
}

/** A nested conditional may leave a mutable boolean unchanged on one
 * path and assign a literal on another. Match the leaves to the recorded
 * writes so a shadowed binding, call or compound assignment can't enter
 * the join. Only follow two levels of single-statement branches. */
export function booleanAssignments(
  write: SyntaxNode,
  writes: readonly SyntaxNode[],
  use: SyntaxNode,
  initial: SyntaxNode,
  name: string,
) {
  const branch = argumentBranch(write);
  if (!branch) return;
  const root = enclosingDecision(branch.statement, use);
  if (!root) return;
  const previous = latestWrite(writes, root);
  if (previous && (previous.type !== 'assignment_expression' || !reachesUse(previous, root)))
    return;
  const input = previous ? previous.childForFieldName('right') : initial;
  if (input?.type !== 'true' && input?.type !== 'false') return;
  return booleanArm(root, 2, input.type, name, writes);
}

function enclosingDecision(statement: SyntaxNode, use: SyntaxNode) {
  if (reachesUse(statement, use)) return statement;
  const block = statement.parent?.type === 'statement_block' ? statement.parent : statement;
  const parent = block.parent;
  const outer = parent?.type === 'else_clause' ? parent.parent : parent;
  if (outer?.type === 'if_statement' && reachesUse(outer, use)) return outer;
}

function booleanArm(
  branch: SyntaxNode,
  depth: number,
  input: string,
  name: string,
  writes: readonly SyntaxNode[],
): string | undefined {
  const node = singleBranch(branch);
  if (!node) return;
  if (node.type === 'expression_statement') return booleanWrite(node, writes);
  if (node.type !== 'if_statement' || depth === 0) return;
  const condition = unwrapWriteTarget(node.childForFieldName('condition'), false);
  const yes = node.childForFieldName('consequence');
  const no = node.childForFieldName('alternative')?.lastNamedChild;
  if (!condition || !yes) return;
  const fallback = booleanInput(condition, name, input, false);
  if (!fallback) return;
  const taken = booleanInput(condition, name, input, true);
  if (!taken) return;
  const assigned = booleanArm(yes, depth - 1, taken, name, writes);
  if (condition.type === 'true') return assigned;
  const other = no ? booleanArm(no, depth - 1, fallback, name, writes) : fallback;
  if (condition.type === 'false' || assigned === 'never') return other;
  if (other === 'never' || assigned === other) return assigned;
  if (assigned && other) return 'boolean';
}

function singleBranch(branch: SyntaxNode) {
  if (branch.type !== 'statement_block') return branch;
  if (branch.namedChildCount === 1) return branch.firstNamedChild;
}

function booleanWrite(node: SyntaxNode, writes: readonly SyntaxNode[]) {
  const assignment = node.firstNamedChild;
  if (
    assignment?.type !== 'assignment_expression' ||
    !isValueIdentifier(assignment.childForFieldName('left'))
  )
    return;
  if (writes[firstWriteIndex(writes, assignment.startIndex)]?.id !== assignment.id) return;
  const type = assignment.childForFieldName('right')?.type;
  if (type === 'true' || type === 'false') return type;
}

function booleanInput(condition: SyntaxNode, name: string, input: string, taken: boolean) {
  if (condition.type === 'true' || condition.type === 'false') return input;
  const negate = condition.childForFieldName('operator')?.type === '!';
  const test = negate
    ? unwrapWriteTarget(condition.childForFieldName('argument'), false)
    : condition;
  if (!isValueIdentifier(test)) return;
  if (canonicalTypeScriptName(test.text) !== name) return input;
  return String(taken !== negate) === input ? input : 'never';
}

export function nestedPaths(
  statement: SyntaxNode,
  use: SyntaxNode,
  write: SyntaxNode,
  typed: boolean,
  writes: readonly SyntaxNode[],
): ArgumentPaths | undefined {
  const parent = statement.parent;
  const block = parent?.type === 'statement_block' ? parent : statement;
  const enclosing = outerLoopBody(block);
  if (enclosing && terminalLoop(enclosing.body))
    return afterLoop(enclosing.loop, enclosing.body, use, writes);
  const prior = latestWrite(writes, write);
  const outer = block.parent;
  if (!outer || !reachesUse(outer, use)) return;
  if (outer.type !== 'while_statement' && !(typed && outer.type === 'if_statement')) return;
  if (outer.childForFieldName('alternative')) return;
  const condition = unwrapWriteTarget(outer.childForFieldName('condition'), false);
  const inner = unwrapWriteTarget(statement.childForFieldName('condition'), false);
  if (prior && (prior.type !== 'assignment_expression' || !reachesUse(prior, outer))) return;
  const previous = prior?.childForFieldName('right') ?? undefined;
  if (
    condition?.type === 'false' ||
    (inner?.type === 'false' && !statement.childForFieldName('alternative'))
  )
    return { prior: previous };
  const written = write.childForFieldName('right');
  if (!written) return;
  if (condition?.type === 'true' && inner?.type === 'true') return { prior: written };
  return { prior: previous, written };
}

export function independentTest(condition: SyntaxNode | null, name: string) {
  let node = unwrapWriteTarget(condition, false);
  if (node?.childForFieldName('operator')?.type === '!')
    node = unwrapWriteTarget(node.childForFieldName('argument'), false);
  return node?.type === 'identifier' && canonicalTypeScriptName(node.text) !== name;
}

/** A previous optional write with an independent test retains the input
 * union. Two different boolean writes can widen a literal initializer. */
export function adjacentBranches(
  prior: SyntaxNode | undefined,
  statement: SyntaxNode,
  condition: SyntaxNode,
  written: SyntaxNode,
  writes: readonly SyntaxNode[],
  region: { readonly name: string },
): ArgumentPaths | undefined {
  if (!prior || latestWrite(writes, prior) || !independentTest(condition, region.name)) return;
  const path = argumentBranch(prior);
  if (!path || path.opposite || path.statement.id !== statement.previousNamedSibling?.id) return;
  if (!independentTest(path.statement.childForFieldName('condition'), region.name)) return;
  if (terminatesBranch(path.branch)) return { written };
  const earlier = prior.childForFieldName('right');
  if (earlier && primitiveInitializerType(earlier)) return { written, earlier };
}

export function priorArgument(
  prior: SyntaxNode | undefined,
  use: SyntaxNode,
  statement: SyntaxNode,
  opposite: SyntaxNode | null | undefined,
  writes: readonly SyntaxNode[],
  guard: WriteRegion,
) {
  if (!prior) return;
  if (containsNode(statement, prior)) {
    const path = argumentBranch(prior);
    if (!path || path.branch.id !== opposite?.id) return null;
  } else if (receiverAssignmentKind(use, prior, writes, guard) !== 'assignment') return null;
  return prior.childForFieldName('right');
}

export function assignedPaths(right: SyntaxNode): ArgumentPaths | undefined {
  const value = unwrapWriteTarget(right, false);
  if (value?.type !== 'ternary_expression') return { prior: right };
  const condition = unwrapWriteTarget(value.childForFieldName('condition'), false);
  const yes = value.childForFieldName('consequence');
  const no = value.childForFieldName('alternative');
  if (!yes || !no) return;
  if (condition?.type === 'true') return { prior: yes };
  if (condition?.type === 'false') return { prior: no };
  return { prior: yes, written: no };
}

function branchTail(node: SyntaxNode | null) {
  if (node?.type === 'statement_block') node = node.lastNamedChild;
  while (node?.isExtra) node = node.previousNamedSibling;
  return node;
}

export function terminatesBranch(node: SyntaxNode | null): boolean {
  node = branchTail(node);
  return !!node && abruptStatements.includes(node.type);
}
