import type { SyntaxNode } from '../../utils/ast-helpers.js';

export type PhpValue =
  | { kind: 'object'; type: string }
  | { kind: 'closure'; node: SyntaxNode }
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'non-null'; truth?: boolean };

export type PhpValueLookup = (name: string, at: SyntaxNode) => PhpValue | undefined;

export function unparenthesized(node: SyntaxNode | null): SyntaxNode | null {
  let inner = node;
  while (inner?.type === 'parenthesized_expression') inner = inner.firstNamedChild;
  return inner;
}

export function phpConstructedType(node: SyntaxNode | null): string | undefined {
  if (node?.type !== 'object_creation_expression') return undefined;
  const name = node.firstNamedChild;
  if (name?.type === 'name' || name?.type === 'qualified_name') return name.text;
  return undefined;
}

function phpString(node: SyntaxNode): string | undefined {
  // Escapes and interpolation depend on the kind of string and its contents.
  const children = node.namedChildren;
  if (children.length === 0) return '';
  if (children.length === 1 && children[0].type === 'string_content') return children[0].text;
  return undefined;
}

export function phpValueOf(
  expression: SyntaxNode | null,
  lookup: PhpValueLookup,
): PhpValue | undefined {
  let node = unparenthesized(expression);
  const operators: string[] = [];
  while (node?.type === 'unary_op_expression') {
    operators.push(node.childForFieldName('operator')?.text ?? '');
    node = unparenthesized(node.childForFieldName('argument'));
  }
  let value = node ? phpAtom(node, lookup) : undefined;
  for (const operator of operators.reverse()) value = phpUnaryValue(operator, value);
  return value;
}

function phpUnaryValue(operator: string, value: PhpValue | undefined): PhpValue | undefined {
  if (operator === '!') {
    const test = truth(value);
    return test === undefined ? undefined : { kind: 'literal', value: !test };
  }
  if (value?.kind !== 'literal' || typeof value.value !== 'number') return undefined;
  if (operator === '-') return { kind: 'literal', value: -value.value };
  return operator === '+' ? value : undefined;
}

function phpAtom(node: SyntaxNode, lookup: PhpValueLookup): PhpValue | undefined {
  switch (node.type) {
    case 'null':
      return { kind: 'literal', value: null };
    case 'boolean':
      return { kind: 'literal', value: node.text.toLowerCase() === 'true' };
    case 'float':
      return { kind: 'non-null', truth: Number(node.text.replaceAll('_', '')) !== 0 };
    case 'array_creation_expression': {
      const elements = node.namedChildren.filter(
        (child) => child.type === 'array_element_initializer',
      );
      if (!elements.length) return { kind: 'non-null', truth: false };
      const fixed = elements.some(
        (element) => element.firstNamedChild?.type !== 'variadic_unpacking',
      );
      return { kind: 'non-null', truth: fixed || undefined };
    }
    case 'integer': {
      if (!/^(?:0|[1-9]\d*)$/.test(node.text)) return { kind: 'non-null' };
      const value = Number(node.text);
      return Number.isSafeInteger(value) ? { kind: 'literal', value } : undefined;
    }
    case 'string':
    case 'encapsed_string': {
      const value = phpString(node);
      return value === undefined ? { kind: 'non-null' } : { kind: 'literal', value };
    }
    case 'variable_name':
      return lookup(node.text, node);
    case 'arrow_function':
    case 'anonymous_function':
      return { kind: 'closure', node };
    case 'object_creation_expression': {
      const type = phpConstructedType(node);
      return type === undefined ? { kind: 'non-null' } : { kind: 'object', type };
    }
    default:
      return undefined;
  }
}

export function phpIsNull(value: PhpValue | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  return value.kind === 'literal' && value.value === null;
}

function truth(value: PhpValue | undefined): boolean | undefined {
  // Internal classes can customize Boolean conversion (an empty SimpleXMLElement is false).
  if (value?.kind === 'closure') return true;
  if (value?.kind === 'non-null') return value.truth;
  if (value?.kind !== 'literal') return undefined;
  // In PHP the string "0" is false in a Boolean context, but is non-null for ??.
  return Boolean(value.value) && value.value !== '0';
}

export function phpBooleanValue(node: SyntaxNode, lookup: PhpValueLookup): boolean | undefined {
  return truth(phpValueOf(node, lookup));
}

export function phpHolds(
  node: SyntaxNode | null | undefined,
  site: SyntaxNode,
): node is SyntaxNode {
  return node != null && node.startIndex <= site.startIndex && site.endIndex <= node.endIndex;
}

export interface PhpExpressionArm {
  readonly arm: SyntaxNode;
  readonly execution: 'skipped' | 'conditional';
  /** Possible result expressions. A missing operand leaves the incoming variable alone. */
  readonly alternatives: readonly (SyntaxNode | null)[];
  readonly join?: (name: string, incoming: string | undefined) => string | undefined;
}

const AND = new Set(['&&', 'and']);
const OR = new Set(['||', 'or']);

function rhsRuns(operator: string | undefined, value: PhpValue | undefined): boolean | undefined {
  if (operator === '??' || operator === '??=') return phpIsNull(value);
  if (AND.has(operator)) return truth(value);
  if (!OR.has(operator)) return true;
  const left = truth(value);
  return left === undefined ? undefined : !left;
}

function armExecution(
  arm: SyntaxNode,
  runs: boolean | undefined,
  alternatives: readonly (SyntaxNode | null)[],
): PhpExpressionArm | undefined {
  if (runs === true) return undefined;
  return { arm, execution: runs === false ? 'skipped' : 'conditional', alternatives };
}

function binaryArm(
  node: SyntaxNode,
  site: SyntaxNode,
  lookup: PhpValueLookup,
): PhpExpressionArm | undefined {
  const right = node.childForFieldName('right');
  if (!phpHolds(right, site)) return undefined;
  const operator = node.childForFieldName('operator')?.text.toLowerCase();
  if (!AND.has(operator) && !OR.has(operator) && operator !== '??' && operator !== '??=')
    return undefined;
  const value = phpValueOf(node.childForFieldName('left'), lookup);
  return armExecution(right, rhsRuns(operator, value), [right, null]);
}

function ternaryArm(
  node: SyntaxNode,
  site: SyntaxNode,
  lookup: PhpValueLookup,
): PhpExpressionArm | undefined {
  const arms = [node.childForFieldName('body'), node.childForFieldName('alternative')];
  const arm = arms.find((candidate) => phpHolds(candidate, site));
  if (!arm) return undefined;
  const test = truth(phpValueOf(node.childForFieldName('condition'), lookup));
  const selected = test === undefined ? undefined : test === (arm.id === arms[0]?.id);
  return armExecution(arm, selected, arms);
}

interface MatchArmIndex {
  readonly results: readonly (SyntaxNode | null)[];
  readonly tests: ReadonlyMap<number, boolean | undefined>;
  readonly chosen: number | null | undefined;
  readonly join: (name: string, incoming: string | undefined) => string | undefined;
}

function summarizeResults(results: readonly (SyntaxNode | null)[]) {
  const writes = new Map<string, { type: string | undefined; count: number }>();
  let opaque = false;
  for (const result of results) {
    const node = unparenthesized(result);
    if (!node || phpValueOf(node, () => undefined)?.kind === 'literal') continue;
    const left = node.childForFieldName('left');
    const right = node.childForFieldName('right');
    const type = phpConstructedType(right);
    const argumentsUsed = right?.namedChildren.some(
      (child) => child.type === 'arguments' && child.namedChildCount > 0,
    );
    if (
      argumentsUsed ||
      node.type !== 'assignment_expression' ||
      left?.type !== 'variable_name' ||
      !type
    ) {
      opaque = true;
      break;
    }
    const previous = writes.get(left.text);
    if (!previous) writes.set(left.text, { type, count: 1 });
    else {
      if (previous.type !== type) previous.type = undefined;
      previous.count++;
    }
  }
  return (name: string, incoming: string | undefined): string | undefined => {
    const write = writes.get(name);
    if (opaque || !write) return undefined;
    return write.count === results.length || incoming === write.type ? write.type : undefined;
  };
}

interface MatchSelection {
  runs: boolean | undefined;
  chosen: number | null | undefined;
}
function compareMatchTest(
  selection: MatchSelection,
  subject: PhpValue | undefined,
  test: SyntaxNode,
  arm: SyntaxNode,
): void {
  if (selection.runs === false) return;
  const value = phpValueOf(test, () => undefined);
  if (subject?.kind !== 'literal' || value?.kind !== 'literal') {
    selection.runs = undefined;
    selection.chosen = undefined;
  } else if (subject.value === value.value) {
    if (selection.runs) selection.chosen = arm.id;
    selection.runs = false;
  }
}

function indexMatch(node: SyntaxNode, lookup: PhpValueLookup): MatchArmIndex {
  const arms =
    node.childForFieldName('body')?.namedChildren.filter((arm) => arm.type !== 'comment') ?? [];
  const subject = phpValueOf(node.childForFieldName('condition'), lookup);
  const tests = new Map<number, boolean | undefined>();
  const selection: MatchSelection = { runs: true, chosen: null };
  let fallback: number | null = null;
  for (const arm of arms) {
    const conditions = arm.childForFieldName('conditional_expressions');
    if (!conditions) {
      fallback = arm.id;
      continue;
    }
    for (const test of conditions.namedChildren) {
      tests.set(test.id, selection.runs);
      compareMatchTest(selection, subject, test, arm);
    }
  }
  if (selection.runs === true) selection.chosen = fallback;
  const results = arms.map((arm) => arm.childForFieldName('return_expression'));
  return { results, tests, chosen: selection.chosen, join: summarizeResults(results) };
}

function matchArm(
  node: SyntaxNode,
  site: SyntaxNode,
  index: MatchArmIndex,
): PhpExpressionArm | undefined {
  for (let child = site; child.parent && child.id !== node.id; child = child.parent) {
    const parent = child.parent;
    if (parent.type === 'match_condition_list' && index.tests.has(child.id))
      return armExecution(child, index.tests.get(child.id), [child, null]);
    if (
      parent.parent?.parent?.id !== node.id ||
      parent.childForFieldName('return_expression')?.id !== child.id
    )
      continue;
    const selected = index.chosen === undefined ? undefined : index.chosen === parent.id;
    const arm = armExecution(child, selected, index.results);
    return arm && { ...arm, join: index.join };
  }
  return undefined;
}

/** Only an operand whose evaluation depends on its parent introduces a branch. */
export function phpExpressionArms(lookup: PhpValueLookup) {
  const matches = new Map<number, MatchArmIndex>();
  return (node: SyntaxNode, site: SyntaxNode): PhpExpressionArm | undefined => {
    switch (node.type) {
      case 'binary_expression':
      case 'augmented_assignment_expression':
        return binaryArm(node, site, lookup);
      case 'conditional_expression':
        return ternaryArm(node, site, lookup);
      case 'match_expression': {
        const index = matches.get(node.id) ?? indexMatch(node, lookup);
        matches.set(node.id, index);
        return matchArm(node, site, index);
      }
      default:
        return undefined;
    }
  };
}

function outgoingType(
  expression: SyntaxNode | null,
  name: string,
  incoming: string | undefined,
): string | undefined {
  const node = unparenthesized(expression);
  if (!node) return incoming;
  if (node.type === 'assignment_expression' && node.childForFieldName('left')?.text === name) {
    return phpConstructedType(node.childForFieldName('right'));
  }
  // A scalar literal cannot write the receiver. An arbitrary expression can.
  return phpValueOf(node, () => undefined)?.kind === 'literal' ? incoming : undefined;
}

export function phpExpressionJoin(
  arm: PhpExpressionArm,
  name: string,
  incoming: string | undefined,
): string | undefined {
  if (arm.join) return arm.join(name, incoming);
  const types = arm.alternatives.map((expression) => outgoingType(expression, name, incoming));
  const first = types[0];
  return first !== undefined && types.every((type) => type === first) ? first : undefined;
}
