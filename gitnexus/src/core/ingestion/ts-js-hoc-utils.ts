import path from 'node:path';

import type { CaptureMatch } from 'gitnexus-shared';
import { sourceRangeKey, type SyntaxNode } from './utils/ast-helpers.js';
import { decodeIdentifierEscapes } from './utils/ecmascript-literals.js';

// Member-expression callees that should never classify a callback-wrapped
// binding as a top-level Function. This covers callback-taking Array methods
// plus a few value-returning methods that share the same AST shape.
export const ARRAY_METHOD_HOC_BLOCKLIST = [
  'map',
  'filter',
  'reduce',
  'forEach',
  'find',
  'findIndex',
  'some',
  'every',
  'flatMap',
  'sort',
  'splice',
  'slice',
  'concat',
  'fill',
  'copyWithin',
  'join',
  'flat',
  'at',
  'entries',
  'keys',
  'values',
  'indexOf',
  'lastIndexOf',
  'includes',
  'pop',
  'push',
  'shift',
  'unshift',
  'reverse',
  'reduceRight',
  'toSorted',
  'toReversed',
  'toSpliced',
  'with',
  'then',
  'catch',
  'finally',
  'from',
] as const;

export const ARRAY_METHOD_HOC_BLOCKLIST_SET: ReadonlySet<string> = new Set(
  ARRAY_METHOD_HOC_BLOCKLIST,
);

// Identifier-callee default exports stay intentionally conservative: only a
// few obvious callback-taking built-ins are suppressed here. Framework HOCs
// like defineEventHandler still pass through and are named from the module.
export const DEFAULT_EXPORT_IDENTIFIER_BLOCKLIST = [
  'setTimeout',
  'setInterval',
  'queueMicrotask',
  'requestAnimationFrame',
  'requestIdleCallback',
] as const;

export const DEFAULT_EXPORT_IDENTIFIER_BLOCKLIST_SET: ReadonlySet<string> = new Set(
  DEFAULT_EXPORT_IDENTIFIER_BLOCKLIST,
);

export const nodeTimerFunctions: ReadonlySet<string> = new Set([
  'setTimeout',
  'setInterval',
  'setImmediate',
]);
const registrationNames = new Set([...DEFAULT_EXPORT_IDENTIFIER_BLOCKLIST, ...nodeTimerFunctions]);
const nodeGlobalReceivers = new Set(['globalThis', 'global']);
const globalReceivers = new Set(['globalThis', 'window', 'self', 'global']);
const registrationHandles = new WeakMap<SyntaxNode['tree'], ReadonlySet<number>>();

/** Which ambient binding would make this direct call a host callback registration? */
export function registrationGlobal(callee: SyntaxNode | null): string | undefined {
  if (callee?.type === 'identifier') {
    const name = decodeIdentifierEscapes(callee.text);
    if (registrationNames.has(name)) return name;
  }
  if (callee?.type !== 'member_expression') return undefined;
  const property = callee.childForFieldName('property');
  if (!property) return undefined;
  const member = decodeIdentifierEscapes(property.text);
  if (!registrationNames.has(member)) return undefined;
  const object = callee.childForFieldName('object');
  if (object?.type !== 'identifier') return undefined;
  const name = decodeIdentifierEscapes(object.text);
  const receivers = DEFAULT_EXPORT_IDENTIFIER_BLOCKLIST_SET.has(member)
    ? globalReceivers
    : nodeGlobalReceivers;
  return receivers.has(name) ? name : undefined;
}

/** Scope extraction may reparse a worker tree whose grammar differs (TS vs TSX). */
function registrationStructureTree(
  root: SyntaxNode,
  cachedTree: unknown,
): SyntaxNode['tree'] | undefined {
  if (!cachedTree || root.tree === cachedTree) return undefined;
  const other = (cachedTree as SyntaxNode['tree']).rootNode;
  return other?.startIndex === root.startIndex && other.text === root.text ? other.tree : undefined;
}

export function clearRegistrationHandles(root: SyntaxNode, cachedTree?: unknown): void {
  registrationHandles.delete(root.tree);
  if (cachedTree && registrationHandles.has(cachedTree as SyntaxNode['tree'])) {
    const other = registrationStructureTree(root, cachedTree);
    if (other) registrationHandles.delete(other);
  }
}

/** Drop only the callable capture; the declaration's value and callback scopes remain. */
export function omitRegistrationFunctions(
  root: SyntaxNode,
  handles: ReadonlyMap<number, string>,
  captures: CaptureMatch[],
  cachedTree?: unknown,
): void {
  const positions = new Set(handles.keys());
  registrationHandles.set(root.tree, positions);
  const other = registrationStructureTree(root, cachedTree);
  if (other) registrationHandles.set(other, positions);
  const ranges = new Set(handles.values());
  let kept = 0;
  for (const match of captures) {
    const name = match['@declaration.name'];
    if (match['@declaration.function'] && name && ranges.has(sourceRangeKey(name.range))) continue;
    captures[kept++] = match;
  }
  captures.length = kept;
}

export function isRegistrationHandle(declarator: SyntaxNode | null | undefined): boolean {
  return (
    declarator?.type === 'variable_declarator' &&
    registrationHandles.get(declarator.tree)?.has(declarator.startIndex) === true
  );
}

export const ARRAY_CALLBACK_METHODS: ReadonlySet<string> = new Set([
  'map',
  'filter',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'forEach',
  'reduce',
  'reduceRight',
  'some',
  'every',
  'flatMap',
  'sort',
]);

export function buildNotAnyOfPredicate(captureName: string, values: readonly string[]): string {
  return `(#not-any-of? @${captureName} ${values.map((value) => `"${value}"`).join(' ')})`;
}

export const ARRAY_METHOD_NOT_ANY_OF_PREDICATE = buildNotAnyOfPredicate(
  'callee',
  ARRAY_METHOD_HOC_BLOCKLIST,
);

// Keep the graph declaration on its binding and the identity on the wrapped callable.
export const lexicalHocDefinitionQuery = `
(lexical_declaration
  (variable_declarator
    name: (identifier) @name
    value: (call_expression
      function: (identifier)
      arguments: (arguments [(arrow_function) (function_expression)] @callable)))) @definition.function

(lexical_declaration
  (variable_declarator
    name: (identifier) @name
    value: (call_expression
      function: (member_expression property: (property_identifier) @callee)
      arguments: (arguments [(arrow_function) (function_expression)] @callable)))
  ${ARRAY_METHOD_NOT_ANY_OF_PREDICATE}) @definition.function`;

// `#not-any-of?` cannot share a query with another `#not-any-of?` on a
// different capture: the earlier predicate is ignored. Pair-HOC rules already
// use `#not-any-of? @callee`, so the identifier blocklist is `#not-eq?`
// chains on `@hoc` instead. Same names, same capture.
export const DEFAULT_EXPORT_IDENTIFIER_NOT_ANY_OF_PREDICATE =
  DEFAULT_EXPORT_IDENTIFIER_BLOCKLIST.map((value) => `(#not-eq? @hoc "${value}")`).join('\n  ');

/**
 * Wrapper chains (outermost first) a callable initializer may sit under and
 * still bind the declared name: `const F = (fn)`, `fn as T`, `fn satisfies T`,
 * the parenthesized arrow an `as` / `satisfies` needs (`((p) => …) as FC`),
 * and each assertion inside one more pair of parentheses
 * (`(fn as T)`, `(((p) => …) as FC)`). A query has a fixed depth, so further
 * redundant parentheses, which formatters remove, are not followed.
 * JavaScript has only the parentheses.
 */
export const TS_INITIALIZER_WRAPPERS: readonly (readonly string[])[] = [
  ['parenthesized_expression'],
  ['as_expression'],
  ['satisfies_expression'],
  ['as_expression', 'parenthesized_expression'],
  ['satisfies_expression', 'parenthesized_expression'],
  ['parenthesized_expression', 'as_expression'],
  ['parenthesized_expression', 'satisfies_expression'],
  ['parenthesized_expression', 'as_expression', 'parenthesized_expression'],
  ['parenthesized_expression', 'satisfies_expression', 'parenthesized_expression'],
  ['non_null_expression'],
  ['non_null_expression', 'parenthesized_expression'],
  ['parenthesized_expression', 'non_null_expression'],
];
export const JS_INITIALIZER_WRAPPERS: readonly (readonly string[])[] = [
  ['parenthesized_expression'],
];

/**
 * Declaration patterns for a callable initializer under one wrapper chain: a
 * function / arrow / generator expression, or one HOC call around an inline
 * function (`forwardRef((p, r) => …) as FC`). The same shapes the plain
 * `variable_declarator` rules declare as Functions; nested HOCs stay out,
 * as there. `name` / `fn` / `definition` are the query's own capture names
 * (`fn` and `definition` may be empty). `exportVariants` adds the
 * `export_statement` forms the definition queries use so an exported binding's
 * `@definition.const` twin is claimed by the Function (#2687).
 */
export function wrappedCallableDeclarationQueries(
  chains: readonly (readonly string[])[],
  captures: {
    readonly name: string;
    readonly fn: string;
    readonly definition: string;
    readonly exportVariants?: boolean;
  },
): string {
  const fn = `[(arrow_function) (function_expression)]${captures.fn}`;
  const values: { value: string; predicate?: string }[] = [
    { value: `[(arrow_function) (function_expression) (generator_function)]${captures.fn}` },
    {
      // Timer callees return a handle, not a component: `setTimeout(() => …)`
      // is not a Function, so the wrapped form must not become one either.
      value: `(call_expression function: (identifier) @wrap.callee arguments: (arguments ${fn}))`,
      predicate: DEFAULT_EXPORT_IDENTIFIER_BLOCKLIST.map(
        (name) => `(#not-eq? @wrap.callee "${name}")`,
      ).join(' '),
    },
    {
      value: `(call_expression function: (member_expression property: (property_identifier) @callee) arguments: (arguments ${fn}))`,
      predicate: ARRAY_METHOD_NOT_ANY_OF_PREDICATE,
    },
  ];
  const patterns: string[] = [];
  for (const chain of chains)
    for (const { value, predicate } of values)
      for (const declaration of ['lexical_declaration', 'variable_declaration']) {
        const wrapped = chain.reduceRight((inner, wrapper) => `(${wrapper} ${inner})`, value);
        const pattern = `(${declaration}\n  (variable_declarator\n    name: (identifier) ${captures.name}\n    value: ${wrapped})${predicate ? `\n  ${predicate}` : ''})`;
        patterns.push(`${pattern}${captures.definition}`);
        if (captures.exportVariants)
          patterns.push(`(export_statement\n  declaration: ${pattern})${captures.definition}`);
      }
  return patterns.join('\n\n');
}

export function deriveDefaultExportHocName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  // Use individual path.posix helpers instead of path.posix.parse() to avoid
  // triggering the require-safe-parse ESLint rule (which treats any .parse()
  // call in src/core/ as a potential unsafe tree-sitter direct-parse).
  const ext = path.posix.extname(normalized);
  const name = path.posix.basename(normalized, ext);
  const dir = path.posix.dirname(normalized);

  if (name === 'index') {
    const parent = path.posix.basename(dir);
    if (parent !== '' && parent !== '.' && parent !== '/') return parent;
  }

  return name || 'default';
}

export function isDefaultExportHocFunctionNode(node: SyntaxNode): boolean {
  const args = node.parent;
  if (args === null || args.type !== 'arguments') return false;

  const callExpr = args.parent;
  if (callExpr === null || callExpr.type !== 'call_expression') return false;

  return callExpr.parent?.type === 'export_statement';
}

export function isBlockedDefaultExportHoc(node: SyntaxNode): boolean {
  if (!isDefaultExportHocFunctionNode(node)) return false;

  const callExpr = node.parent?.parent;
  if (callExpr === null || callExpr?.type !== 'call_expression') return false;

  const callee = callExpr.childForFieldName?.('function');
  if (callee?.type === 'identifier' && DEFAULT_EXPORT_IDENTIFIER_BLOCKLIST_SET.has(callee.text))
    return true;
  // A component wrapper's first argument is the component; an inline function
  // after it is a helper (a comparator), not the export: `memo(Card, cmp)`,
  // `memo((p) => …, cmp)`, `memo(forwardRef((p, r) => …), cmp)`. Other calls
  // (`hoc(options, () => …)`) keep the inline function as the default.
  const [first] = callArguments(callExpr) ?? [];
  return first !== undefined && first.id !== node.id && isComponentWrapperCallee(callee);
}

/** Expression wrappers that leave the exported value unchanged. */
const TRANSPARENT_EXPRESSIONS: ReadonlySet<string> = new Set([
  'parenthesized_expression',
  'as_expression',
  'satisfies_expression',
  'non_null_expression',
]);

/** `(x)`, `x as T`, `x satisfies T`, `x!` → `x`. */
export function unwrapTransparentExpression(node: SyntaxNode): SyntaxNode {
  let current = node;
  while (TRANSPARENT_EXPRESSIONS.has(current.type) && current.namedChildren[0] !== undefined)
    current = current.namedChildren[0];
  return current;
}

/** Wrappers that return a component standing in for their first argument. */
const COMPONENT_WRAPPERS: ReadonlySet<string> = new Set(['memo', 'forwardRef', 'observer']);
/** Factories whose result is such a wrapper: `connect(mapState)(Card)`. */
const HOC_FACTORIES: ReadonlySet<string> = new Set(['connect', 'compose', 'inject']);
const HOC_NAME = /^with[A-Z]/;

/** `memo`, `React.memo` → `memo`; anything else has no static name. */
function calleeName(callee: SyntaxNode | null): string | undefined {
  const node = callee?.type === 'member_expression' ? callee.childForFieldName('property') : callee;
  return node?.type === 'identifier' || node?.type === 'property_identifier'
    ? decodeIdentifierEscapes(node.text)
    : undefined;
}

/**
 * Does this callee return a wrapped version of its first argument? Known
 * wrappers (`memo`, `React.memo`, `forwardRef`, `observer`), `withX` HOCs, and
 * the HOC a known factory returns (`connect(m)(Card)`, `withStyles(s)(Card)`).
 * Any other call may build a value from the argument (`createElement(Card)`,
 * `createApp(config)(App)`), which is not the argument itself.
 */
function isComponentWrapperCallee(callee: SyntaxNode | null): boolean {
  if (callee?.type === 'call_expression') {
    const factory = calleeName(callee.childForFieldName('function'));
    return factory !== undefined && (HOC_FACTORIES.has(factory) || HOC_NAME.test(factory));
  }
  const name = calleeName(callee);
  return name !== undefined && (COMPONENT_WRAPPERS.has(name) || HOC_NAME.test(name));
}

function callArguments(call: SyntaxNode): SyntaxNode[] | undefined {
  const args = call.childForFieldName('arguments');
  if (args?.type !== 'arguments') return undefined;
  return args.namedChildren.filter((arg) => arg.type !== 'comment');
}

/**
 * Follow first arguments through component wrappers and `as` / `satisfies` /
 * parentheses / `!`: `(memo(forwardRef(x)) as T)` → `x`. Undefined at any
 * other call, which may build a different value.
 */
function unwrapComponentWrappers(node: SyntaxNode): SyntaxNode | undefined {
  let current = unwrapTransparentExpression(node);
  while (current.type === 'call_expression') {
    if (!isComponentWrapperCallee(current.childForFieldName('function'))) return undefined;
    const [first] = callArguments(current) ?? [];
    if (first === undefined) return undefined;
    current = unwrapTransparentExpression(first);
  }
  return current;
}

const CALLABLE_DECLARATIONS: ReadonlySet<string> = new Set([
  'function_declaration',
  'generator_function_declaration',
  'class_declaration',
  'abstract_class_declaration',
]);
const CALLABLE_VALUES: ReadonlySet<string> = new Set([
  'arrow_function',
  'function_expression',
  'class',
]);

/** Is `name` the target of any assignment in the file (`x = …`, `x += …`)? */
function isReassigned(root: SyntaxNode, name: string): boolean {
  return [
    ...root.descendantsOfType('assignment_expression'),
    ...root.descendantsOfType('augmented_assignment_expression'),
  ].some((assignment) => {
    const left = assignment.childForFieldName('left');
    return left?.type === 'identifier' && decodeIdentifierEscapes(left.text) === name;
  });
}

/**
 * The top-level function or class `name` stands for: one declared directly,
 * bound to a function or class expression (bare or inside component wrappers:
 * `const Field = forwardRef((p, r) => …)`), or reached through a local alias
 * (`const Card = memo(Bar)`, `const Card = Bar` → `Bar`). Any other
 * initializer (`createStore(() => …)`, `{ … }`, an import) is not a local
 * component; an alias cycle resolves to nothing.
 */
function resolveLocalComponent(
  root: SyntaxNode,
  name: string,
  seen: Set<string> = new Set(),
): string | undefined {
  if (seen.has(name)) return undefined;
  seen.add(name);
  // A reassigned binding has no single component: its value at the export is
  // not its initializer. Refuse it rather than guess (`let C = memo(A); C = memo(B)`).
  if (isReassigned(root, name)) return undefined;
  for (const stmt of root.namedChildren) {
    const declaration =
      stmt.type === 'export_statement' ? stmt.childForFieldName('declaration') : stmt;
    if (declaration === null) continue;
    if (CALLABLE_DECLARATIONS.has(declaration.type)) {
      if (decodeIdentifierEscapes(declaration.childForFieldName('name')?.text ?? '') === name)
        return name;
      continue;
    }
    if (declaration.type !== 'lexical_declaration' && declaration.type !== 'variable_declaration')
      continue;
    for (const declarator of declaration.namedChildren) {
      const binding = declarator.childForFieldName('name');
      const value = declarator.childForFieldName('value');
      if (binding?.type !== 'identifier' || decodeIdentifierEscapes(binding.text) !== name)
        continue;
      const target = value === null ? undefined : unwrapComponentWrappers(value);
      if (CALLABLE_VALUES.has(target?.type ?? '')) return name;
      if (target?.type === 'identifier')
        return resolveLocalComponent(root, decodeIdentifierEscapes(target.text), seen);
      return undefined;
    }
  }
  return undefined;
}

/**
 * The top-level function or class a wrapper call exports: `memo(Card)`,
 * `React.memo(Card, areEqual)`, `memo(forwardRef(Card))` and
 * `connect(mapState)(Card)` all name `Card`, the first argument unwrapped
 * through nested component wrappers (`isComponentWrapperCallee`) and local
 * aliases. An inline first argument is not a name: the synthesized HOC
 * default above owns it.
 */
export function wrappedDefaultLocal(call: SyntaxNode, root: SyntaxNode): string | undefined {
  const wrapped = unwrapComponentWrappers(call);
  return wrapped?.type === 'identifier'
    ? resolveLocalComponent(root, decodeIdentifierEscapes(wrapped.text))
    : undefined;
}

// Core check on a call expression: does it register a callback with a built-in
// that never stores the callback as a named callable? Identifier callees
// (timers/microtasks) use the export-default blocklist; member callees use the
// array/promise-method blocklist. Only calls that actually receive a function
// argument qualify.
export function isBlockedCallbackRegistrationCall(
  callExpr: SyntaxNode | null | undefined,
): boolean {
  if (callExpr === null || callExpr === undefined || callExpr.type !== 'call_expression') {
    return false;
  }

  const callee = callExpr.childForFieldName?.('function');
  let blocked = false;
  if (callee?.type === 'identifier') {
    blocked = DEFAULT_EXPORT_IDENTIFIER_BLOCKLIST_SET.has(callee.text);
  } else if (callee?.type === 'member_expression') {
    const property = callee.childForFieldName?.('property');
    blocked =
      property?.type === 'property_identifier' && ARRAY_METHOD_HOC_BLOCKLIST_SET.has(property.text);
  }
  if (!blocked) return false;

  const args = callExpr.childForFieldName?.('arguments');
  return (
    args !== null &&
    args !== undefined &&
    args.namedChildren.some(
      (child) => child.type === 'arrow_function' || child.type === 'function_expression',
    )
  );
}

// Pair-value form: { timer: setTimeout(() => ..., 100) } binds a handle and
// { visible: items.filter(...) } binds a value - neither is a callable. The
// capture emitters enforce the blocklists emit-side so the guarantee does not
// depend on query-predicate sharing behavior in node-tree-sitter 0.21
// (implicit-global stringValues across compiled queries). node is the
// arrow/function captured inside the call's arguments; the registration call
// is two hops up and must sit directly in pair-value position.
export function isBlockedPairCallbackRegistration(node: SyntaxNode): boolean {
  const args = node.parent;
  if (args === null || args.type !== 'arguments') return false;

  const callExpr = args.parent;
  if (callExpr === null || callExpr.type !== 'call_expression') return false;
  if (callExpr.parent?.type !== 'pair') return false;

  return isBlockedCallbackRegistrationCall(callExpr);
}
