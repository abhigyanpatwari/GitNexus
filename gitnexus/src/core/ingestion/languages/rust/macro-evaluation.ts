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
  'struct_expression',
  'field_initializer_list',
  'field_initializer',
  'base_field_initializer',
  'assignment_expression',
  'type_cast_expression',
  'range_expression',
]);

function evaluatesChild(parent: SyntaxNode, child: SyntaxNode): boolean {
  switch (parent.type) {
    case 'let_declaration':
    case 'match_expression':
      return child.id === parent.childForFieldName('value')?.id;
    case 'if_expression':
      return child.id === parent.childForFieldName('condition')?.id;
    case 'binary_expression':
      return (
        child.id === parent.childForFieldName('left')?.id ||
        !['&&', '||'].includes(parent.childForFieldName('operator')?.type ?? '')
      );
    default:
      return EAGER_NODES.has(parent.type);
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

function macroArm(rule: SyntaxNode): MacroArm | null {
  const pattern = rule.childForFieldName('left');
  const transcriber = rule.childForFieldName('right');
  if (!pattern || !transcriber) return null;
  const parts = significant(pattern);
  const last = parts.at(-1);
  const optionalComma =
    last?.type === 'token_repetition_pattern' && last.text.replace(/\s+/gu, '') === '$(,)?';
  if (optionalComma) parts.pop();
  const parameters = [];
  for (const [i, part] of parts.entries()) {
    if (i % 2 === 1) {
      if (part.type !== ',') return null;
    } else if (part.type === 'token_binding_pattern') {
      const kind = part.childForFieldName('type')?.text;
      const name = part.childForFieldName('name')?.text;
      if (!name || !['expr', 'expr_2021', 'block', 'ident'].includes(kind)) return null;
      parameters.push({ kind, name });
    } else if (part.type === 'identifier' || part.type.endsWith('_literal')) {
      parameters.push({ kind: 'exact', name: part.text });
    } else {
      return null;
    }
  }
  const body = parseMacroSource('fn f(){' + transcriber.text.slice(1, -1) + '}');
  const block = body.firstNamedChild?.childForFieldName('body');
  const uses: FragmentUses = { names: [], forwards: [] };
  if (
    block &&
    !body.hasError &&
    body.descendantsOfType([
      'attribute_item',
      'inner_attribute_item',
      'return_expression',
      'break_expression',
      'continue_expression',
      'macro_definition',
      'use_declaration',
    ]).length === 0
  )
    evaluatedFragments(block, uses);
  return {
    parameters,
    uses,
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

export function macroDefinitionEvaluation(definition: SyntaxNode): MacroEvaluation {
  for (let attr = definition.previousNamedSibling; attr; attr = attr.previousNamedSibling) {
    if (attr.type.endsWith('_comment')) continue;
    if (attr.type !== 'attribute_item') break;
    const spec = attr.firstNamedChild;
    const name = spec?.firstNamedChild?.text;
    if (
      !['allow', 'doc', 'macro_export'].includes(name ?? '') ||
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

/** Resolve nested forwarding in the invoking scope. Each expansion must prove
 * the next one; cyclic rules and unknown macros contribute no fragments. */
function usedNames(
  uses: FragmentUses,
  resolve: ResolveMacro,
  depth: number,
  budget: { remaining: number },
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

function matchesParameter(parameter: MacroArm['parameters'][number], arg: SyntaxNode): boolean {
  switch (parameter.kind) {
    case 'exact':
      return arg.text === parameter.name;
    case 'block':
      return arg.type === 'block';
    case 'ident':
      // The ident fragment also accepts keywords (including true and self).
      return /^(?:r#)?[_\p{XID_Start}][\p{XID_Continue}]*$/u.test(arg.text);
    default:
      return true;
  }
}

export function parseRustMacroArguments(
  input: RustMacroInput,
  resolve: ResolveMacro,
  depth = 0,
  budget = { remaining: 64 },
): readonly SyntaxNode[] {
  // Bound both long chains and a transcriber that forwards the same fragment many times.
  if (depth >= MAX_MACRO_NESTING || budget.remaining-- <= 0) return [];
  const evaluation = resolve(input.path);
  if (!evaluation) return [];
  const standard = 'standard' in evaluation ? evaluation.standard : undefined;
  const list = rustArgumentList(input, standard);
  if (!list) return [];
  const args = list.namedChildren.filter((node) => !node.type.endsWith('_comment'));
  if ('standard' in evaluation) {
    // Assertion diagnostics are evaluated only on the failure branch.
    if (standard === 'assert') return args.slice(0, 1);
    if (standard === 'assert_eq' || standard === 'assert_ne') return args.slice(0, 2);
    return args;
  }
  const trailingComma = significant(list).at(-1)?.type === ',';
  for (const arm of evaluation.rules) {
    if (!arm) break; // An unsupported earlier arm could match.
    if (
      arm.parameters.length !== args.length ||
      (arm.trailingComma !== 'optional' && arm.trailingComma !== trailingComma)
    )
      continue;
    // The grammar of an opaque forwarded fragment and the edition of expr
    // determine whether a more specific matcher can accept it.
    if (
      args.some(
        (arg, i) =>
          (arg.type === 'metavariable' &&
            !['expr', 'expr_2021'].includes(arm.parameters[i].kind)) ||
          arg.type === 'const_block' ||
          arg.text === '_',
      )
    )
      break;
    if (!arm.parameters.every((parameter, i) => matchesParameter(parameter, args[i]))) continue;
    const names = usedNames(arm.uses, resolve, depth, budget);
    return args.filter((_, i) => names.has(arm.parameters[i].name));
  }
  return [];
}
