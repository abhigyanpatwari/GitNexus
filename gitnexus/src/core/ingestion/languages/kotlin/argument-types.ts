/**
 * Kotlin call-site argument types for overload narrowing (#4349).
 *
 * Spellings match the parameter side (`extractSimpleTypeName` of the declared
 * type), and `''` marks a type that is unknown. An argument is typed only when
 * its declared type cannot make a different overload apply:
 *   - literals, and `Name(...)` constructor calls;
 *   - identifiers naming a parameter or local declared with a plain,
 *     non-null, non-generic type, or initialized from a literal or a
 *     constructor call.
 * Everything else stays unknown: nullable (`T?`) and generic types erase to a
 * spelling a different overload shares, `Int` variables do not get the literal
 * conversion to `Long` that `5` gets, and a variable tested with `is` or cast
 * with `as` may be smart-cast to a subtype that a more specific overload takes.
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';

/** Argument types for a call's `value_argument` and trailing lambda nodes. */
export function kotlinArgumentTypes(args: readonly SyntaxNode[]): string[] {
  // A named argument binds by name and a spread (`*xs`) fills several
  // parameters, so no argument's slot is known.
  if (args.some(bindsOutOfSlot)) return args.map(() => '');
  return args.map(argumentType);
}

function bindsOutOfSlot(arg: SyntaxNode): boolean {
  return arg.children.some((child) => !child.isNamed && (child.type === '=' || child.type === '*'));
}

function argumentType(arg: SyntaxNode): string {
  if (arg.type !== 'value_argument') return '';
  const value = arg.namedChild(0);
  if (value === null) return '';
  if (value.type === 'simple_identifier') return declaredIdentifierType(value);
  return expressionType(value);
}

/** The type of a literal or constructor call, or `''`. */
function expressionType(value: SyntaxNode): string {
  switch (value.type) {
    case 'integer_literal':
      return integerLiteralType(value.text);
    case 'long_literal':
      return 'Long';
    case 'real_literal':
      return /[fF]$/.test(value.text) ? 'Float' : 'Double';
    case 'string_literal':
    case 'line_string_literal':
    case 'multi_line_string_literal':
      return 'String';
    case 'character_literal':
      return 'Char';
    case 'boolean_literal':
      return 'Boolean';
    case 'call_expression': {
      const callee = value.namedChild(0);
      return callee?.type === 'simple_identifier' && isUppercaseName(callee.text)
        ? callee.text
        : '';
    }
    default:
      return '';
  }
}

const INT_MAX = 0x7fffffffn;

/** An integer literal is an `Int`, or a `Long` when `Int` cannot hold it. */
function integerLiteralType(text: string): string {
  try {
    return BigInt(text.replaceAll('_', '')) > INT_MAX ? 'Long' : 'Int';
  } catch {
    return '';
  }
}

function isUppercaseName(text: string): boolean {
  const first = text.codePointAt(0);
  return first !== undefined && first >= 0x41 && first <= 0x5a;
}

/** A variable's declared type as an argument spelling, or `''`. */
function variableTypeSpelling(typeNode: SyntaxNode | undefined): string {
  if (typeNode?.type !== 'user_type' || typeNode.namedChildCount !== 1) return '';
  const name = typeNode.namedChild(0);
  if (name?.type !== 'type_identifier') return '';
  // `Int` variables do not convert to `Long`; only literals do.
  return name.text === 'Int' ? '' : name.text;
}

const TYPE_NODES: ReadonlySet<string> = new Set([
  'user_type',
  'nullable_type',
  'function_type',
  'parenthesized_type',
]);

function typeChild(node: SyntaxNode): SyntaxNode | undefined {
  return (
    node.namedChildren.find((child) => child !== null && TYPE_NODES.has(child.type)) ?? undefined
  );
}

/** Callables whose body can read the locals of the callable around them. */
const CAPTURING_TYPES: ReadonlySet<string> = new Set(['lambda_literal', 'anonymous_function']);

/** Declarations whose names cannot be read from the code inside them. */
const STOP_TYPES: ReadonlySet<string> = new Set([
  'class_body',
  'class_declaration',
  'object_declaration',
  'companion_object',
  'source_file',
  'secondary_constructor',
  'anonymous_initializer',
]);

/**
 * Resolve an identifier argument to the type of the parameter or local it
 * names, walking outward through enclosing scopes. Stops at the enclosing
 * class or file: properties can be overridden or reassigned from elsewhere.
 */
function declaredIdentifierType(identifier: SyntaxNode): string {
  const name = identifier.text;
  if (name === 'it') return '';
  let child: SyntaxNode = identifier;
  for (let node = identifier.parent; node !== null; child = node, node = node.parent) {
    if (STOP_TYPES.has(node.type)) return '';
    const declared = declaredIn(node, child, name, identifier.startIndex);
    if (declared !== undefined) {
      return declared === '' || smartCastNames(node).has(name) ? '' : declared;
    }
    // A member function cannot see the locals of anything around it; a local
    // function (declared in a block) and a lambda can.
    if (node.type === 'function_declaration' && node.parent?.type !== 'statements') return '';
  }
  return '';
}

/** The type `node` declares `name` with, as seen from its child `use`. */
function declaredIn(
  node: SyntaxNode,
  use: SyntaxNode,
  name: string,
  at: number,
): string | undefined {
  switch (node.type) {
    case 'function_declaration':
    case 'anonymous_function':
      return parameterType(node, name);
    case 'lambda_literal':
      return lambdaParameterType(node, name);
    case 'statements': {
      const local = blockLocals(node).get(name);
      return local !== undefined && local.end <= at ? local.type : undefined;
    }
    case 'for_statement': {
      // The loop variable is in scope in the body, not the iterated expression.
      if (use.type !== 'control_structure_body') return undefined;
      const variable = node.namedChildren.find((c) => c?.type === 'variable_declaration');
      return variable !== undefined && variableName(variable) === name
        ? variableTypeSpelling(typeChild(variable))
        : undefined;
    }
    case 'catch_block': {
      if (use.type !== 'statements') return undefined;
      const caught = node.namedChildren.find((c) => c?.type === 'simple_identifier');
      return caught?.text === name ? variableTypeSpelling(typeChild(node)) : undefined;
    }
    default:
      return undefined;
  }
}

function parameterType(fn: SyntaxNode, name: string): string | undefined {
  const params = fn.namedChildren.find((c) => c?.type === 'function_value_parameters');
  for (const param of params?.namedChildren ?? []) {
    if (param?.type !== 'parameter') continue;
    const declared = param.namedChildren.find((c) => c?.type === 'simple_identifier');
    if (declared?.text === name) return variableTypeSpelling(typeChild(param));
  }
  return undefined;
}

function lambdaParameterType(lambda: SyntaxNode, name: string): string | undefined {
  const params = lambda.namedChildren.find((c) => c?.type === 'lambda_parameters');
  for (const param of params?.namedChildren ?? []) {
    if (param?.type === 'variable_declaration' && variableName(param) === name) {
      return variableTypeSpelling(typeChild(param));
    }
    // A destructured `(a, b) ->` binds names whose types are not declared here.
    if (param?.type === 'multi_variable_declaration' && param.text.includes(name)) return '';
  }
  return undefined;
}

function variableName(variable: SyntaxNode): string | undefined {
  return variable.namedChildren.find((c) => c?.type === 'simple_identifier')?.text;
}

interface BlockLocal {
  /** Offset where the declaration ends; the local is visible after it. */
  readonly end: number;
  readonly type: string;
}

type TreeCache<T> = WeakMap<object, Map<number, T>>;

function cached<T>(cache: TreeCache<T>, node: SyntaxNode, build: () => T): T {
  let byNode = cache.get(node.tree);
  if (byNode === undefined) {
    byNode = new Map();
    cache.set(node.tree, byNode);
  }
  let value = byNode.get(node.id);
  if (value === undefined) {
    value = build();
    byNode.set(node.id, value);
  }
  return value;
}

/** Locals per block, built once so each argument lookup is a map read. */
const blockLocalsByTree: TreeCache<ReadonlyMap<string, BlockLocal>> = new WeakMap();

function blockLocals(block: SyntaxNode): ReadonlyMap<string, BlockLocal> {
  return cached(blockLocalsByTree, block, () => {
    const locals = new Map<string, BlockLocal>();
    for (const statement of block.namedChildren) {
      if (statement?.type !== 'property_declaration') continue;
      const variable = statement.namedChildren.find((c) => c?.type === 'variable_declaration');
      const name = variable === undefined ? undefined : variableName(variable);
      // A block cannot redeclare a local, so the first declaration is the one.
      if (variable === undefined || name === undefined || locals.has(name)) continue;
      locals.set(name, { end: statement.endIndex, type: localType(statement, variable) });
    }
    return locals;
  });
}

function localType(statement: SyntaxNode, variable: SyntaxNode): string {
  const declared = typeChild(variable);
  if (declared !== undefined) return variableTypeSpelling(declared);
  // `val b = ListB()` / `val s = "x"`; anything else needs inference.
  const value = statement.namedChildren.find(
    (c) => c !== null && c.id !== variable.id && c.type !== 'binding_pattern_kind',
  );
  const type = value === undefined ? '' : expressionType(value);
  return type === 'Int' ? '' : type;
}

/**
 * Names that a scope tests with `is` (an `if`/`when` condition, or a `when`
 * subject with an `is` branch) or casts with `as`. After either, Kotlin may
 * smart-cast the variable to a subtype, which can make a more specific
 * overload apply than the declared type would.
 */
const smartCastsByTree: TreeCache<ReadonlySet<string>> = new WeakMap();

function smartCastNames(scope: SyntaxNode): ReadonlySet<string> {
  return cached(smartCastsByTree, scope, () => {
    const names = new Set<string>();
    for (const node of scope.descendantsOfType([
      'check_expression',
      'as_expression',
      'when_expression',
    ])) {
      if (node === null) continue;
      if (node.type === 'when_expression') {
        const subject = node.namedChildren.find((c) => c?.type === 'when_subject');
        const tested = subject?.namedChildren.at(-1);
        if (
          tested?.type === 'simple_identifier' &&
          node.descendantsOfType('type_test').length > 0
        ) {
          names.add(tested.text);
        }
        continue;
      }
      const operand = node.namedChild(0);
      if (operand?.type === 'simple_identifier') names.add(operand.text);
    }
    return names;
  });
}
