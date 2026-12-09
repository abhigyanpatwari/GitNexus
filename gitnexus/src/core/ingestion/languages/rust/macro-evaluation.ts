import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  parseMacroSource,
  rustMacroInput,
  rustArgumentList,
  type RustMacroInput,
} from './macro-argument-calls.js';

export const MAX_MACRO_NESTING = 8;
const STANDARD_MACROS = new Set([
  'println',
  'print',
  'eprintln',
  'eprint',
  'format',
  'write',
  'writeln',
  'panic',
  'assert',
  'assert_eq',
  'assert_ne',
  'vec',
  'dbg',
  'matches',
]);

type StandardEvaluation = { standard: string; absolute?: boolean };
export type MacroEvaluation = StandardEvaluation | { rules: readonly (MacroArm | null)[] };

interface FragmentUses {
  readonly names: string[];
  readonly forwards: RustMacroInput[];
}

interface MacroArm {
  readonly parameters: readonly { name: string; kind: string }[];
  readonly uses: FragmentUses;
  readonly trailingComma: boolean | 'optional';
}

export function standardMacro(name: string): MacroEvaluation | undefined {
  return STANDARD_MACROS.has(name) ? { standard: name } : undefined;
}

const significant = (node: SyntaxNode | null) =>
  node?.children.slice(1, -1).filter((child) => !child.type.endsWith('_comment')) ?? [];

// A metavariable in a pattern, closure body, attribute, or another macro's
// token tree has no expression-evaluation guarantee. Follow only eager operands.
function evaluatedFragments(node: SyntaxNode, out: FragmentUses): void {
  if (node.type === 'metavariable') {
    out.names.push(node.text);
  } else if (node.type === 'macro_invocation') {
    const input = rustMacroInput(node, true);
    if (input) out.forwards.push(input);
  } else {
    for (const child of node.namedChildren) {
      if (evaluatesChild(node, child)) evaluatedFragments(child, out);
    }
  }
}

const EAGER_NODES = new Set([
  'block',
  'expression_statement',
  'parenthesized_expression',
  'tuple_expression',
  'array_expression',
  'call_expression',
  'arguments',
  'unary_expression',
  'reference_expression',
  'field_expression',
  'index_expression',
  'try_expression',
  'await_expression',
  'break_expression',
  'struct_expression',
  'field_initializer_list',
  'field_initializer',
  'base_field_initializer',
  'assignment_expression',
  'type_cast_expression',
  'range_expression',
]);

const literalBoolean = (node: SyntaxNode | null) =>
  node?.type === 'boolean_literal' ? node.text === 'true' : undefined;

/** `break 'label` leaves only the labeled block it names, so execution continues after that block. */
function breaksOwnLabel(block: SyntaxNode): boolean {
  const label = block.firstNamedChild;
  if (label?.type !== 'label') return false;
  return block
    .descendantsOfType('break_expression')
    .some((jump) => jump.namedChildren.some((child) => child.text === label.text));
}

// A `break` below one of these belongs to a loop of its own (a closure, a nested fn or an async
// block is its own body), so it cannot leave a loop that surrounds them.
const BREAK_BARRIERS = new Set([
  'closure_expression',
  'function_item',
  'async_block',
  'const_block',
]);
const LOOPS = new Set(['loop_expression', 'while_expression', 'for_expression']);

const labelOf = (node: SyntaxNode): string | undefined =>
  node.namedChildren.find((child) => child.type === 'label')?.text;

/**
 * Whether a `break` can leave the loop whose label is `label`: an unlabeled `break` leaves the
 * innermost loop around it (`nested` once a loop of its own sits between), a labeled one the
 * loop that carries the label. A macro call may hide a `break` in its tokens.
 */
function breaksOutOf(node: SyntaxNode, label: string | undefined, nested: boolean): boolean {
  return node.namedChildren.some((child) => {
    if (child.type === 'macro_invocation') return true;
    if (BREAK_BARRIERS.has(child.type)) return false;
    if (child.type === 'break_expression') {
      const target = labelOf(child);
      if (target === undefined ? !nested : target === label) return true;
    }
    return breaksOutOf(child, label, nested || LOOPS.has(child.type));
  });
}

/** An unconditional return, break or continue prevents evaluation of later expressions in the same sequence. */
function exitsExpression(node: SyntaxNode | null): boolean {
  if (!node) return false;
  switch (node.type) {
    case 'return_expression':
    case 'break_expression':
    case 'continue_expression':
      return true;
    case 'block':
      return node.namedChildren.some(exitsExpression) && !breaksOwnLabel(node);
    case 'loop_expression':
      // Without a `break` that leaves it a `loop` never completes (it diverges, or a
      // return leaves the function), so nothing after it in the sequence runs. A
      // `break` in a loop nested in it, or labeled for another loop, leaves that one.
      return !breaksOutOf(node, labelOf(node), false);
    case 'expression_statement':
    case 'parenthesized_expression':
    case 'else_clause':
      return exitsExpression(node.firstNamedChild);
    case 'if_expression': {
      const known = literalBoolean(node.childForFieldName('condition'));
      if (known !== undefined)
        return exitsExpression(node.childForFieldName(known ? 'consequence' : 'alternative'));
      return (
        exitsExpression(node.childForFieldName('consequence')) &&
        exitsExpression(node.childForFieldName('alternative'))
      );
    }
    default:
      return false;
  }
}

function reachedInSequence(child: SyntaxNode): boolean {
  for (
    let previous = child.previousNamedSibling;
    previous;
    previous = previous.previousNamedSibling
  ) {
    if (exitsExpression(previous)) return false;
  }
  return true;
}

function conditionalChild(parent: SyntaxNode, child: SyntaxNode): boolean {
  const condition = parent.childForFieldName('condition');
  if (child.id === condition?.id) return true;
  const value = literalBoolean(condition);
  return (
    value === undefined ||
    child.id === parent.childForFieldName(value ? 'consequence' : 'alternative')?.id
  );
}

/**
 * A `for` evaluates its iterable once and runs its body zero or more times, a
 * `while` evaluates its condition at least once and runs its body zero or more
 * times, and a `loop` runs its body at least once. Like a conditional branch, a
 * body that may run counts: the index does not evaluate iteration counts, so
 * `for _ in [] as [i32; 0] { f(); }` still links `f`. Only a literal `false`
 * condition rules the body out, as for `if`. A `for` pattern binds names and
 * evaluates nothing.
 */
function loopChild(parent: SyntaxNode, child: SyntaxNode): boolean {
  switch (parent.type) {
    case 'for_expression':
      return child.id !== parent.childForFieldName('pattern')?.id;
    case 'while_expression': {
      const condition = parent.childForFieldName('condition');
      return child.id === condition?.id || literalBoolean(condition) !== false;
    }
    default:
      return true;
  }
}

function selectedMatchArm(block: SyntaxNode, arm: SyntaxNode): boolean {
  if (arm.type !== 'match_arm') return false;
  const value = literalBoolean(block.parent?.childForFieldName('value') ?? null);
  const pattern = arm.childForFieldName('pattern');
  const bool = literalBoolean(pattern?.firstNamedChild ?? null);
  if (value !== undefined && bool !== undefined && value !== bool) return false;
  for (
    let previous = arm.previousNamedSibling;
    previous;
    previous = previous.previousNamedSibling
  ) {
    const earlier = previous.childForFieldName('pattern');
    // tree-sitter-rust keeps a guard (`pattern if condition`) in the arm's `match_pattern`, as its
    // `condition` field. A guarded arm may not match, so it rules out none of the arms after it.
    if (!earlier || earlier.childForFieldName('condition')) continue;
    if (earlier.text === '_' || (bool !== undefined && earlier.text === String(bool))) return false;
  }
  return true;
}

function evaluatesChild(parent: SyntaxNode, child: SyntaxNode): boolean {
  switch (parent.type) {
    case 'let_declaration':
      return child.id === parent.childForFieldName('value')?.id;
    case 'if_expression':
      return conditionalChild(parent, child);
    case 'match_expression':
      return true;
    case 'for_expression':
    case 'while_expression':
    case 'loop_expression':
      return loopChild(parent, child) && reachedInSequence(child);
    case 'let_condition':
      return child.id === parent.childForFieldName('value')?.id;
    case 'match_block':
      return selectedMatchArm(parent, child);
    case 'match_arm': {
      const pattern = parent.childForFieldName('pattern');
      return (
        child.id === pattern?.id ||
        literalBoolean(pattern?.childForFieldName('condition') ?? null) !== false
      );
    }
    case 'match_pattern':
      return child.id === parent.childForFieldName('condition')?.id;
    case 'else_clause':
    case 'return_expression':
      return true;
    case 'binary_expression': {
      const left = parent.childForFieldName('left');
      if (child.id === left?.id) return true;
      const operator = parent.childForFieldName('operator')?.type;
      const value = literalBoolean(left);
      if (operator === '&&') return value !== false;
      return operator !== '||' || value !== true;
    }
    default:
      return EAGER_NODES.has(parent.type) && reachedInSequence(child);
  }
}

/** Evaluating a closure or an async block constructs a value without entering its body. */
export function isEvaluatedIn(node: SyntaxNode, expression: SyntaxNode): boolean {
  for (let child = node; child.id !== expression.id; ) {
    const parent = child.parent;
    if (!parent || !evaluatesChild(parent, child)) return false;
    child = parent;
  }
  return true;
}

const EVALUATED_FRAGMENT_KINDS = new Set(['expr', 'expr_2021', 'block', 'ident']);

function macroParameter(part: SyntaxNode): MacroParameter | undefined {
  if (part.type === 'identifier' || part.type.endsWith('_literal'))
    return { kind: 'exact', name: part.text };
  if (part.type !== 'token_binding_pattern') return;
  const kind = part.childForFieldName('type')?.text;
  const name = part.childForFieldName('name')?.text;
  if (kind && name && EVALUATED_FRAGMENT_KINDS.has(kind)) return { kind, name };
}

type MacroParameter = MacroArm['parameters'][number];

/** Parameters sit at even positions, separated by commas; any other shape is unsupported. */
function macroParameters(parts: readonly SyntaxNode[]): MacroParameter[] | null {
  const parameters: MacroParameter[] = [];
  for (const [i, part] of parts.entries()) {
    if (i % 2 === 1) {
      if (part.type !== ',') return null;
      continue;
    }
    const parameter = macroParameter(part);
    if (!parameter) return null;
    parameters.push(parameter);
  }
  return parameters;
}

const TRANSCRIBER_BARRIERS = [
  'attribute_item',
  'inner_attribute_item',
  'break_expression',
  'continue_expression',
  'macro_definition',
  'use_declaration',
];

function transcriberUses(transcriber: SyntaxNode): FragmentUses {
  const body = parseMacroSource('fn f(){' + transcriber.text.slice(1, -1) + '}');
  const block = body.firstNamedChild?.childForFieldName('body');
  const uses: FragmentUses = { names: [], forwards: [] };
  if (block && !body.hasError && body.descendantsOfType(TRANSCRIBER_BARRIERS).length === 0)
    evaluatedFragments(block, uses);
  return uses;
}

function macroArm(rule: SyntaxNode): MacroArm | null {
  const pattern = rule.childForFieldName('left');
  const transcriber = rule.childForFieldName('right');
  if (!pattern || !transcriber) return null;
  const parts = significant(pattern);
  const last = parts.at(-1);
  const optionalComma =
    last?.type === 'token_repetition_pattern' && last.text.replace(/\s+/gu, '') === '$(,)?';
  if (optionalComma) parts.pop();
  const parameters = macroParameters(parts);
  if (!parameters) return null;
  return {
    parameters,
    uses: transcriberUses(transcriber),
    trailingComma: optionalComma ? 'optional' : parts.at(-1)?.type === ',',
  };
}

/** A wrapper which passes its entire token stream, unchanged, to a standard macro. */
function forwardedTokenStream(rule: SyntaxNode): StandardEvaluation | undefined {
  const pattern = significant(rule.childForFieldName('left'));
  const repeat = pattern[0];
  if (pattern.length !== 1 || repeat?.type !== 'token_repetition_pattern') return;
  const binding = repeat.namedChildren[0];
  if (binding?.type !== 'token_binding_pattern' || binding.childForFieldName('type')?.text !== 'tt')
    return;
  const name = binding.childForFieldName('name')?.text;
  if (!name) return;
  // Separators of repetitions are anonymous in the grammar. Compare the full
  // repetition spelling so a separator or extra token cannot silently disappear.
  const compact = (node: SyntaxNode) => node.text.replace(/\s+/gu, '');
  if (compact(repeat) !== '$(' + name + ':tt)*') return;
  const tokens = significant(rule.childForFieldName('right'));
  if (tokens.at(-1)?.type === ';') tokens.pop();
  const absolute = tokens[0]?.type === '::';
  if (absolute) tokens.shift();
  const [root, separator, target, bang, args] = tokens;
  if (
    tokens.length !== 5 ||
    root?.text !== 'std' ||
    separator?.type !== '::' ||
    bang?.type !== '!' ||
    args?.type !== 'token_tree' ||
    !target ||
    !STANDARD_MACROS.has(target.text)
  )
    return;
  const contents = significant(args);
  if (contents.length === 1 && compact(contents[0]) === '$(' + name + ')*')
    return { standard: target.text, absolute };
}

const HARMLESS_MACRO_ATTRIBUTES = new Set(['allow', 'doc', 'macro_export']);

export function macroDefinitionEvaluation(definition: SyntaxNode): MacroEvaluation {
  for (let attr = definition.previousNamedSibling; attr; attr = attr.previousNamedSibling) {
    if (attr.type.endsWith('_comment')) continue;
    if (attr.type !== 'attribute_item') break;
    const spec = attr.firstNamedChild;
    const name = spec?.firstNamedChild?.text;
    if (
      !HARMLESS_MACRO_ATTRIBUTES.has(name ?? '') ||
      (name === 'macro_export' && spec?.childForFieldName('arguments'))
    )
      return { rules: [] };
  }
  if (definition.hasError) return { rules: [] };
  const rules = definition.namedChildren.filter((child) => child.type === 'macro_rule');
  const standard = rules.length === 1 ? forwardedTokenStream(rules[0]) : undefined;
  return standard ?? { rules: rules.map(macroArm) };
}

type ResolveMacro = (path: string) => MacroEvaluation | undefined;
type MacroBudget = { remaining: number };
const newMacroBudget = (): MacroBudget => ({ remaining: 64 });
const EXPR_FRAGMENT_KINDS = new Set(['expr', 'expr_2021']);

/** Resolve nested forwarding in the invoking scope. Each expansion must prove
 * the next one; cyclic rules and unknown macros contribute no fragments. */
function usedNames(
  uses: FragmentUses,
  resolve: ResolveMacro,
  depth: number,
  budget: MacroBudget,
): Set<string> {
  const names = new Set(uses.names);
  for (const input of uses.forwards) {
    for (const expr of parseRustMacroArguments(input, resolve, depth + 1, budget)) {
      const nested: FragmentUses = { names: [], forwards: [] };
      evaluatedFragments(expr, nested);
      for (const name of usedNames(nested, resolve, depth + 1, budget)) names.add(name);
    }
  }
  return names;
}

function matchesParameter(parameter: MacroParameter, arg: SyntaxNode): boolean {
  switch (parameter.kind) {
    case 'exact':
      return arg.text === parameter.name;
    case 'block':
      return arg.type === 'block';
    case 'ident':
      // The ident fragment also accepts keywords (including true and self).
      return /^(?:r#)?[_\p{XID_Start}]\p{XID_Continue}*$/u.test(arg.text);
    default:
      return true;
  }
}

/** Bound both long chains and a transcriber that forwards the same fragment many times. */
function consumeMacroBudget(depth: number, budget: MacroBudget): boolean {
  if (depth >= MAX_MACRO_NESTING) return false;
  budget.remaining -= 1;
  return budget.remaining >= 0;
}

const DECIMAL_INTEGER = /^\d+$/u;

/** Whether two operands are provably equal or unequal; undefined when only a run can tell. */
function literalsEqual(left: SyntaxNode, right: SyntaxNode): boolean | undefined {
  if (left.type !== right.type) return undefined;
  if (left.text === right.text) return left.type.endsWith('_literal') ? true : undefined;
  if (left.type === 'boolean_literal') return false;
  if (left.type === 'integer_literal' && DECIMAL_INTEGER.test(left.text + right.text))
    return BigInt(left.text) === BigInt(right.text);
  return undefined;
}

const ASSERTION_OPERANDS = new Map([
  ['assert', 1],
  ['assert_eq', 2],
  ['assert_ne', 2],
]);

/** Like a conditional branch, a failure path counts unless a literal outcome rules it out. */
function mayFail(standard: string, args: readonly SyntaxNode[]): boolean {
  if (standard === 'assert') return literalBoolean(args[0] ?? null) !== true;
  const equal = args.length > 1 ? literalsEqual(args[0], args[1]) : undefined;
  return equal !== (standard === 'assert_eq');
}

/** Assertion diagnostics are evaluated only on the failure branch. */
function standardArguments(standard: string, args: readonly SyntaxNode[]): readonly SyntaxNode[] {
  const operands = ASSERTION_OPERANDS.get(standard);
  return operands === undefined || mayFail(standard, args) ? args : args.slice(0, operands);
}

/** The arm's arity and trailing comma admit this invocation. */
function armFitsShape(arm: MacroArm, argCount: number, trailingComma: boolean): boolean {
  return (
    arm.parameters.length === argCount &&
    (arm.trailingComma === 'optional' || arm.trailingComma === trailingComma)
  );
}

/** The grammar of an opaque forwarded fragment and the edition of expr
 * determine whether a more specific matcher can accept it. */
function hasOpaqueArgument(arm: MacroArm, args: readonly SyntaxNode[]): boolean {
  return args.some(
    (arg, i) =>
      (arg.type === 'metavariable' && !EXPR_FRAGMENT_KINDS.has(arm.parameters[i].kind)) ||
      arg.type === 'const_block' ||
      arg.text === '_',
  );
}

function selectedRuleArguments(
  rules: readonly (MacroArm | null)[],
  list: SyntaxNode,
  args: readonly SyntaxNode[],
  resolve: ResolveMacro,
  depth: number,
  budget: MacroBudget,
): readonly SyntaxNode[] {
  const trailingComma = significant(list).at(-1)?.type === ',';
  for (const arm of rules) {
    if (!arm) break; // An unsupported earlier arm could match.
    if (!armFitsShape(arm, args.length, trailingComma)) continue;
    if (hasOpaqueArgument(arm, args)) break;
    if (!arm.parameters.every((parameter, i) => matchesParameter(parameter, args[i]))) continue;
    const names = usedNames(arm.uses, resolve, depth, budget);
    return args.filter((_, i) => names.has(arm.parameters[i].name));
  }
  return [];
}

export function parseRustMacroArguments(
  input: RustMacroInput,
  resolve: ResolveMacro,
  depth = 0,
  budget: MacroBudget = newMacroBudget(),
): readonly SyntaxNode[] {
  if (!consumeMacroBudget(depth, budget)) return [];
  const evaluation = resolve(input.path);
  if (!evaluation) return [];
  const standard = 'standard' in evaluation ? evaluation.standard : undefined;
  const list = rustArgumentList(input, standard);
  if (!list) return [];
  const args = list.namedChildren.filter((node) => !node.type.endsWith('_comment'));
  if ('standard' in evaluation) return standardArguments(evaluation.standard, args);
  return selectedRuleArguments(evaluation.rules, list, args, resolve, depth, budget);
}
