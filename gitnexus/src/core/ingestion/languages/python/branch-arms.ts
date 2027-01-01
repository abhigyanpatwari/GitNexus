/**
 * Branches around the rebinding of a parameter (#4483) or of a reused `with`
 * target.
 *
 * Python variables are function-scoped, so a local that reuses a parameter's
 * name owns it from its declaration on. Inside one arm of an `if`/`elif`/
 * `else`, `match` or `try` chain that also covered the later arms, which can
 * never run after it, and the code after the statement that joins the arms,
 * which runs whether or not the arm did. So the rebinding's type fact
 * (`captures.ts`) is confined to its arm and continues untyped after the
 * join, unless every arm of a branch that always runs one, and reaches the
 * join, ends by rebinding the name the same way; its name claim
 * (`lexical-bindings.ts`) is hidden from the later arms. A loop body may run
 * zero times, so a rebinding in it, or of the loop's target, continues
 * untyped after the body; a `break` skips the loop's `else`, so its
 * rebinding continues untyped after the loop. A `try` body may stop before
 * its rebinding, so its handlers and `finally` read the name untyped; so may
 * a potentially suppressing context manager’s body, so the name continues untyped after
 * it. An arm that ends with `return`, `raise` or `break` never reaches its
 * join; the rebinding continues only where the jump lands, in the handlers
 * and `finally` of each `try` body it leaves, and in the `finally` of each
 * `try` whose handler or `else` it leaves. Something before the
 * jump can raise instead, so it lands in each `suppress` body it leaves too.
 * One that ends with `continue` reaches the joins inside its loop untyped,
 * through the loop's later iterations.
 */
import type Parser from 'tree-sitter';
import type { CaptureMatch } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { computePythonArityMetadata } from './arity-metadata.js';
import {
  pythonBindingScope,
  pythonValueBindingsInScope,
  pythonWrittenScope,
} from './builtin-descriptors.js';
import {
  guardedBindingArm,
  loopReentry,
  managerCompletion,
  walrusBranches,
} from './branch-flow.js';
import { splitImportStatement } from './import-decomposer.js';

/** One branch around a rebinding: the arm holding it, and the node whose end joins the branch. */
export interface BranchArm {
  readonly arm: SyntaxNode;
  readonly join: SyntaxNode;
  /** Later arms follow `arm` that never run after it: from the end of `arm` to the end of `join`. */
  readonly followed: boolean;
  /** The operand or suite cannot run. It contributes no store. */
  readonly skipped?: true;
  /** Every path reaching the continuation holds this pattern capture. */
  readonly definite?: true;
  /** When the branch always runs one of its arms and each one that reaches
   *  the join ends by assigning the name (see `settlingAssignments`): those
   *  assignments, one per such arm. */
  readonly settledBy?: readonly SyntaxNode[];
  /** With `settledBy`: does the branch bind `name`? Then the same text in
   *  two arms need not name the same type. */
  readonly rebinds?: (name: string) => boolean;
  /** The rebinding never reaches the end of `join`: this arm, or one inside
   *  it, ends with a jump that lands past it. A `continue` does not escape
   *  the joins inside its loop: the loop's later iterations run the rest of
   *  the body with the rebinding's value, so it reaches them untyped. A
   *  `try` body's handlers and `finally` still follow the jump. */
  readonly escapes?: true;
  /** With `escapes`, out of an `except` handler or the `else`: the `finally`
   *  the jump runs on its way past it. From the end of `join` to the end of
   *  this node the name may hold the rebinding's value. */
  readonly final?: SyntaxNode;
  /** Such a jump lands here (a loop for `break`/`continue`, a `try` with a
   *  handler that finishes normally or ends with `break`/`continue`, a
   *  `suppress`, a `finally` that goes on into the loop around it): the
   *  name continues untyped after the arm. */
  readonly landed?: true;
  /** The arm is a `try` body, which a handler or `finally` can follow after
   *  only part of it ran; `join` is the `try` statement. */
  readonly tryBody?: TryBody;
  /** The arm is a loop body that runs again with the rebinding's value (it
   *  reaches the body's end or a `continue`, and the loop's target does not
   *  rebind the name): from the end of this node, where each iteration
   *  starts, to the end of the body, the name may hold either value. */
  readonly loopsFrom?: SyntaxNode;
}

/** The clauses after a `try` body that holds a rebinding. */
export interface TryBody {
  /** The last `except` handler. */
  readonly handlers?: SyntaxNode;
  readonly orElse?: SyntaxNode;
  readonly final?: SyntaxNode;
  /** Past the `try`: `typed` when only a completed body reaches it,
   *  `untyped` when a handler that finishes normally can, `undefined` when
   *  the `else` or `finally` binds the name and decides. */
  readonly after?: 'typed' | 'untyped';
  /** The rebinding is the body's last binding of the name, so a completed
   *  body leaves its value; otherwise the later binding decides. */
  readonly lastWrite: boolean;
}

/** How a statement leaves the block that ends with it. */
type Jump = 'return' | 'raise' | 'break' | 'continue';

const JUMPS: ReadonlyMap<string, Jump> = new Map([
  ['return_statement', 'return'],
  ['raise_statement', 'raise'],
  ['break_statement', 'break'],
  ['continue_statement', 'continue'],
]);

/**
 * A branching statement: its arms, in source order, and the node whose end
 * joins them. An arm is read by its end, so the last of several nodes that
 * hold one arm stands for it.
 */
interface Branch {
  /** `loop`: one arm, a loop body that may run zero times or repeat.
   *  `try`: one arm, a `try` body; `join` is the statement.
   *  `suppress`: one arm, a `with suppress(...)` body that a suppressed
   *  exception can leave after only part of it ran. */
  readonly kind: 'arms' | 'loop' | 'try' | 'suppress';
  readonly arms: readonly SyntaxNode[];
  readonly join: SyntaxNode;
  /** Every path through the branch runs one of its arms. */
  readonly exhaustive: boolean;
  /** The `finally` of the `try` the branch belongs to: it runs after a jump out of an arm too. */
  readonly final?: SyntaxNode;
  /** For `try`: the statement's `except` handlers and `else`. */
  readonly handlers?: readonly SyntaxNode[];
  readonly orElse?: SyntaxNode;
  /** For `loop`: each iteration starts after this node (the `for` iterable,
   *  the `while` keyword: its condition runs again). */
  readonly top?: SyntaxNode;
  /** A non-throwing store at entry to an otherwise interruptible with-suite. */
  firstWrite?: SyntaxNode;
  readonly manager?: SyntaxNode;
  interruptible?: boolean;
  /** For a `for` loop: its target, which every iteration binds first. */
  readonly target?: SyntaxNode;
  // Per-branch results, computed once (#4483 review: they were recomputed per rebinding).
  jumps?: readonly (Jump | undefined)[];
  reentry?: SyntaxNode | null;
  settled?: Map<string, SyntaxNode[] | null>;
  rebound?: Map<string, boolean>;
  tryBodies?: Map<
    string,
    { readonly body: Omit<TryBody, 'lastWrite'>; readonly last?: SyntaxNode }
  >;
}

/** The arm at `index` of `branch`. */
interface HeldArm {
  readonly branch: Branch;
  readonly index: number;
}

/** A node that changes which arms hold the declarations inside it. */
interface Region {
  readonly node: SyntaxNode;
  readonly children: Region[];
  /** The arms of branches that this node holds, innermost first. */
  readonly arms?: readonly HeldArm[];
  /** A function: the arms around it do not hold its declarations. */
  readonly fn?: true;
  parameterNames?: ReadonlySet<string>;
  /** Per name, the value bindings the function owns, in source order. */
  valueBindings?: Map<string, ValueBindings>;
}

/** A function's value bindings of one name, in source order, with their start offsets. */
interface ValueBindings {
  readonly nodes: readonly SyntaxNode[];
  readonly starts: readonly number[];
}

/** Per parse tree: the module region, and each `for` loop's own body arm (its target's first). */
interface TreeRegions {
  readonly root: Region;
  readonly loops: ReadonlyMap<number, HeldArm>;
}

/** Nodes that can hold statements; arms are found only through these. */
const STATEMENT_CONTAINERS = new Set([
  'module',
  'block',
  'decorated_definition',
  'function_definition',
  'class_definition',
  'if_statement',
  'elif_clause',
  'else_clause',
  'for_statement',
  'while_statement',
  'with_statement',
  'try_statement',
  'except_clause',
  'finally_clause',
  'match_statement',
  'case_clause',
]);

const regionMemo = new WeakMap<Parser.Tree, TreeRegions>();

function regionKind(node: SyntaxNode, arms: HeldArm[] | undefined) {
  if (arms !== undefined) return { arms };
  if (node.type === 'function_definition') return { fn: true as const };
  if (node.type === 'class_definition') return {};
  return undefined;
}

function appendPythonRegion(
  node: SyntaxNode,
  pendingArms: Map<number, HeldArm[]>,
  loops: Map<number, HeldArm>,
): void {
  for (const [holder, arm] of branchArmsOf(node)) {
    const held = pendingArms.get(holder.id);
    if (held === undefined) pendingArms.set(holder.id, [arm]);
    else held.push(arm);
    if (node.type === 'for_statement' && arm.branch.kind === 'loop') loops.set(node.id, arm);
  }
}

/**
 * tree-sitter nodes have no parent pointer: each `.parent` walks down from the
 * root, so climbing from every declaration cost O(depth^2). One walk per tree
 * over its statements records each function, class and arm from above; each
 * lookup then descends that small region tree.
 */
function regionsFor(tree: Parser.Tree): TreeRegions {
  const memo = regionMemo.get(tree);
  if (memo !== undefined) return memo;
  const root: Region = { node: tree.rootNode, children: [] };
  const loops = new Map<number, HeldArm>();
  const pendingArms = new Map<number, HeldArm[]>();
  // An explicit stack: statement nesting is input-controlled.
  const tasks: Array<{ node: SyntaxNode; region: Region }> = [
    { node: tree.rootNode, region: root },
  ];
  for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
    const { node } = task;
    let { region } = task;
    const arms = pendingArms.get(node.id);
    const kind = regionKind(node, arms);
    if (kind !== undefined) {
      // Visited in source order, so each region's children are sorted.
      const child: Region = { node, children: [], ...kind };
      region.children.push(child);
      region = child;
    }
    appendPythonRegion(node, pendingArms, loops);
    const children = node.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (STATEMENT_CONTAINERS.has(child.type)) tasks.push({ node: child, region });
    }
  }
  const regions: TreeRegions = { root, loops };
  regionMemo.set(tree, regions);
  return regions;
}

/** The region among sorted, disjoint `regions` that holds `node`. */
function regionHolding(regions: readonly Region[], node: SyntaxNode): Region | undefined {
  let low = 0;
  let high = regions.length - 1;
  let found: Region | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (regions[mid].node.startIndex <= node.startIndex) {
      found = regions[mid];
      low = mid + 1;
    } else high = mid - 1;
  }
  return found !== undefined && node.endIndex <= found.node.endIndex ? found : undefined;
}

/** `bindingBranchArms` for a declaration that rebinds a parameter of its
 * function; empty for any other. A class body binds no parameter of its function. */
export function parameterBranchArms(declaration: SyntaxNode, name: string): BranchArm[] {
  const position = positionOf(declaration);
  return isParameterOf(position.owner, name) ? branchArmsAt(position, declaration, name) : [];
}

/** The branches around `declaration`, which binds `name`, innermost first
 * (nested arms end in that order too). */
export function bindingBranchArms(declaration: SyntaxNode, name: string): BranchArm[] {
  return branchArmsAt(positionOf(declaration), declaration, name);
}

/** The function, class or module that owns a declaration, and the arms in it
 * that hold the declaration, innermost first. */
interface DeclarationPosition {
  readonly owner: Region;
  readonly arms: readonly HeldArm[];
}

function positionOf(declaration: SyntaxNode): DeclarationPosition {
  const { root, loops } = regionsFor(declaration.tree);
  let owner = root;
  let arms: HeldArm[] = [];
  for (
    let region = regionHolding(root.children, declaration);
    // A nested `def` or `class` is declared in the regions around it.
    region !== undefined && region.node.id !== declaration.id;
    region = regionHolding(region.children, declaration)
  ) {
    // Regions are walked from the outside in.
    if (region.arms !== undefined) {
      arms.unshift(...region.arms);
      continue;
    }
    owner = region;
    arms = [];
  }
  // A `for` loop (the declaration of its target) binds the target in its own
  // body first: the body may run zero times.
  const ownLoop = loops.get(declaration.id);
  if (ownLoop !== undefined) arms.unshift(ownLoop);
  return { owner, arms };
}

function isParameterOf(owner: Region, name: string): boolean {
  if (owner.fn !== true) return false;
  owner.parameterNames ??= new Set(computePythonArityMetadata(owner.node).parameterNames);
  return owner.parameterNames.has(name);
}

function branchArmsAt(
  { owner, arms }: DeclarationPosition,
  declaration: SyntaxNode,
  name: string,
): BranchArm[] {
  const splits = walrusBranches(
    declaration,
    name,
    owner.node,
    (expression, read) => lastBindingWithin(valueBindingsOf(owner, read), expression) !== undefined,
  );
  if (splits[0]?.skipped) return splits;
  const state: JumpState = {};
  for (const held of arms) {
    const arm = held.branch.arms[held.index];
    if (!arm || !interruptibleArm(held.branch)) continue;
    const guarded = guardedBindingArm(arm, declaration);
    if (guarded?.skipped) return [guarded];
    splits.push(guarded ?? statementArm(owner, held, arm, declaration, name, state));
  }
  return splits;
}

interface JumpState {
  escaping?: Jump;
  carried?: Jump;
}

function jumpFromArm({ branch, index }: HeldArm, state: JumpState): Jump | undefined {
  let jump = state.escaping ?? jumpsOf(branch)[index];
  if (branch.kind === 'loop' && state.carried !== undefined) {
    if (jump !== undefined && jump !== 'continue') jump = state.carried;
    delete state.carried;
  }
  return jump;
}

/** A suppressed exception may precede a break/continue that would otherwise
 * reach the loop. Retain both ways out of the with-suite. */
function jumpContinuation(
  branch: Branch,
  jump: Jump | undefined,
  state: JumpState,
): Partial<BranchArm> {
  if (jump === undefined) {
    delete state.escaping;
    return {};
  }
  const landing = landsIn(branch, jump);
  state.escaping = landing === 'break' ? 'break' : jump;
  if (
    branch.kind === 'suppress' &&
    (jump === 'break' || jump === 'continue') &&
    state.carried !== 'continue'
  )
    state.carried = jump;
  if (landing === true) {
    delete state.escaping;
    return { landed: true };
  }
  if (jump === 'continue') return {};
  if (branch.kind === 'arms' && branch.final) return { escapes: true, final: branch.final };
  return { escapes: true };
}

function statementArm(
  owner: Region,
  held: HeldArm,
  arm: SyntaxNode,
  declaration: SyntaxNode,
  name: string,
  state: JumpState,
): BranchArm {
  const { branch, index } = held;
  const jump = jumpFromArm(held, state);
  const settledBy =
    jump === undefined && branch.exhaustive ? settlingAssignments(owner, branch, name) : undefined;
  const loopsFrom = loopFrom(owner, branch, name, jump);
  return {
    arm,
    join: branch.join,
    followed: index < branch.arms.length - 1,
    ...jumpContinuation(branch, jump, state),
    ...(branch.firstWrite?.id === declaration.id ? { definite: true as const } : {}),
    ...(settledBy
      ? { settledBy, rebinds: (read: string) => bindsWithin(owner, branch, read) }
      : {}),
    ...(branch.kind === 'try' ? { tryBody: tryBodyOf(owner, branch, name, declaration) } : {}),
    ...(loopsFrom ? { loopsFrom } : {}),
  };
}

/** Compute iteration facts only for a receiver binding that can reach the
 * backedge. All rebindings in the same loop share its re-entry boundary. */
function loopFrom(
  owner: Region,
  branch: Branch,
  name: string,
  jump: Jump | undefined,
): SyntaxNode | undefined {
  if (
    !branch.top ||
    (jump !== undefined && jump !== 'continue') ||
    bindsTarget(owner, branch, name)
  )
    return undefined;
  if (branch.reentry === undefined) {
    const body = branch.arms[0];
    if (!body) return undefined;
    const exits = terminalJumps(body);
    const loop = body.parent;
    const repeats = !exits || exits.has('continue');
    const from = repeats && loop ? loopReentry(loop, branch.top, body) : undefined;
    branch.reentry = from ?? null;
  }
  return branch.reentry ?? undefined;
}

/** Does the target of `branch`'s `for` loop bind `name`? Each iteration starts by binding it. */
function bindsTarget(fn: Region, branch: Branch, name: string): boolean {
  return (
    branch.target !== undefined &&
    lastBindingWithin(valueBindingsOf(fn, name), branch.target) !== undefined
  );
}

/**
 * Does a jump out of an arm of `branch` land inside the branch's statement?
 * A loop catches `break` and `continue`. Something before any jump can
 * raise: `suppress` may swallow that, and a `try` body's handlers and
 * `finally` follow it. A `finally` also runs after a jump out of the
 * handlers or the `else`. The jump itself goes on past them, so it lands in
 * the `try` only through a handler of its body that finishes normally or a
 * handler or `finally` with a `continue` anywhere in it, which carries the
 * rebinding on into the loop around the `try`. When only a `break` in one
 * reaches that loop, the rebinding leaves the loop as a `break` does
 * (`'break'`).
 */
function landsIn(branch: Branch, jump: Jump): boolean | 'break' {
  if (branch.kind === 'loop') return jump === 'break' || jump === 'continue';
  if (branch.kind === 'suppress') return true;
  const handlers = branch.kind === 'try' ? (branch.handlers ?? []).map(armBlock) : [];
  if (handlers.some((block) => terminalJumps(block) === undefined)) return true;
  const blocks = [...handlers, branch.final ?? null].filter(
    (block): block is SyntaxNode => block !== null,
  );
  if (jump === 'continue' || blocks.some((block) => reachesLoop(block, CONTINUE)))
    return blocks.some((block) => reachesLoop(block, LOOP_JUMPS));
  return blocks.some((block) => reachesLoop(block, BREAK)) ? 'break' : false;
}

/** How each arm of `branch` ends, if by a jump. */
function jumpsOf(branch: Branch): readonly (Jump | undefined)[] {
  // An `except*` handler's `raise` does not skip the later handlers.
  branch.jumps ??= branch.arms.map((arm) =>
    isExceptGroupHandler(arm) ? undefined : jumpEnding(armBlock(arm)),
  );
  return branch.jumps;
}

/** The jump a block ends with. */
function jumpEnding(block: SyntaxNode | null): Jump | undefined {
  const exits = terminalJumps(block);
  return exits?.size === 1 ? exits.values().next().value : undefined;
}

/** An exhaustive conditional and a terminating finally may contain different
 * jumps. A loop repeats only on a continue or ordinary fallthrough. */
const terminalMemo = new WeakMap<object, Map<number, ReadonlySet<Jump> | undefined>>();
function terminalJumps(block: SyntaxNode | null): ReadonlySet<Jump> | undefined {
  if (!block) return undefined;
  let blocks = terminalMemo.get(block.tree);
  if (!blocks) {
    blocks = new Map();
    terminalMemo.set(block.tree, blocks);
  }
  if (!blocks.has(block.id)) blocks.set(block.id, terminalExits(block));
  return blocks.get(block.id);
}

function terminalExits(block: SyntaxNode): ReadonlySet<Jump> | undefined {
  const pending = [block];
  const exits = new Set<Jump>();
  for (let suite = pending.pop(); suite !== undefined; suite = pending.pop()) {
    const statements = suite.namedChildren.filter((node) => node.type !== 'comment');
    const last = statements.pop();
    if (!last) return undefined;
    collectEarlierLoopJumps(statements, exits);
    const jump = JUMPS.get(last.type);
    if (jump !== undefined) exits.add(jump);
    else {
      const tails = terminalSuites(last);
      if (!tails) return undefined;
      for (const tail of tails) pending.push(tail);
    }
  }
  return exits;
}

function collectEarlierLoopJumps(statements: readonly SyntaxNode[], exits: Set<Jump>): void {
  for (const statement of statements) {
    const jump = JUMPS.get(statement.type);
    if (jump !== undefined) {
      exits.add(jump);
      continue;
    }
    if (!BREAK_CONTAINERS.has(statement.type)) continue;
    if (reachesLoop(statement, BREAK)) exits.add('break');
    if (reachesLoop(statement, CONTINUE)) exits.add('continue');
  }
}

function terminalSuites(statement: SyntaxNode): SyntaxNode[] | undefined {
  if (statement.type === 'try_statement') {
    const final = statement.namedChildren.find((child) => child.type === 'finally_clause');
    const suite = final?.namedChildren.find((child) => child.type === 'block');
    return suite ? [suite] : undefined;
  }
  if (statement.type !== 'if_statement') return undefined;
  const clauses = statement.namedChildren.filter(
    (child) => child.type === 'elif_clause' || child.type === 'else_clause',
  );
  if (clauses.at(-1)?.type !== 'else_clause') return undefined;
  const arms = [statement, ...clauses].map((node) =>
    node.childForFieldName(node.type === 'else_clause' ? 'body' : 'consequence'),
  );
  return arms.every((arm): arm is SyntaxNode => arm !== null) ? arms : undefined;
}

/** The block of statements an arm runs. */
function armBlock(arm: SyntaxNode): SyntaxNode | null {
  switch (arm.type) {
    case 'block':
      return arm;
    case 'case_clause':
      return arm.childForFieldName('consequence');
    case 'else_clause':
      return arm.childForFieldName('body');
    case 'except_clause': {
      const children = arm.namedChildren;
      for (let i = children.length - 1; i >= 0; i--)
        if (children[i].type === 'block') return children[i];
      return null;
    }
    default:
      return null;
  }
}

/** `fn`'s value bindings of `name`, computed once per function and name. */
function valueBindingsOf(fn: Region, name: string): ValueBindings {
  fn.valueBindings ??= new Map();
  let bindings = fn.valueBindings.get(name);
  if (bindings === undefined) {
    const nodes = pythonValueBindingsInScope(fn.node, name);
    bindings = { nodes, starts: nodes.map((node) => node.startIndex) };
    fn.valueBindings.set(name, bindings);
  }
  return bindings;
}

/** The last of `bindings` that starts inside `node`. */
function lastBindingWithin(bindings: ValueBindings, node: SyntaxNode): SyntaxNode | undefined {
  const { starts } = bindings;
  let low = 0;
  let high = starts.length - 1;
  let found = -1;
  const end = node.endIndex;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (starts[mid] < end) {
      found = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  return found >= 0 && starts[found] >= node.startIndex ? bindings.nodes[found] : undefined;
}

/** Does `fn` bind `name` anywhere in `branch`'s statement? */
function bindsWithin(fn: Region, branch: Branch, name: string): boolean {
  branch.rebound ??= new Map();
  let bound = branch.rebound.get(name);
  if (bound === undefined) {
    bound = lastBindingWithin(valueBindingsOf(fn, name), branch.join) !== undefined;
    branch.rebound.set(name, bound);
  }
  return bound;
}

/**
 * The assignments that end each arm of `branch` that reaches the join with
 * `name` rebound, one per such arm, or `undefined` unless every such arm has
 * one: the arm's last binding of `name` is a plain assignment among the arm's
 * own statements, so every path from the arm into the join runs it, and
 * nothing rebinds the name after it. An arm that ends with a jump never
 * reaches the join. Computed once per branch and name.
 */
function settlingAssignments(fn: Region, branch: Branch, name: string): SyntaxNode[] | undefined {
  branch.settled ??= new Map();
  const memo = branch.settled.get(name);
  if (memo !== undefined) return memo ?? undefined;
  const bindings = valueBindingsOf(fn, name);
  const jumps = jumpsOf(branch);
  let settling: SyntaxNode[] | null = [];
  for (let i = 0; i < branch.arms.length; i++) {
    if (jumps[i] !== undefined) continue;
    const arm = branch.arms[i];
    const block = armBlock(arm);
    const last = lastBindingWithin(bindings, arm);
    const assignment =
      block === null || last === undefined ? undefined : assignmentStatement(block, last);
    if (assignment === undefined) {
      settling = null;
      break;
    }
    settling.push(assignment);
  }
  if (settling?.length === 0) settling = null;
  branch.settled.set(name, settling);
  return settling ?? undefined;
}

const assignmentsByTree = new WeakMap<Parser.Tree, Map<number, ReadonlyMap<number, SyntaxNode>>>();

/** Index direct assignments of an arm once, keyed by their exact target node. */
function assignmentStatement(block: SyntaxNode, target: SyntaxNode): SyntaxNode | undefined {
  let blocks = assignmentsByTree.get(block.tree);
  if (blocks === undefined) {
    blocks = new Map();
    assignmentsByTree.set(block.tree, blocks);
  }
  let assignments = blocks.get(block.id);
  if (assignments === undefined) {
    const targets = new Map<number, SyntaxNode>();
    for (const statement of block.namedChildren) {
      if (statement.type !== 'expression_statement') continue;
      const assignment = statement.firstNamedChild;
      const left = assignment?.type === 'assignment' ? assignment.childForFieldName('left') : null;
      if (left !== null) targets.set(left.id, assignment);
    }
    blocks.set(block.id, targets);
    assignments = targets;
  }
  return assignments.get(target.id);
}

/**
 * What follows a `try` body that rebinds `name` at `declaration`; computed
 * once per statement and name.
 */
function tryBodyOf(fn: Region, branch: Branch, name: string, declaration: SyntaxNode): TryBody {
  branch.tryBodies ??= new Map();
  let memo = branch.tryBodies.get(name);
  if (memo === undefined) {
    const handlers = branch.handlers ?? [];
    const { orElse, final } = branch;
    const bindings = valueBindingsOf(fn, name);
    const decidedLater = [orElse, final].some(
      (clause) => clause !== undefined && lastBindingWithin(bindings, clause) !== undefined,
    );
    // A handler that ends with a jump never reaches past the `try`.
    const fallsThrough = handlers.some((handler) => terminalJumps(armBlock(handler)) === undefined);
    const last = lastBindingWithin(bindings, branch.arms[0]);
    const lastHandler = handlers.at(-1);
    memo = {
      body: {
        ...(lastHandler === undefined ? {} : { handlers: lastHandler }),
        ...(orElse === undefined ? {} : { orElse }),
        ...(final === undefined ? {} : { final }),
        ...(decidedLater
          ? {}
          : { after: fallsThrough ? ('untyped' as const) : ('typed' as const) }),
      },
      ...(last === undefined ? {} : { last }),
    };
    branch.tryBodies.set(name, memo);
  }
  const { last } = memo;
  const lastWrite =
    last !== undefined &&
    declaration.startIndex <= last.startIndex &&
    last.endIndex <= declaration.endIndex;
  return { ...memo.body, lastWrite };
}

/**
 * The arms of the branches of a statement, each with the node that holds it.
 * An `if` with an `else`, or a `match` whose last case matches anything,
 * always runs one of its arms. A loop body is an arm of its own, which may
 * run zero times, and so is the loop's `else` when the body can `break` out
 * of it; so is a potentially suppressing context manager, whose body may stop partway. A `try` body is not one of the `except` arms (a handler can
 * run after part of it) but an arm of its own, and the join of `except` arms
 * is the last of them, so a `finally` block follows every arm.
 */
type HeldBranches = Array<readonly [SyntaxNode, HeldArm]>;
type BranchFactory = (
  arms: readonly SyntaxNode[],
  join: SyntaxNode,
  exhaustive?: boolean,
  extra?: Partial<
    Pick<Branch, 'kind' | 'final' | 'handlers' | 'orElse' | 'top' | 'target' | 'manager'>
  >,
) => HeldBranches;

function branchArmsOf(node: SyntaxNode): Array<readonly [SyntaxNode, HeldArm]> {
  const branch = (
    arms: readonly SyntaxNode[],
    join: SyntaxNode,
    exhaustive = false,
    extra: Partial<
      Pick<Branch, 'kind' | 'final' | 'handlers' | 'orElse' | 'top' | 'target' | 'manager'>
    > = {},
  ) => {
    const held: Branch = { kind: 'arms', arms, join, exhaustive, ...extra };
    return arms.map((arm, index) => [arm, { branch: held, index }] as const);
  };
  switch (node.type) {
    case 'for_statement':
    case 'while_statement':
      return loopArmsOf(node, branch);
    case 'with_statement':
      return withArmsOf(node, branch);
    case 'if_statement':
      return ifArmsOf(node, branch);
    case 'match_statement':
      return matchArmsOf(node, branch);
    case 'try_statement':
      return tryArmsOf(node, branch);
    default:
      return [];
  }
}

function loopArmsOf(node: SyntaxNode, branch: BranchFactory): HeldBranches {
  const body = node.childForFieldName('body');
  if (body === null) return [];
  const isFor = node.type === 'for_statement';
  const target = isFor ? node.childForFieldName('left') : null;
  const top = isFor ? node.childForFieldName('right') : node.child(0);
  const held = branch([body], body, false, {
    kind: 'loop',
    ...(top ? { top } : {}),
    ...(target === null ? {} : { target }),
  });
  // A `break` skips the loop's `else`: an arm that the loop may not run.
  const orElse = node.childForFieldName('alternative')?.childForFieldName('body') ?? null;
  if (orElse !== null && breaksOutOf(body)) held.push(...branch([orElse], node));
  return held;
}

function withArmsOf(node: SyntaxNode, branch: BranchFactory): HeldBranches {
  const body = node.childForFieldName('body');
  return body ? branch([body], body, false, { kind: 'suppress', manager: node }) : [];
}

/** Resolve a manager only when the suite actually rebinds a name. */
function interruptibleArm(branch: Branch): boolean {
  if (!branch.manager) return true;
  if (branch.interruptible !== undefined) return branch.interruptible;
  const body = branch.arms[0];
  if (!body) return false;
  if (suppressesExceptions(branch.manager)) {
    branch.interruptible = true;
  } else {
    const completion = managerCompletion(branch.manager, body);
    if (completion.propagates === false) branch.firstWrite = completion.firstWrite;
    branch.interruptible = !completion.propagates && branch.firstWrite?.endIndex !== body.endIndex;
  }
  return branch.interruptible;
}

function ifArmsOf(node: SyntaxNode, branch: BranchFactory): HeldBranches {
  const arms: SyntaxNode[] = [];
  const consequence = node.childForFieldName('consequence');
  if (consequence !== null) arms.push(consequence);
  let exhaustive = false;
  for (const clause of node.namedChildren) {
    if (clause.type === 'else_clause') exhaustive = true;
    if (clause.type !== 'elif_clause' && clause.type !== 'else_clause') continue;
    const body = clause.childForFieldName(clause.type === 'else_clause' ? 'body' : 'consequence');
    if (body !== null) arms.push(body);
  }
  return branch(arms, node, exhaustive);
}

function matchArmsOf(node: SyntaxNode, branch: BranchFactory): HeldBranches {
  const body = node.childForFieldName('body');
  const arms = (body?.namedChildren ?? []).filter((clause) => clause.type === 'case_clause');
  const last = arms.at(-1);
  return branch(arms, node, last !== undefined && matchesAnything(last));
}

function tryArmsOf(node: SyntaxNode, branch: BranchFactory): HeldBranches {
  const handlers = node.namedChildren.filter((clause) => clause.type === 'except_clause');
  const orElse = node.namedChildren.find((clause) => clause.type === 'else_clause');
  const final = node.namedChildren.find((clause) => clause.type === 'finally_clause');
  const body = node.childForFieldName('body');
  const finalOf = final === undefined ? {} : { final };
  const options = {
    kind: 'try' as const,
    handlers,
    ...(orElse === undefined ? {} : { orElse }),
    ...finalOf,
  };
  const held = body === null ? [] : branch([body], node, false, options);
  const arms = orElse === undefined ? handlers : [...handlers, orElse];
  const last = handlers.at(-1);
  if (last === undefined) return held;
  if (!handlers.some(isExceptGroupHandler))
    return [...held, ...branch(arms, orElse ?? last, false, finalOf)];
  // Every `except*` handler that matches part of an exception group runs,
  // in order: each is a branch of its own, joined at its end. The `else`
  // still never runs after any of them, so together they are one arm.
  held.push(...handlers.flatMap((handler) => branch([handler], handler, false, finalOf)));
  if (orElse === undefined) return held;
  const group: Branch = {
    kind: 'arms',
    arms: [last, orElse],
    join: orElse,
    exhaustive: false,
    ...finalOf,
  };
  for (const handler of handlers) held.push([handler, { branch: group, index: 0 }]);
  held.push([orElse, { branch: group, index: 1 }]);
  return held;
}

/** Statements a `break` that leaves the loop around them can sit in. */
const BREAK_CONTAINERS = new Set([
  'block',
  'if_statement',
  'elif_clause',
  'else_clause',
  'with_statement',
  'try_statement',
  'except_clause',
  'finally_clause',
  'match_statement',
  'case_clause',
]);

/**
 * Can a `break` in `body` leave the loop it is the body of? One in a nested
 * loop's body leaves that loop instead (one in its `else` does not), and a
 * nested function or class has no loop around it.
 */
function breaksOutOf(body: SyntaxNode): boolean {
  return reachesLoop(body, BREAK);
}

const BREAK: ReadonlySet<string> = new Set(['break_statement']);
const CONTINUE: ReadonlySet<string> = new Set(['continue_statement']);
const LOOP_JUMPS: ReadonlySet<string> = new Set(['break_statement', 'continue_statement']);

/** Does `body` hold a statement of `types` that leaves to the loop around `body`? */
function reachesLoop(body: SyntaxNode, types: ReadonlySet<string>): boolean {
  // An explicit stack: statement nesting is input-controlled.
  const pending: SyntaxNode[] = [body];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    for (const child of node.namedChildren) {
      if (types.has(child.type)) return true;
      if (child.type === 'for_statement' || child.type === 'while_statement') {
        const orElse = child.childForFieldName('alternative');
        if (orElse !== null) pending.push(orElse);
      } else if (BREAK_CONTAINERS.has(child.type)) pending.push(child);
    }
  }
  return false;
}

/**
 * `with suppress(...)` (`contextlib.suppress`): an exception it swallows
 * leaves the body partway and runs the code after the statement. Other context managers use the local
 * completion evidence in `managerCompletion`. The callee must name it
 * through an import of `contextlib` in the file (`suppress`, `quiet` from
 * `suppress as quiet`, `contextlib.suppress`, `cl.suppress`): a method
 * named `suppress` alone does not identify this library contract.
 */
function suppressesExceptions(node: SyntaxNode): boolean {
  const clause = node.namedChildren.find((child) => child.type === 'with_clause');
  return (clause?.namedChildren ?? []).some((item) => {
    let value = item.type === 'with_item' ? item.childForFieldName('value') : null;
    if (value?.type === 'as_pattern') value = value.firstNamedChild;
    if (value?.type !== 'call') return false;
    const callee = value.childForFieldName('function');
    if (callee?.type === 'identifier') return contextlibNamesAt(node, 'suppress', callee.text);
    if (callee?.type !== 'attribute' || callee.childForFieldName('attribute')?.text !== 'suppress')
      return false;
    const owner = callee.childForFieldName('object');
    return owner?.type === 'identifier' && contextlibNamesAt(node, 'modules', owner.text);
  });
}

/**
 * One binding of a name that some import of `contextlib` binds: what it binds
 * the name to (the module, its `suppress`, or anything else), where it
 * starts, and the `def` or `class` whose namespace it writes (none for the
 * module): the one whose body holds it, unless that declares the name
 * `global` or `nonlocal`.
 */
interface ContextlibBinding {
  readonly name: string;
  readonly binds: 'modules' | 'suppress' | 'other';
  readonly start: number;
  /** The import statement or the bound identifier. */
  readonly site: SyntaxNode;
  /** For an `except ... as` target: the end of its handler, which unbinds the
   *  name, so the binding is in effect only inside the handler. */
  readonly end?: number;
  readonly owner: SyntaxNode | null;
}

/** Bindings by name and lexical owner. The module uses its root node's id. */
type ContextlibBindingsByName = ReadonlyMap<
  string,
  ReadonlyMap<number, readonly ContextlibBinding[]>
>;

function indexContextlibBindings(
  bindings: ContextlibBinding[],
  moduleId: number,
): ContextlibBindingsByName {
  const index = new Map<string, Map<number, ContextlibBinding[]>>();
  // Newest first for the lookup that checks which bindings may still hold.
  for (const binding of bindings.sort((a, b) => b.start - a.start)) {
    let owners = index.get(binding.name);
    if (owners === undefined) {
      owners = new Map();
      index.set(binding.name, owners);
    }
    const id = binding.owner?.id ?? moduleId;
    const entries = owners.get(id);
    if (entries === undefined) owners.set(id, [binding]);
    else entries.push(binding);
  }
  return index;
}

interface ContextlibScope {
  readonly node: SyntaxNode | null;
  readonly end: number;
  readonly enclosingFunction?: ContextlibScope;
}

interface ContextlibBindings {
  readonly byName: ContextlibBindingsByName;
  readonly scopes: ReadonlyMap<number, ContextlibScope>;
}

/** Capture each with/import's enclosing definition in one traversal. A class
 * namespace is visible inside its own body and skipped by its methods. */
function contextlibScopes(root: SyntaxNode): ReadonlyMap<number, ContextlibScope> {
  const scopes = new Map<number, ContextlibScope>();
  const path: ContextlibScope[] = [{ node: null, end: root.endIndex }];
  for (const node of root.descendantsOfType([
    'function_definition',
    'class_definition',
    'with_statement',
    'import_statement',
    'import_from_statement',
  ])) {
    const start = node.startIndex;
    while (path.length > 1 && path.at(-1).end <= start) path.pop();
    const parent = path.at(-1);
    if (node.type !== 'class_definition' && node.type !== 'function_definition') {
      scopes.set(node.id, parent);
      continue;
    }
    const enclosingFunction =
      parent.node?.type === 'function_definition' ? parent : parent.enclosingFunction;
    path.push({ node, end: node.endIndex, enclosingFunction });
  }
  return scopes;
}

const contextlibMemo = new WeakMap<Parser.Tree, ContextlibBindings>();

interface ContextlibImport {
  readonly name: string;
  readonly binds: ContextlibBinding['binds'];
}

/** A module import binds its leading package name or its explicit alias. */
function contextlibModuleImport(
  name: string | undefined,
  source: string | undefined,
): ContextlibImport | undefined {
  if (name === undefined) return undefined;
  return { name, binds: source === 'contextlib' ? 'modules' : 'other' };
}

/** The local spelling introduced by one import clause. */
function contextlibImport(imported: CaptureMatch): ContextlibImport | undefined {
  const kind = imported['@import.kind']?.text;
  const source = imported['@import.source']?.text;
  const name = imported['@import.name']?.text;
  const alias = imported['@import.alias']?.text;
  if (kind === 'plain') {
    const head = name?.split('.')[0];
    return contextlibModuleImport(head, head);
  }
  if (kind === 'wildcard') {
    return source === 'contextlib' ? { name: 'suppress', binds: 'suppress' } : undefined;
  }
  if (kind === 'aliased') return contextlibModuleImport(alias, source);
  if (kind !== 'from' && kind !== 'from-alias') return undefined;
  const bound = kind === 'from' ? name : alias;
  if (bound === undefined) return undefined;
  return {
    name: bound,
    binds: source === 'contextlib' && name === 'suppress' ? 'suppress' : 'other',
  };
}

function contextlibImports(root: SyntaxNode): Array<ContextlibImport & { node: SyntaxNode }> {
  const found: Array<ContextlibImport & { node: SyntaxNode }> = [];
  for (const statement of root.descendantsOfType(['import_statement', 'import_from_statement'])) {
    for (const imported of splitImportStatement(statement)) {
      const entry = contextlibImport(imported);
      if (entry !== undefined) found.push({ ...entry, node: statement });
    }
  }
  return found;
}

/** A non-import write or deletion of a name that an import of contextlib introduced. */
function otherContextlibBinding(
  identifier: SyntaxNode,
  names: ReadonlySet<string>,
): ContextlibBinding | undefined {
  if (!names.has(identifier.text) || inImport(identifier)) return undefined;
  const scope = pythonBindingScope(identifier);
  if (
    scope === undefined ||
    (scope !== null && scope.type !== 'function_definition' && scope.type !== 'class_definition')
  ) {
    return undefined;
  }
  // Bare annotations bind nothing outside functions.
  const parent = identifier.parent;
  const bare = parent?.type === 'assignment' && !parent.childForFieldName('right');
  if (bare && scope?.type !== 'function_definition') return undefined;
  const handler = exceptTargetHandler(identifier);
  return {
    name: identifier.text,
    binds: 'other',
    start: identifier.startIndex,
    site: identifier,
    ...(handler === undefined ? {} : { end: handler.endIndex }),
    owner: scope,
  };
}

/** All writes of names imported from contextlib, grouped once per module. */
function contextlibBindings(tree: Parser.Tree): ContextlibBindings {
  const memo = contextlibMemo.get(tree);
  if (memo !== undefined) return memo;
  const root = tree.rootNode;
  const found = contextlibImports(root);
  const names = new Set(
    found.filter((entry) => entry.binds !== 'other').map((entry) => entry.name),
  );
  const bindings: ContextlibBinding[] = [];
  const scopes = names.size === 0 ? new Map<number, ContextlibScope>() : contextlibScopes(root);
  if (names.size > 0) {
    for (const { node, name, binds } of found) {
      if (!names.has(name)) continue;
      bindings.push({
        name,
        binds,
        start: node.startIndex,
        site: node,
        owner: pythonWrittenScope(scopes.get(node.id).node, name),
      });
    }
    for (const identifier of root.descendantsOfType('identifier')) {
      const binding = otherContextlibBinding(identifier, names);
      if (binding !== undefined) bindings.push(binding);
    }
  }
  const result = { scopes, byName: indexContextlibBindings(bindings, root.id) };
  contextlibMemo.set(tree, result);
  return result;
}

/**
 * The `except` handler whose `as` target `identifier` is. Python unbinds the
 * target when the handler ends, so after it the name holds no value of the
 * handler's: a read either sees the binding from before the `try` (the
 * handler did not run) or fails.
 */
function exceptTargetHandler(identifier: SyntaxNode): SyntaxNode | undefined {
  const target = identifier.parent;
  const pattern = target?.type === 'as_pattern_target' ? target.parent : null;
  const handler = pattern?.type === 'as_pattern' ? pattern.parent : null;
  return handler?.type === 'except_clause' ? handler : undefined;
}

/** Is `identifier` a name in an import statement? The import pass reads those. */
function inImport(identifier: SyntaxNode): boolean {
  let node = identifier.parent;
  while (node?.type === 'dotted_name' || node?.type === 'aliased_import') node = node.parent;
  return (
    node?.type === 'import_statement' ||
    node?.type === 'import_from_statement' ||
    node?.type === 'future_import_statement'
  );
}

const lastContextlibPosition = new WeakMap<readonly ContextlibBinding[], number>();

/** First binding strictly before the use in a newest-first list. Uses interleaved
 * with imports in source order usually move to the neighboring binding. */
function firstPriorBinding(
  entries: readonly ContextlibBinding[],
  start: number,
  last: number,
): number {
  const end = Math.min(entries.length, last + 1);
  for (let i = Math.max(0, last - 1); i <= end; i++) {
    if ((entries[i - 1]?.start ?? Infinity) >= start && (entries[i]?.start ?? -Infinity) < start) {
      return i;
    }
  }
  // Other traversal orders can skip any number of bindings.
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (entries[middle].start >= start) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Walk back through conditional bindings until a certain binding replaces all earlier ones. */
function mayHoldContextlibBinding(
  entries: readonly ContextlibBinding[],
  kind: 'modules' | 'suppress',
  node: SyntaxNode,
  before?: number,
): boolean {
  let first = 0;
  if (before !== undefined) {
    first = firstPriorBinding(
      entries,
      before,
      lastContextlibPosition.get(entries) ?? entries.length,
    );
    lastContextlibPosition.set(entries, first);
  }
  for (let i = first; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.end !== undefined && (before === undefined || entry.end <= before)) continue;
    if (entry.binds === kind) return true;
    if (!mayBeSkipped(entry, node)) return false;
  }
  return false;
}

/** Look up only enclosing namespaces, skipping class bodies between a method and its module. */
function contextlibNamesAt(node: SyntaxNode, kind: 'modules' | 'suppress', name: string): boolean {
  const { byName, scopes } = contextlibBindings(node.tree);
  const owners = byName.get(name);
  if (owners === undefined) return false;
  const site = scopes.get(node.id);
  let owner: ContextlibScope | undefined = site;
  while (owner?.node != null && !owners.has(owner.node.id)) owner = owner.enclosingFunction;
  const entries = owners.get(owner?.node?.id ?? node.tree.rootNode.id);
  if (entries === undefined) return false;
  // An except target expires when its handler ends. Module imports written after a
  // function definition may already be in effect when the function runs.
  if (mayHoldContextlibBinding(entries, kind, node, node.startIndex)) return true;
  return (
    owner?.node == null && insideFunction(site) && mayHoldContextlibBinding(entries, kind, node)
  );
}

/**
 * May `binding` not run before `node`? It sits in a part of a statement that
 * may run zero times (a `for` target or body, a `while` body, an `if` arm, a
 * `try` part other than `finally`, a `case` that is not the first and
 * irrefutable one, an operand evaluated only on a condition) that does not
 * also hold `node`, or in an earlier part of the statement whose later part
 * holds `node` and may run without it (another `if` arm, a handler).
 */
function mayBeSkipped(binding: ContextlibBinding, node: SyntaxNode): boolean {
  for (
    let child = binding.site, parent = child.parent;
    parent !== null && parent.id !== binding.owner?.id;
    child = parent, parent = parent.parent
  ) {
    if (parent.startIndex <= node.startIndex && parent.endIndex >= node.endIndex) {
      const part = parent.namedChildren.find(
        (each) => each.startIndex <= node.startIndex && each.endIndex >= node.endIndex,
      );
      return part !== undefined && skippedBeforePart(parent, child, part);
    }
    if (mayRunZeroTimes(parent, child)) return true;
  }
  return false;
}

/**
 * `child` and `part` are different parts of `parent`, `child` first: may
 * `child` not have run when `part` runs? An `if` arm before another arm, a
 * `try` body before a handler or `finally`, or a loop body before its `else`.
 */
function skippedBeforePart(parent: SyntaxNode, child: SyntaxNode, part: SyntaxNode): boolean {
  switch (parent.type) {
    case 'for_statement':
      return child.id !== parent.childForFieldName('right')?.id && part.type === 'else_clause';
    case 'while_statement':
      return child.id !== parent.childForFieldName('condition')?.id;
    case 'if_statement':
      return child.id !== parent.childForFieldName('condition')?.id;
    case 'try_statement':
      return part.type !== 'else_clause' || child.type !== 'block';
    default:
      return false;
  }
}

/** May `child`, a part of `parent`, run zero times when `parent` runs? */
function mayRunZeroTimes(parent: SyntaxNode, child: SyntaxNode): boolean {
  switch (parent.type) {
    case 'for_statement':
      return parent.childForFieldName('right')?.id !== child.id;
    case 'while_statement':
      return parent.childForFieldName('condition')?.id !== child.id;
    case 'if_statement':
      return parent.childForFieldName('condition')?.id !== child.id;
    case 'try_statement':
      return child.type !== 'finally_clause';
    case 'case_clause': {
      const first = parent.parent?.namedChildren.find((arm) => arm.type === 'case_clause');
      return first?.id !== parent.id || !matchesAnything(parent);
    }
    case 'boolean_operator':
      return parent.childForFieldName('right')?.id === child.id;
    case 'conditional_expression':
      return parent.namedChildren[1]?.id !== child.id;
    default:
      return false;
  }
}

/** A function reads a module global when it runs, potentially after later imports. */
function insideFunction(scope: ContextlibScope): boolean {
  return scope.node?.type === 'function_definition' || scope.enclosingFunction !== undefined;
}

/** `except* E:` parses as an `except_clause` that keeps the `*` token. */
function isExceptGroupHandler(clause: SyntaxNode): boolean {
  return clause.type === 'except_clause' && clause.children.some((child) => child.type === '*');
}

/** A `case` with no guard whose one pattern is `_` or a bare capture name. */
function matchesAnything(clause: SyntaxNode): boolean {
  if (clause.childForFieldName('guard') !== null) return false;
  const patterns = clause.namedChildren.filter((child) => child.type === 'case_pattern');
  const pattern = patterns.length === 1 ? patterns[0] : undefined;
  if (pattern === undefined) return false;
  if (pattern.text === '_') return true;
  const parts = pattern.namedChildren;
  return parts.length === 1 && parts[0].type === 'dotted_name' && parts[0].namedChildCount === 1;
}
