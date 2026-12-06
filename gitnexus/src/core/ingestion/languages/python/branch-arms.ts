/**
 * Branches around a parameter's rebinding (#4483).
 *
 * Python variables are function-scoped, so a local that reuses a parameter's
 * name owns it from its declaration on. Inside one arm of an `if`/`elif`/
 * `else`, `match` or `try` chain that also covered the later arms, which can
 * never run after it, and the code after the statement that joins the arms,
 * which runs whether or not the arm did. So the rebinding's type fact
 * (`captures.ts`) is confined to its arm and continues untyped after the
 * join, unless every arm of a branch that always runs one ends by rebinding
 * the name the same way; its name claim (`lexical-bindings.ts`) is hidden
 * from the later arms.
 */
import type Parser from 'tree-sitter';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { computePythonArityMetadata } from './arity-metadata.js';
import { pythonValueBindingsInScope } from './builtin-descriptors.js';

/** One branch around a rebinding: the arm holding it, and the node whose end joins the branch. */
export interface BranchArm {
  readonly arm: SyntaxNode;
  readonly join: SyntaxNode;
  /** Later arms follow `arm` that never run after it: from the end of `arm` to the end of `join`. */
  readonly followed: boolean;
  /** When the branch always runs one of its arms and each ends by assigning
   *  the name (see `settlingAssignments`): those assignments, one per arm. */
  readonly settledBy?: readonly SyntaxNode[];
}

/**
 * A branching statement: its arms, in source order, and the node whose end
 * joins them. An arm is read by its end, so the last of several nodes that
 * hold one arm stands for it.
 */
interface Branch {
  readonly arms: readonly SyntaxNode[];
  readonly join: SyntaxNode;
  /** Every path through the branch runs one of its arms. */
  readonly exhaustive: boolean;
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
  parameterNames?: readonly string[];
  /** Per name, the value bindings the function owns, in source order. */
  valueBindings?: Map<string, readonly SyntaxNode[]>;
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
  'except_group_clause',
  'finally_clause',
  'match_statement',
  'case_clause',
]);

/** Per parse tree: the module region. */
const regionMemo = new WeakMap<Parser.Tree, Region>();

/**
 * tree-sitter nodes have no parent pointer: each `.parent` walks down from the
 * root, so climbing from every declaration cost O(depth^2). One walk per tree
 * over its statements records each function, class and arm from above; each
 * lookup then descends that small region tree.
 */
function regionsFor(tree: Parser.Tree): Region {
  let root = regionMemo.get(tree);
  if (root !== undefined) return root;
  root = { node: tree.rootNode, children: [] };
  const pendingArms = new Map<number, HeldArm[]>();
  // An explicit stack: statement nesting is input-controlled.
  const tasks: Array<{ node: SyntaxNode; region: Region }> = [
    { node: tree.rootNode, region: root },
  ];
  for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
    const { node } = task;
    let { region } = task;
    const arms = pendingArms.get(node.id);
    const kind =
      arms !== undefined
        ? { arms }
        : node.type === 'function_definition'
          ? { fn: true as const }
          : node.type === 'class_definition'
            ? {}
            : undefined;
    if (kind !== undefined) {
      // Visited in source order, so each region's children are sorted.
      const child: Region = { node, children: [], ...kind };
      region.children.push(child);
      region = child;
    }
    for (const [holder, arm] of branchArmsOf(node)) {
      const held = pendingArms.get(holder.id);
      if (held === undefined) pendingArms.set(holder.id, [arm]);
      else held.push(arm);
    }
    const children = node.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!;
      if (STATEMENT_CONTAINERS.has(child.type)) tasks.push({ node: child, region });
    }
  }
  regionMemo.set(tree, root);
  return root;
}

/** The region among sorted, disjoint `regions` that holds `node`. */
function regionHolding(regions: readonly Region[], node: SyntaxNode): Region | undefined {
  let low = 0;
  let high = regions.length - 1;
  let found: Region | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (regions[mid]!.node.startIndex <= node.startIndex) {
      found = regions[mid];
      low = mid + 1;
    } else high = mid - 1;
  }
  return found !== undefined && node.endIndex <= found.node.endIndex ? found : undefined;
}

/**
 * The branches around `declaration`, innermost first (nested arms end in that
 * order too); empty unless `declaration` sits in a function that has a
 * parameter named `name`. A class body binds no parameter of its function.
 */
export function parameterBranchArms(declaration: SyntaxNode, name: string): BranchArm[] {
  let fn: Region | undefined;
  let arms: HeldArm[] = [];
  for (
    let region = regionHolding(regionsFor(declaration.tree).children, declaration);
    // A nested `def` or `class` is declared in the regions around it.
    region !== undefined && region.node.id !== declaration.id;
    region = regionHolding(region.children, declaration)
  ) {
    // Regions are walked from the outside in.
    if (region.arms !== undefined) {
      arms.unshift(...region.arms);
      continue;
    }
    fn = region.fn === true ? region : undefined;
    arms = [];
  }
  if (fn === undefined || arms.length === 0) return [];
  const owner = fn;
  owner.parameterNames ??= computePythonArityMetadata(owner.node).parameterNames;
  if (!owner.parameterNames.includes(name)) return [];
  return arms.map(({ branch, index }): BranchArm => {
    const settledBy = branch.exhaustive ? settlingAssignments(owner, branch, name) : undefined;
    return {
      arm: branch.arms[index]!,
      join: branch.join,
      followed: index < branch.arms.length - 1,
      ...(settledBy === undefined ? {} : { settledBy }),
    };
  });
}

/**
 * The assignments that end each arm of `branch` with `name` rebound, one per
 * arm, or `undefined` unless every arm has one: the arm's last binding of
 * `name` is a plain assignment among the arm's own statements, so every path
 * from the arm into the join runs it, and nothing rebinds the name after it.
 */
function settlingAssignments(fn: Region, branch: Branch, name: string): SyntaxNode[] | undefined {
  fn.valueBindings ??= new Map();
  let bindings = fn.valueBindings.get(name);
  if (bindings === undefined) {
    bindings = pythonValueBindingsInScope(fn.node, name);
    fn.valueBindings.set(name, bindings);
  }
  const settling: SyntaxNode[] = [];
  for (const arm of branch.arms) {
    const block = arm.type === 'case_clause' ? arm.childForFieldName('consequence') : arm;
    let last: SyntaxNode | undefined;
    for (const binding of bindings)
      if (arm.startIndex <= binding.startIndex && binding.endIndex <= arm.endIndex) last = binding;
    const assignment = last?.parent;
    if (
      block === null ||
      last === undefined ||
      assignment == null ||
      assignment.type !== 'assignment' ||
      assignment.childForFieldName('left')?.id !== last.id ||
      assignment.parent?.type !== 'expression_statement' ||
      assignment.parent.parent?.id !== block.id
    )
      return undefined;
    settling.push(assignment);
  }
  return settling;
}

/**
 * The arms of the branches of a statement, each with the node that holds it.
 * An `if` with an `else`, or a `match` whose last case matches anything,
 * always runs one of its arms. A `try` body is not an arm (a handler can run
 * after part of it), and the join of `except` arms is the last of them, so a
 * `finally` block follows every arm.
 */
function branchArmsOf(node: SyntaxNode): Array<readonly [SyntaxNode, HeldArm]> {
  const branch = (arms: readonly SyntaxNode[], join: SyntaxNode, exhaustive = false) => {
    const held: Branch = { arms, join, exhaustive };
    return arms.map((arm, index) => [arm, { branch: held, index }] as const);
  };
  if (node.type === 'if_statement') {
    const arms: SyntaxNode[] = [];
    const consequence = node.childForFieldName('consequence');
    if (consequence !== null) arms.push(consequence);
    let exhaustive = false;
    for (const clause of node.namedChildren) {
      if (clause.type === 'else_clause') exhaustive = true;
      const body =
        clause.type === 'elif_clause'
          ? clause.childForFieldName('consequence')
          : clause.type === 'else_clause'
            ? clause.childForFieldName('body')
            : null;
      if (body !== null) arms.push(body);
    }
    return branch(arms, node, exhaustive);
  }
  if (node.type === 'match_statement') {
    const body = node.childForFieldName('body');
    const arms = (body?.namedChildren ?? []).filter((clause) => clause.type === 'case_clause');
    const last = arms[arms.length - 1];
    return branch(arms, node, last !== undefined && matchesAnything(last));
  }
  if (node.type === 'try_statement') {
    const handlers = node.namedChildren.filter(
      (clause) => clause.type === 'except_clause' || clause.type === 'except_group_clause',
    );
    const orElse = node.namedChildren.find((clause) => clause.type === 'else_clause');
    const arms = orElse === undefined ? handlers : [...handlers, orElse];
    const last = handlers[handlers.length - 1];
    if (last === undefined) return [];
    if (!handlers.some(isExceptGroupHandler)) return branch(arms, arms[arms.length - 1]!);
    // Every `except*` handler that matches part of an exception group runs,
    // in order: each is a branch of its own, joined at its end. The `else`
    // still never runs after any of them, so together they are one arm.
    const held = handlers.flatMap((handler) => branch([handler], handler));
    if (orElse === undefined) return held;
    const group: Branch = { arms: [last, orElse], join: orElse, exhaustive: false };
    for (const handler of handlers) held.push([handler, { branch: group, index: 0 }]);
    held.push([orElse, { branch: group, index: 1 }]);
    return held;
  }
  return [];
}

/** `except* E:`; older grammars name the clause, newer ones keep the `*` token. */
function isExceptGroupHandler(clause: SyntaxNode): boolean {
  return (
    clause.type === 'except_group_clause' ||
    (clause.type === 'except_clause' && clause.children.some((child) => child.type === '*'))
  );
}

/** A `case` with no guard whose one pattern is `_` or a bare capture name. */
function matchesAnything(clause: SyntaxNode): boolean {
  if (clause.childForFieldName('guard') !== null) return false;
  const patterns = clause.namedChildren.filter((child) => child.type === 'case_pattern');
  const pattern = patterns.length === 1 ? patterns[0]! : undefined;
  if (pattern === undefined) return false;
  if (pattern.text === '_') return true;
  const parts = pattern.namedChildren;
  return parts.length === 1 && parts[0]!.type === 'dotted_name' && parts[0]!.namedChildCount === 1;
}
