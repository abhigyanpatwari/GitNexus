import type Parser from 'tree-sitter';
import { jsCachedTreeMatchesGrammar } from '../javascript/grammar.js';
import { afterTrivia } from './identifiers.js';
import type { Change, reparseWithGrammar } from './syntax-recovery.js';

type Node = Parser.SyntaxNode;
interface Grouping {
  root: Node;
  source: string;
  edits: Change[];
  constructors: [number, number][];
}

function optionalConstructorCall({ root, source }: Grouping, end: number) {
  const at = afterTrivia(root, source, end);
  if (!source.startsWith('?.', at)) return false;
  const opener = source[afterTrivia(root, source, at + 2)];
  return opener === '(' || opener === '<';
}

function constructorStatement(plan: Grouping, start: number) {
  // Grouping a statement-start constructor would continue the preceding call.
  const statement = plan.root.descendantForIndex(start + 1).closest('expression_statement');
  if (statement?.startIndex !== start) return;
  const parent = statement.parent?.type;
  if (
    parent !== 'program' &&
    parent !== 'statement_block' &&
    parent !== 'switch_case' &&
    parent !== 'switch_default'
  )
    return;
  let previous = statement.previousSibling;
  while (previous?.isExtra) previous = previous.previousSibling;
  if (previous?.isNamed && previous.lastChild?.type !== ';') {
    const at = previous.endIndex;
    plan.edits.push({ at, end: at, token: ';' });
  }
}

function directConstructorChange(plan: Grouping, start: number) {
  const { root, source } = plan;
  const node = root.descendantForIndex(start + 1).parent;
  if (node?.type !== 'new_expression' || node.startIndex !== start) return;
  if (node.childForFieldName('arguments')) {
    if (optionalConstructorCall(plan, node.endIndex)) {
      constructorBoundary(plan, start, node.endIndex, 'outer');
    }
    return;
  }
  const name = node.childForFieldName('constructor');
  if (
    !name ||
    node.childForFieldName('type_arguments') ||
    source[afterTrivia(root, source, node.endIndex)] !== '!'
  )
    return;
  const chain = constructorChain(node, node);
  if (chain[1]?.type !== 'non_null_expression' || chain[1].lastChild?.isMissing) return;
  if (/[\r\n\u2028\u2029]/u.test(source.slice(node.endIndex, chain[1].endIndex))) {
    const at = node.endIndex;
    plan.edits.push({ at, end: at, token: '\n' });
    plan.constructors.push([start, at]);
    return;
  }
  nonNullConstructor(plan, node, name, chain);
}

// In `new T!()` the assertion applies to T. The first argument list
// constructs the value. Subsequent calls belong to its result.
function nonNullConstructor(plan: Grouping, node: Node, name: Node, chain: Node[]) {
  const { source } = plan;
  const start = node.startIndex;
  let head = node;
  let end = head.endIndex;
  for (let i = 1; i < chain.length; i++) {
    const part = chain[i];
    if (part.children.some((child) => child.type === '?.' || child.type === 'optional_chain'))
      return;
    if (
      part.type === 'non_null_expression' &&
      /[\r\n\u2028\u2029]/u.test(source.slice(head.endIndex, part.endIndex))
    )
      return;
    end = part.endIndex;
    if (part.childForFieldName('arguments')?.type === 'arguments') break;
    head = part;
  }
  groupedConstructor(plan, name.startIndex, head.endIndex);
  const group = head.endIndex === end || optionalConstructorCall(plan, end);
  constructorBoundary(plan, start, end, group ? 'outer' : 'none');
}

// The worker can pass a repaired tree into scope capture. Its synthetic
// parentheses span exactly the construction. Written parentheses are wider.
// Reparsing the original text here could undo other repairs in the file.
function projectedConstruction(node: Node) {
  const group = node.parent;
  return (
    group?.type === 'parenthesized_expression' &&
    group.startIndex === node.startIndex &&
    group.endIndex === node.endIndex
  );
}

// A property named "new", a comment and new.target cannot introduce a constructor.
function constructorRuns(root: Node, source: string) {
  const runs: number[][] = [];
  for (const { index } of source.matchAll(/\bnew\b/gu)) {
    const node = root.descendantForIndex(index + 1);
    const parent = node.parent;
    if (
      node.startIndex !== index ||
      node.endIndex !== index + 3 ||
      (node.type !== 'new' && node.type !== 'identifier') ||
      parent?.type === 'meta_property' ||
      (parent?.type === 'new_expression' && projectedConstruction(parent))
    )
      continue;
    const run = runs.at(-1);
    const previous = run?.at(-1);
    if (run && previous !== undefined && afterTrivia(root, source, previous + 3) === index)
      run.push(index);
    else runs.push([index]);
  }
  return runs;
}

function constructorOperand(node: Node) {
  switch (node.type) {
    case 'call_expression':
      return node.childForFieldName('function');
    case 'member_expression':
    case 'subscript_expression':
      return node.childForFieldName('object');
    case 'non_null_expression':
    case 'instantiation_expression':
      return node.firstNamedChild;
  }
}

// The TS grammar can absorb the final call into the outermost constructor.
// Probe the postfix chain without the constructors, preserving all offsets.
// A unary operator keeps the expression separate from a preceding statement.
function maskConstructors(source: string, runs: number[][]) {
  const parts: string[] = [];
  let offset = 0;
  for (const run of runs) {
    for (const at of run) {
      parts.push(source.slice(offset, at), at === run.at(-1) ? '  !' : '   ');
      offset = at + 3;
    }
  }
  parts.push(source.slice(offset));
  return parts.join('');
}

function constructorChain(prefix: Node, argument: Node) {
  const chain: Node[] = [];
  for (let node: Node | null | undefined = argument; node; node = constructorOperand(node))
    chain.push(node);
  chain.reverse();
  // In this grammar a specialization or non-null assertion can wrap the prefix.
  for (let node = prefix; node.parent; node = node.parent) {
    const parent = node.parent;
    if (constructorOperand(parent)?.id === node.id) chain.push(parent);
    else if (
      parent.type !== 'unary_expression' &&
      parent.type !== 'await_expression' &&
      !(parent.type === 'binary_expression' && parent.childForFieldName('right')?.id === node.id)
    )
      break;
  }
  return chain;
}

function groupedConstructor(plan: Grouping, at: number, end: number) {
  plan.edits.push({ at, end: at, token: '(' }, { at: end, end, token: ')' });
}

function constructorBoundary(
  plan: Grouping,
  at: number,
  end: number,
  group: 'inner' | 'outer' | 'none' = 'inner',
) {
  if (group === 'outer') constructorStatement(plan, at);
  if (group !== 'none') groupedConstructor(plan, at, end);
  plan.constructors.push([at, end]);
}

function constructorArguments(
  plan: Grouping,
  run: number[],
  outer: number,
  node: Node,
  wrapStart?: number,
) {
  const head = node.childForFieldName('function');
  if (!head) return false;
  if (wrapStart !== undefined)
    groupedConstructor(plan, run[outer + 1] ?? Math.max(head.startIndex, wrapStart), head.endIndex);
  let group: 'inner' | 'outer' | 'none' = 'inner';
  if (outer === 0) group = optionalConstructorCall(plan, node.endIndex) ? 'outer' : 'none';
  constructorBoundary(plan, run[outer], node.endIndex, group);
  return true;
}

// Each argument list belongs to the innermost unpaired "new". Only an
// optional result call needs parentheses around the outer constructor.
function constructorChanges(plan: Grouping, run: number[], chain: Node[]) {
  let outer = run.length - 1;
  let wrapStart: number | undefined;
  for (const node of chain) {
    if (outer < 0) break;
    if (node.children.some((child) => child.type === '?.' || child.type === 'optional_chain'))
      return false;
    const args = node.childForFieldName('arguments');
    if (node.type === 'non_null_expression' || args?.type === 'template_string')
      wrapStart = chain[0].startIndex;
    if (node.type !== 'call_expression' || args?.type !== 'arguments') continue;
    if (!constructorArguments(plan, run, outer, node, wrapStart)) return false;
    wrapStart = undefined;
    outer--;
  }
  const last = chain.at(-1);
  if (!last) return false;
  while (outer > 0) constructorBoundary(plan, run[outer--], last.endIndex);
  return true;
}

// A probe can split multiple type arguments at a comma. Retain the original
// constructor and the end of the outer argument list in this case.
function specializedConstructor(plan: Grouping, run: number[], original: Node) {
  const parent = original.parent;
  const assertion =
    parent?.type === 'non_null_expression' && !parent.lastChild?.isMissing ? parent : undefined;
  const call = (assertion ?? original).parent;
  if (!assertion) constructorBoundary(plan, run[1], original.endIndex);
  if (call?.type !== 'new_expression' && call?.type !== 'call_expression') return;
  const list = call.childForFieldName('arguments');
  if (!list || !optionalConstructorCall(plan, list.endIndex)) return;
  if (assertion) groupedConstructor(plan, run[1], assertion.endIndex);
  constructorBoundary(plan, run[0], list.endIndex, 'outer');
}

function collectNestedConstructors(plan: Grouping, runs: number[][], probe: Node): boolean {
  for (const run of runs) {
    const inner = run.at(-1);
    if (inner === undefined) return false;
    const token = probe.descendantForIndex(inner + 2);
    const prefix = token.parent;
    const argument = prefix?.childForFieldName('argument');
    if (token.type !== '!' || !prefix || !argument || argument.hasError) continue;
    // The probe may split a multi-argument specialization around its comma.
    const original = plan.root.descendantForIndex(inner + 1).parent;
    if (
      run.length === 2 &&
      argument.type === 'identifier' &&
      original?.type === 'new_expression' &&
      original.childForFieldName('type_arguments') &&
      original.childForFieldName('arguments')
    ) {
      specializedConstructor(plan, run, original);
      continue;
    }
    if (!constructorChanges(plan, run, constructorChain(prefix, argument))) return false;
  }
  return true;
}

export function nestedNewChanges(root: Node, source: string, parse: typeof reparseWithGrammar) {
  if (
    !source.includes('new') ||
    (!source.includes('!') &&
      !source.includes('?.') &&
      !/\bnew(?:\s+new\b|\s*\/[/*])/u.test(source)) ||
    jsCachedTreeMatchesGrammar(root.tree)
  )
    return;
  const plan: Grouping = { root, source, edits: [], constructors: [] };
  const runs = constructorRuns(root, source).filter((run) => {
    if (run.length > 1) return true;
    directConstructorChange(plan, run[0]);
    return false;
  });
  if (!runs.length) return plan.edits.length ? plan : undefined;
  const probe = parse(root.tree, maskConstructors(source, runs))?.rootNode;
  if (!probe || !collectNestedConstructors(plan, runs, probe)) return;
  if (plan.edits.length) return plan;
}

export function validNestedNewChanges(root: Node, plan?: Grouping) {
  if (!plan) return true;
  return plan.constructors.every(([start, end]) => {
    const node = root.descendantForIndex(start + 1).parent;
    if (node?.type !== 'new_expression' || node.startIndex !== start || node.endIndex !== end)
      return false;
    const args = node.childForFieldName('arguments');
    return (
      !args ||
      args.children.find((child) => child.type !== '(' && child.type !== 'comment')?.type !== ','
    );
  });
}
