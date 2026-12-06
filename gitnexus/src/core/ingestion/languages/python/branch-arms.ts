/**
 * Branch arms that keep a parameter's rebinding out of their siblings (#4483).
 *
 * Python variables are function-scoped, so a local that reuses a parameter's
 * name owns it from its declaration on. Inside one arm of an `if`/`elif`/
 * `else`, `match` or `except` chain that also covered the later arms, which
 * can never run after it. Both the rebinding's type fact (`captures.ts`) and
 * its name claim (`lexical-bindings.ts`) are confined to its arm and resume
 * after the statement that joins the arms, where either arm may have run.
 */
import type Parser from 'tree-sitter';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { computePythonArityMetadata } from './arity-metadata.js';

/** One arm holding a rebinding, and the node whose end joins its branch. */
export interface BranchArm {
  readonly arm: SyntaxNode;
  readonly join: SyntaxNode;
}

/** A node that changes which arms hold the declarations inside it. */
interface Region {
  readonly node: SyntaxNode;
  readonly children: Region[];
  /** An arm that a later sibling arm follows. */
  readonly arm?: BranchArm;
  /** A function: the arms around it do not hold its declarations. */
  readonly fn?: true;
  parameterNames?: readonly string[];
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
  const pendingArms = new Map<number, BranchArm>();
  // An explicit stack: statement nesting is input-controlled.
  const tasks: Array<{ node: SyntaxNode; region: Region }> = [
    { node: tree.rootNode, region: root },
  ];
  for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
    const { node } = task;
    let { region } = task;
    const arm = pendingArms.get(node.id);
    const kind =
      arm !== undefined
        ? { arm }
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
    const branch = branchArms(node);
    if (branch !== null)
      for (const armNode of branch.arms.slice(0, -1))
        pendingArms.set(armNode.id, { arm: armNode, join: branch.join });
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
 * The arms holding `declaration` that a later sibling arm follows, innermost
 * first; empty unless `declaration` sits in a function that has a parameter
 * named `name`. A class body binds no parameter of its function.
 */
export function parameterBranchArms(declaration: SyntaxNode, name: string): BranchArm[] {
  let fn: Region | undefined;
  let arms: BranchArm[] = [];
  for (
    let region = regionHolding(regionsFor(declaration.tree).children, declaration);
    // A nested `def` or `class` is declared in the regions around it.
    region !== undefined && region.node.id !== declaration.id;
    region = regionHolding(region.children, declaration)
  ) {
    if (region.arm !== undefined) {
      arms.unshift(region.arm);
      continue;
    }
    fn = region.fn === true ? region : undefined;
    arms = [];
  }
  if (fn === undefined || arms.length === 0) return [];
  fn.parameterNames ??= computePythonArityMetadata(fn.node).parameterNames;
  return fn.parameterNames.includes(name) ? arms : [];
}

/**
 * The mutually exclusive arms of a branching statement, in source order, and
 * the node whose end joins them. A `try` body is not an arm (a handler can
 * run after part of it), and the join of `except` arms is the last of them,
 * so a `finally` block still sees a rebinding.
 */
function branchArms(node: SyntaxNode): { arms: SyntaxNode[]; join: SyntaxNode } | null {
  if (node.type === 'if_statement') {
    const arms: SyntaxNode[] = [];
    const consequence = node.childForFieldName('consequence');
    if (consequence !== null) arms.push(consequence);
    for (const clause of node.namedChildren) {
      const body =
        clause.type === 'elif_clause'
          ? clause.childForFieldName('consequence')
          : clause.type === 'else_clause'
            ? clause.childForFieldName('body')
            : null;
      if (body !== null) arms.push(body);
    }
    return { arms, join: node };
  }
  if (node.type === 'match_statement') {
    const body = node.childForFieldName('body');
    const arms = (body?.namedChildren ?? []).filter((clause) => clause.type === 'case_clause');
    return { arms, join: node };
  }
  if (node.type === 'try_statement') {
    const arms = node.namedChildren.filter(
      (clause) =>
        clause.type === 'except_clause' ||
        clause.type === 'except_group_clause' ||
        clause.type === 'else_clause',
    );
    const last = arms[arms.length - 1];
    return last === undefined ? null : { arms, join: last };
  }
  return null;
}
