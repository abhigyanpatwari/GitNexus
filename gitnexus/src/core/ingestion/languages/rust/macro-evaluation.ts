import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  parseMacroSource,
  rustMacroInput,
  rustArgumentList,
  rustMatchesGuard,
  type RustArgumentForm,
  type RustMacroInput,
} from './macro-argument-calls.js';

export const MAX_MACRO_NESTING = 8;
export type StandardCrate = 'std' | 'core' | 'alloc';
export const isStandardCrate = (name: string | undefined): name is StandardCrate =>
  name === 'std' || name === 'core' || name === 'alloc';

/** What the index knows of one macro of the standard library. */
interface StandardFacts {
  /** The crates that export it: `std` re-exports what `core` and `alloc` do, and adds its own. */
  readonly crates: ReadonlySet<StandardCrate>;
  /** `all` evaluates each argument; `assertion` its operands (a message only on failure); `first`
   * only the first (the rest is a pattern); `operands` the expressions of the operands of an `asm!`
   * (templates, directions and options are no expression); `none` takes tokens or literals. */
  readonly arguments: 'all' | 'assertion' | 'first' | 'operands' | 'none';
  /** An assertion states the condition (`condition`) or compares two operands. */
  readonly assertion?: 'condition' | 'equal' | 'unequal';
  /** It ends the evaluation that reaches it: no later expression of the sequence runs. */
  readonly diverges?: true;
  /** Its expansion writes items into the block it stands in. */
  readonly items?: true;
  /** The module of a macro that is not in the macro prelude (`std::task::ready!`). */
  readonly module?: string;
  /** It is also exported at the crate root, so the bare name is in the macro prelude (`std` exports
   * `is_x86_feature_detected!` both at the root and in `std::arch`). */
  readonly root?: true;
  /** Its tokens are read as an array (`vec![x; n]`) rather than as a list of expressions. */
  readonly array?: true;
}

const STD_CORE: ReadonlySet<StandardCrate> = new Set(['std', 'core']);
const STD_ALLOC: ReadonlySet<StandardCrate> = new Set(['std', 'alloc']);
const STD_ONLY: ReadonlySet<StandardCrate> = new Set(['std']);
const FACTS: Readonly<Record<string, StandardFacts>> = {
  print: { crates: STD_ONLY, arguments: 'all' },
  println: { crates: STD_ONLY, arguments: 'all' },
  eprint: { crates: STD_ONLY, arguments: 'all' },
  eprintln: { crates: STD_ONLY, arguments: 'all' },
  format: { crates: STD_ALLOC, arguments: 'all' },
  format_args: { crates: STD_CORE, arguments: 'all' },
  write: { crates: STD_CORE, arguments: 'all' },
  writeln: { crates: STD_CORE, arguments: 'all' },
  vec: { crates: STD_ALLOC, arguments: 'all', array: true },
  dbg: { crates: STD_ONLY, arguments: 'all' },
  try: { crates: STD_CORE, arguments: 'all' },
  panic: { crates: STD_CORE, arguments: 'all', diverges: true },
  unreachable: { crates: STD_CORE, arguments: 'all', diverges: true },
  todo: { crates: STD_CORE, arguments: 'all', diverges: true },
  unimplemented: { crates: STD_CORE, arguments: 'all', diverges: true },
  assert: { crates: STD_CORE, arguments: 'assertion', assertion: 'condition' },
  assert_eq: { crates: STD_CORE, arguments: 'assertion', assertion: 'equal' },
  assert_ne: { crates: STD_CORE, arguments: 'assertion', assertion: 'unequal' },
  debug_assert: { crates: STD_CORE, arguments: 'assertion', assertion: 'condition' },
  debug_assert_eq: { crates: STD_CORE, arguments: 'assertion', assertion: 'equal' },
  debug_assert_ne: { crates: STD_CORE, arguments: 'assertion', assertion: 'unequal' },
  matches: { crates: STD_CORE, arguments: 'first' },
  ready: { crates: STD_CORE, arguments: 'all', module: 'task' },
  pin: { crates: STD_CORE, arguments: 'all', module: 'pin' },
  env: { crates: STD_CORE, arguments: 'none' },
  option_env: { crates: STD_CORE, arguments: 'none' },
  concat: { crates: STD_CORE, arguments: 'none' },
  stringify: { crates: STD_CORE, arguments: 'none' },
  line: { crates: STD_CORE, arguments: 'none' },
  column: { crates: STD_CORE, arguments: 'none' },
  file: { crates: STD_CORE, arguments: 'none' },
  module_path: { crates: STD_CORE, arguments: 'none' },
  cfg: { crates: STD_CORE, arguments: 'none' },
  include_str: { crates: STD_CORE, arguments: 'none' },
  include_bytes: { crates: STD_CORE, arguments: 'none' },
  compile_error: { crates: STD_CORE, arguments: 'none' },
  is_x86_feature_detected: { crates: STD_ONLY, arguments: 'none', module: 'arch', root: true },
  is_aarch64_feature_detected: { crates: STD_ONLY, arguments: 'none', module: 'arch' },
  is_riscv_feature_detected: { crates: STD_ONLY, arguments: 'none', module: 'arch' },
  is_loongarch_feature_detected: { crates: STD_ONLY, arguments: 'none', module: 'arch' },
  is_s390x_feature_detected: { crates: STD_ONLY, arguments: 'none', module: 'arch' },
  assert_matches: { crates: STD_CORE, arguments: 'first' },
  debug_assert_matches: { crates: STD_CORE, arguments: 'first' },
  cfg_select: { crates: STD_CORE, arguments: 'none' },
  addr_of: { crates: STD_CORE, arguments: 'all', module: 'ptr' },
  addr_of_mut: { crates: STD_CORE, arguments: 'all', module: 'ptr' },
  offset_of: { crates: STD_CORE, arguments: 'none', module: 'mem' },
  asm: { crates: STD_CORE, arguments: 'operands', module: 'arch' },
  global_asm: { crates: STD_CORE, arguments: 'operands', module: 'arch' },
  naked_asm: { crates: STD_CORE, arguments: 'operands', module: 'arch' },
  include: { crates: STD_CORE, arguments: 'none', items: true },
  thread_local: { crates: STD_ONLY, arguments: 'none', items: true },
};
const STANDARD_FACTS: ReadonlyMap<string, StandardFacts> = new Map(Object.entries(FACTS));

export const standardMacroNames = (): readonly string[] => [...STANDARD_FACTS.keys()];

export const standardMacroFacts = (name: string): StandardFacts | undefined =>
  STANDARD_FACTS.get(name);

/** The standard macro a path names: `crate` and `module` as written (`std::task::ready` is crate
 * `std`, module `task`, name `ready`; a bare name has no crate), undefined where that crate does not
 * export a macro of that name there. */
export function standardMacroAt(
  name: string,
  crate?: StandardCrate,
  module?: string,
): MacroEvaluation | undefined {
  const facts = STANDARD_FACTS.get(name);
  if (facts === undefined || (facts.module !== module && !(facts.root && module === undefined)))
    return undefined;
  if (crate !== undefined && !facts.crates.has(crate)) return undefined;
  return crate === undefined ? { standard: name } : { standard: name, crate };
}

type StandardEvaluation = { standard: string; absolute?: boolean; crate?: StandardCrate };
export type MacroEvaluation = StandardEvaluation | { rules: readonly (MacroArm | null)[] };

interface FragmentUses {
  readonly names: string[];
  readonly forwards: (RustMacroInput & { readonly inLoop?: true })[];
}

interface MacroArm {
  readonly parameters: readonly { name: string; kind: string }[];
  readonly uses: FragmentUses;
  readonly trailingComma: boolean | 'optional';
  /** The transcriber can leave a loop around the invocation: it writes a `break` that no loop of
   * its own holds, or it cannot be read. A cached arm without the fact counts as breaking. */
  readonly breaks: boolean;
  /** The macro paths the transcriber was read with as standard macros, by name alone: a macro the
   * transcriber invokes is the one visible where the macro is invoked (rustc), which only the
   * invocation knows. When one of them names something else there, `cautious` replaces `uses`. */
  readonly assumed?: readonly string[];
  /** The transcriber writes an item, which its expansion brings into the block it stands in.
   * A cached arm without the fact is not known to write one. */
  readonly items?: boolean;
  /** The macros other than a standard one that the transcriber invokes, by path: each may write
   * items where the macro is invoked. */
  readonly invokes?: readonly string[];
  /** What the transcriber evaluates when none of `assumed` ends a sequence or leaves a loop. */
  readonly cautious?: FragmentUses;
  readonly cautiousBreaks?: boolean;
}

/**
 * One rule for what a call inside a macro argument may name: what the same call written outside the
 * macro, at that position, names. So a statement macro makes the names of its block uncertain only
 * where the index KNOWS it writes items: it resolves to a workspace macro with an arm that writes
 * one (or invokes such a macro at statement level), or it is `include!` or `thread_local!`. rustc
 * scopes block items to the whole block, calls before the invocation included. A macro the index
 * cannot resolve, another standard macro and an arm it cannot read are not known to write any, as
 * for a plain call in the same block.
 */
export function macroWritesItems(
  evaluation: MacroEvaluation | undefined,
  resolve: ResolveMacro,
  depth = 0,
): boolean {
  if (!evaluation || depth >= MAX_MACRO_NESTING) return false;
  if ('standard' in evaluation) return standardMacroFacts(evaluation.standard)?.items === true;
  return evaluation.rules.some(
    (arm) =>
      arm !== null &&
      (arm.items === true ||
        (arm.invokes ?? []).some((path) => invokedWritesItems(path, resolve, depth))),
  );
}

// `include!` writes the items of the file it names whether or not the prelude can be resolved.
const INCLUDE_PATH = /^(?:::)?(?:(?:std|core)::)?include$/u;

/** Whether a macro invoked at statement level by the path `path` names writes items. */
function invokedWritesItems(path: string, resolve: ResolveMacro, depth: number): boolean {
  return INCLUDE_PATH.test(path) || macroWritesItems(resolve(path), resolve, depth + 1);
}

/** Whether a statement invocation of the macro `path` names is known to write items. */
export function statementWritesItems(path: string, resolve: ResolveMacro): boolean {
  return invokedWritesItems(path, resolve, -1);
}

/** A macro of the macro prelude, written by its bare name. */
export function standardMacro(name: string): MacroEvaluation | undefined {
  return standardMacroAt(name);
}

const significant = (node: SyntaxNode | null) =>
  node?.children.slice(1, -1).filter((child) => !child.type.endsWith('_comment')) ?? [];

// A metavariable in a pattern, closure body, attribute, or another macro's
// token tree has no expression-evaluation guarantee. Follow only eager operands.
function evaluatedFragments(
  node: SyntaxNode,
  out: FragmentUses,
  resolve: ResolveMacro,
  inLoop = false,
): void {
  if (node.type === 'metavariable') {
    out.names.push(node.text);
  } else if (node.type === 'macro_invocation') {
    const input = rustMacroInput(node, true);
    if (input) out.forwards.push(inLoop ? { ...input, inLoop: true } : input);
  } else {
    for (const child of node.namedChildren) {
      if (evaluatesChild(node, child, resolve))
        evaluatedFragments(child, out, resolve, inLoop || LOOPS.has(node.type));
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

/** A loop or a block that declares the label `label`: a `break 'label` below it names this one. */
const declaresLabel = (node: SyntaxNode, label: string): boolean =>
  (LOOPS.has(node.type) || node.type === 'block') && labelOf(node) === label;

/** `break 'label` leaves only the labeled block it names, so execution continues after that block.
 * A nearer construct that declares the same label is the target of the breaks inside it, and a
 * closure, async block or nested fn is a body a `break` cannot cross. */
function breaksOwnLabel(block: SyntaxNode): boolean {
  const label = labelOf(block);
  return label !== undefined && breaksToLabel(block, label);
}

function breaksToLabel(node: SyntaxNode, label: string): boolean {
  return node.namedChildren.some((child) => {
    if (BREAK_BARRIERS.has(child.type) || declaresLabel(child, label)) return false;
    if (child.type === 'break_expression' && labelOf(child) === label) return true;
    return breaksToLabel(child, label);
  });
}

/** Whether an invocation met on the way can leave the loop (`label`, `nested` as for `breaksOutOf`). */
type MacroBreaks = (invocation: SyntaxNode, label: string | undefined, nested: boolean) => boolean;

/**
 * Whether a `break` can leave the loop whose label is `label`: an unlabeled `break` leaves the
 * innermost loop around it (`nested` once a loop of its own sits between), a labeled one the
 * loop that carries the label. A macro invocation is asked, since its expansion may hold one.
 */
function breaksOutOf(
  node: SyntaxNode,
  label: string | undefined,
  nested: boolean,
  macros: MacroBreaks,
): boolean {
  return node.namedChildren.some((child) => breaksAt(child, label, nested, macros));
}

function breaksAt(
  child: SyntaxNode,
  label: string | undefined,
  nested: boolean,
  macros: MacroBreaks,
): boolean {
  if (child.type === 'macro_invocation') return macros(child, label, nested);
  if (BREAK_BARRIERS.has(child.type)) return false;
  if (child.type === 'break_expression') {
    const target = labelOf(child);
    if (target === undefined ? !nested : target === label) return true;
  }
  // The breaks below a construct that declares the same label name that one, not this loop.
  const named = label !== undefined && declaresLabel(child, label) ? undefined : label;
  return breaksOutOf(child, named, nested || LOOPS.has(child.type), macros);
}

interface BreakContext {
  readonly resolve: ResolveMacro;
  readonly depth: number;
  readonly budget: MacroBudget;
}

/**
 * Whether the expansion of one invocation can leave the loop around it. It can through an
 * argument it evaluates (`forward!(break)`, whose tokens are the caller's, so a label may name the
 * caller's loop), or through its transcriber: an unlabeled `break` there leaves the innermost loop
 * of the expansion site, while a label is hygienic and cannot name the caller's. A macro that
 * cannot be resolved or read may break; a standard macro only through its arguments.
 */
function macroMayBreak(
  input: RustMacroInput,
  label: string | undefined,
  nested: boolean,
  context: BreakContext,
): boolean {
  const call = evaluateInvocation(input, context.resolve, context.depth, context.budget);
  if (!call) return true;
  const deeper = { ...context, depth: context.depth + 1 };
  const macros = macrosMayBreak(deeper);
  if (call.args.some((arg) => breaksAt(arg, label, nested, macros))) return true;
  return 'rules' in call.evaluation && rulesMayBreak(call.evaluation.rules, nested, deeper);
}

function rulesMayBreak(
  rules: readonly (MacroArm | null)[],
  nested: boolean,
  context: BreakContext,
): boolean {
  if (rules.length === 0 || rules.includes(null)) return true;
  return (
    !nested &&
    rules.some((arm) => {
      if (!arm) return true;
      const uses = usesAt(arm, context.resolve);
      const breaks = uses === arm.cautious ? (arm.cautiousBreaks ?? arm.breaks) : arm.breaks;
      return (
        breaks !== false ||
        // An unlabeled break in a forwarded invocation leaves the innermost loop.
        uses.forwards.some(
          (forward) => !forward.inLoop && macroMayBreak(forward, undefined, false, context),
        )
      );
    })
  );
}

function macrosMayBreak(context: BreakContext): MacroBreaks {
  return (invocation, label, nested) => {
    const input = rustMacroInput(invocation, true);
    return !input || macroMayBreak(input, label, nested, context);
  };
}

/** An unconditional return, break or continue prevents evaluation of later expressions in the same sequence. */
function exitsExpression(node: SyntaxNode | null, resolve: ResolveMacro): boolean {
  if (!node) return false;
  switch (node.type) {
    case 'return_expression':
    case 'break_expression':
    case 'continue_expression':
      return true;
    case 'block':
      return (
        node.namedChildren.some((child) => exitsExpression(child, resolve)) && !breaksOwnLabel(node)
      );
    case 'loop_expression':
      // Without a `break` that leaves it a `loop` never completes (it diverges, or a
      // return leaves the function), so nothing after it in the sequence runs. A
      // `break` in a loop nested in it, or labeled for another loop, leaves that one.
      return !breaksOutOf(
        node,
        labelOf(node),
        false,
        macrosMayBreak({ resolve, depth: 0, budget: newMacroBudget() }),
      );
    case 'expression_statement':
    case 'parenthesized_expression':
    case 'else_clause':
      return exitsExpression(node.firstNamedChild, resolve);
    // Only the initializer runs before the next statement: a `let ... else` leaves through its
    // else block only when the pattern fails, so that block does not end the sequence.
    case 'let_declaration':
      return exitsExpression(node.childForFieldName('value'), resolve);
    case 'if_expression': {
      const known = literalBoolean(node.childForFieldName('condition'));
      if (known !== undefined)
        return exitsExpression(
          node.childForFieldName(known ? 'consequence' : 'alternative'),
          resolve,
        );
      return (
        exitsExpression(node.childForFieldName('consequence'), resolve) &&
        exitsExpression(node.childForFieldName('alternative'), resolve)
      );
    }
    case 'match_expression': {
      if (exitsExpression(node.childForFieldName('value'), resolve)) return true;
      const body = node.childForFieldName('body');
      const arms = body?.namedChildren.filter((arm) => arm.type === 'match_arm');
      return (
        !!arms?.length &&
        arms.every((arm) => exitsExpression(arm.childForFieldName('value'), resolve))
      );
    }
    case 'macro_invocation':
      return divergesAlways(node, resolve);
    default:
      // An eager expression runs its operands in order, so one that diverges ends the sequence
      // (`f(return)`, `(return, 1)`, `x = return`); a short-circuit or branch is handled above.
      return (
        EAGER_NODES.has(node.type) &&
        node.namedChildren.some((child) => exitsExpression(child, resolve))
      );
  }
}

/** `panic!` and its relatives never return, whatever follows them in the block. */
function divergesAlways(invocation: SyntaxNode, resolve: ResolveMacro): boolean {
  const input = rustMacroInput(invocation, true);
  const evaluation = input && resolve(input.path);
  return (
    evaluation !== undefined &&
    'standard' in evaluation &&
    standardMacroFacts(evaluation.standard)?.diverges === true
  );
}

function reachedInSequence(child: SyntaxNode, resolve: ResolveMacro): boolean {
  for (
    let previous = child.previousNamedSibling;
    previous;
    previous = previous.previousNamedSibling
  ) {
    if (exitsExpression(previous, resolve)) return false;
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

function evaluatesChild(parent: SyntaxNode, child: SyntaxNode, resolve: ResolveMacro): boolean {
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
      return loopChild(parent, child) && reachedInSequence(child, resolve);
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
    case 'const_block':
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
      return EAGER_NODES.has(parent.type) && reachedInSequence(child, resolve);
  }
}

/** Evaluating a closure or an async block constructs a value without entering its body.
 * `resolve` names the macros an invocation among the expressions refers to. */
export function isEvaluatedIn(
  node: SyntaxNode,
  expression: SyntaxNode,
  resolve: ResolveMacro,
): boolean {
  for (let child = node; child.id !== expression.id; ) {
    const parent = child.parent;
    if (!parent || !evaluatesChild(parent, child, resolve)) return false;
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

// Constructs that need a scope model of their own: a transcriber that holds one is not read for the
// fragments it evaluates, and it may leave the loop of its caller. A `break` or `continue` is no
// such construct: `exitsExpression` orders the fragments around it as it does in an argument.
const UNFOLLOWED = [
  'attribute_item',
  'inner_attribute_item',
  'macro_definition',
  'use_declaration',
];

// A transcriber is read before any invocation of it is resolved, so a macro it invokes is known
// only by the name of a standard macro. Any other macro there may break (`macroMayBreak`).
const STANDARD_PATH = /^(?:::)?(std|core|alloc)::(?:(\w+)::)?(?:r#)?(\w+)$/u;
const STANDARD_BY_NAME: ResolveMacro = (path) => {
  const written = STANDARD_PATH.exec(path);
  if (!written) return standardMacro(path.replace(/^r#/u, ''));
  return standardMacroAt(written[3], written[1] as StandardCrate, written[2]);
};

// What a transcriber can bring into the block it expands in.
const ITEMS = new Set([
  'function_item',
  'struct_item',
  'enum_item',
  'union_item',
  'const_item',
  'static_item',
  'type_item',
  'trait_item',
  'impl_item',
  'mod_item',
  'foreign_mod_item',
  'use_declaration',
  'extern_crate_declaration',
  'macro_definition',
]);

/** The invocation a statement of the expansion is, or undefined: written as a statement, or as the
 * trailing expression, which the expansion of a statement macro reads as a statement too. */
function statementInvocation(statement: SyntaxNode): SyntaxNode | undefined {
  if (statement.type === 'macro_invocation') return statement;
  const inner = statement.firstNamedChild;
  return statement.type === 'expression_statement' && inner?.type === 'macro_invocation'
    ? inner
    : undefined;
}

/** What the statements of the expansion bring into the block it stands in: an item they write, and
 * the macros they invoke, which `macroWritesItems` asks the invocation about (a name that is a
 * standard macro here may be a caller's macro there). A statement inside a closure, an inner block
 * or a nested body is a scope of its own, so none counts. */
function statementItems(block: SyntaxNode): { items: boolean; invokes: string[] } {
  const invokes = new Set<string>();
  let items = false;
  for (const statement of block.namedChildren) {
    items ||= ITEMS.has(statement.type);
    const call = statementInvocation(statement);
    if (!call) continue;
    // The macro the name binds is the one visible where the macro is invoked: a standard name too.
    invokes.add(rustMacroInput(call, true)?.path ?? '');
  }
  return { items, invokes: [...invokes] };
}

/** A reachable unlabeled break with no intervening loop leaves the invocation's loop. */
function transcriberBreaks(block: SyntaxNode, resolve: ResolveMacro): boolean {
  return block.descendantsOfType('break_expression').some((statement) => {
    if (labelOf(statement) !== undefined) return false;
    for (let parent = statement.parent; parent && parent.id !== block.id; parent = parent.parent) {
      if (LOOPS.has(parent.type) || BREAK_BARRIERS.has(parent.type)) return false;
    }
    return isEvaluatedIn(statement, block, resolve);
  });
}

function readTranscriber(transcriber: SyntaxNode): {
  uses: FragmentUses;
  breaks: boolean;
  items: boolean;
  invokes?: readonly string[];
  assumed?: readonly string[];
  cautious?: FragmentUses;
  cautiousBreaks?: boolean;
} {
  const body = parseMacroSource('fn f(){' + transcriber.text.slice(1, -1) + '}');
  const block = body.firstNamedChild?.childForFieldName('body');
  const uses: FragmentUses = { names: [], forwards: [] };
  if (!block || body.hasError) return { uses, breaks: true, items: false };
  const { items, invokes } = statementItems(block);
  const written = { items, ...(invokes.length > 0 && { invokes }) };
  if (body.descendantsOfType(UNFOLLOWED).length > 0) return { uses, breaks: true, ...written };
  const assumed = new Set<string>();
  const resolveStandard: ResolveMacro = (path) => {
    const standard = STANDARD_BY_NAME(path);
    if (standard) assumed.add(path);
    return standard;
  };
  evaluatedFragments(block, uses, resolveStandard);
  // Forwarded macros are evaluated at the invocation with its own name bindings.
  const breaks = transcriberBreaks(block, resolveStandard);
  const read = { uses, breaks, ...written };
  if (assumed.size === 0) return read;
  const cautious: FragmentUses = { names: [], forwards: [] };
  evaluatedFragments(block, cautious, () => undefined);
  const cautiousBreaks = transcriberBreaks(block, () => undefined);
  return {
    ...read,
    assumed: [...assumed],
    cautious,
    ...(breaks !== cautiousBreaks && { cautiousBreaks }),
  };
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
    ...readTranscriber(transcriber),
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
  const crate = root?.text;
  if (
    tokens.length !== 5 ||
    !isStandardCrate(crate) ||
    separator?.type !== '::' ||
    bang?.type !== '!' ||
    args?.type !== 'token_tree' ||
    !target ||
    !standardMacroAt(target.text, crate)
  )
    return;
  const contents = significant(args);
  if (contents.length === 1 && compact(contents[0]) === '$(' + name + ')*')
    return { standard: target.text, absolute, crate };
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
      evaluatedFragments(expr, nested, resolve);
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

const ASSERTION_OPERANDS = { condition: 1, equal: 2, unequal: 2 } as const;

/** Like a conditional branch, a failure path counts unless a literal outcome rules it out. */
function mayFail(
  assertion: 'condition' | 'equal' | 'unequal',
  args: readonly SyntaxNode[],
): boolean {
  if (assertion === 'condition') return literalBoolean(args[0] ?? null) !== true;
  const equal = args.length > 1 ? literalsEqual(args[0], args[1]) : undefined;
  return equal !== (assertion === 'equal');
}

/** The argument expressions a standard macro evaluates. Assertion diagnostics are evaluated only on
 * the failure branch. */
function standardArguments(standard: string, args: readonly SyntaxNode[]): readonly SyntaxNode[] {
  const facts = standardMacroFacts(standard);
  if (facts?.arguments === 'none') return [];
  if (facts?.arguments === 'first') return args.slice(0, 1);
  const assertion = facts?.arguments === 'assertion' ? facts.assertion : undefined;
  if (assertion === undefined || mayFail(assertion, args)) return args;
  return args.slice(0, ASSERTION_OPERANDS[assertion]);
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

/** The fragments an arm evaluates where it is invoked: those it was read with, if each macro it took
 * for a standard one is that standard macro here, else those it keeps when none of them is. */
function usesAt(arm: MacroArm, resolve: ResolveMacro): FragmentUses {
  const standardHere = (path: string) => {
    const expected = STANDARD_BY_NAME(path);
    const actual = resolve(path);
    return (
      expected !== undefined &&
      actual !== undefined &&
      'standard' in expected &&
      'standard' in actual &&
      expected.standard === actual.standard
    );
  };
  return arm.cautious && arm.assumed?.every(standardHere) === false ? arm.cautious : arm.uses;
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
    const names = usedNames(usesAt(arm, resolve), resolve, depth, budget);
    return args.filter((_, i) => names.has(arm.parameters[i].name));
  }
  return [];
}

interface EvaluatedInvocation {
  readonly evaluation: MacroEvaluation;
  readonly args: readonly SyntaxNode[];
}

/** The macro an invocation names and the argument expressions it evaluates; undefined when the
 * macro cannot be resolved, the tokens cannot be read as arguments, or the budget ran out. */
function evaluateInvocation(
  input: RustMacroInput,
  resolve: ResolveMacro,
  depth: number,
  budget: MacroBudget,
): EvaluatedInvocation | undefined {
  if (!consumeMacroBudget(depth, budget)) return;
  const evaluation = resolve(input.path);
  if (!evaluation) return;
  const standard = 'standard' in evaluation ? evaluation.standard : undefined;
  if (standard !== undefined && standardMacroFacts(standard)?.arguments === 'none')
    return { evaluation, args: [] };
  const list = rustArgumentList(input, argumentForm(standard));
  if (!list) return;
  const args = list.namedChildren.filter((node) => !node.type.endsWith('_comment'));
  return {
    evaluation,
    args:
      'standard' in evaluation
        ? standardArguments(evaluation.standard, args)
        : selectedRuleArguments(evaluation.rules, list, args, resolve, depth, budget),
  };
}

/** How the tokens of the standard macro `standard` are read, from its facts. */
function argumentForm(standard: string | undefined): RustArgumentForm {
  const facts = standard === undefined ? undefined : standardMacroFacts(standard);
  if (facts?.arguments === 'first') return 'first';
  if (facts?.arguments === 'operands') return 'operands';
  return facts?.array === true ? 'array' : 'list';
}

/** The guards the invocation evaluates, with the names each pattern binds: the guard of a
 * `matches!`, which runs when the pattern matches. */
export function parseRustMacroGuards(
  input: RustMacroInput,
  resolve: ResolveMacro,
): readonly { expression: SyntaxNode; bindings: ReadonlySet<string> }[] {
  const evaluation = resolve(input.path);
  const standard = evaluation && 'standard' in evaluation ? evaluation.standard : undefined;
  if (argumentForm(standard) !== 'first') return [];
  const guard = rustMatchesGuard(input);
  return guard ? [guard] : [];
}

export function parseRustMacroArguments(
  input: RustMacroInput,
  resolve: ResolveMacro,
  depth = 0,
  budget: MacroBudget = newMacroBudget(),
): readonly SyntaxNode[] {
  return evaluateInvocation(input, resolve, depth, budget)?.args ?? [];
}
