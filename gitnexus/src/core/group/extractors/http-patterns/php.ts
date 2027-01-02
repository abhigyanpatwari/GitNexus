import PHP from 'tree-sitter-php';
import type { SyntaxNode } from 'tree-sitter';
import { readInterpolatedPath } from '../../../ingestion/route-extractors/laravel.js';
import {
  compilePatterns,
  runCompiledPatterns,
  unquoteLiteral,
  type CompiledPatterns,
  type LanguagePatterns,
  type PatternSpec,
} from '../tree-sitter-scanner.js';
import type { HttpDetection, HttpLanguagePlugin } from './types.js';

/**
 * PHP HTTP plugin.
 *
 * Providers:
 *   - Laravel `Route::get/post/...`
 *
 * Consumers (string-literal URLs only, unless noted; a variable inside a
 * double-quoted URL is a path parameter):
 *   - Laravel HTTP client: `Http::get/post/put/delete/patch($url)`
 *   - Guzzle / generic object method: `$client->get/post/...($url)`
 *   - `file_get_contents($url)`
 *   - `new Request($method, $host . $resourcePath)` — the openapi-generator-php
 *     / swagger-codegen client shape. `$resourcePath` is resolved via a
 *     single-scope backward constant fold (see `resolveLocalStringLiteral`),
 *     not a string literal at the call site itself.
 *
 * The pipeline already uses `PHP.php_only` for ingesting plain `.php`
 * files (see `core/tree-sitter/parser-loader.ts`), and we do the same
 * here so Laravel route files are parsed with the right grammar dialect.
 *
 * Scope notes: consumer patterns match string literals only, with one
 * narrow exception (above). URLs built via `sprintf`, config lookup
 * (`config('services.foo.base').'/path'`), or a variable resolved from
 * outside its own function/method body are intentionally left for a
 * follow-up — they require constant-folding beyond one local scope to
 * be meaningful.
 *
 * That narrow exception (`resolveLocalStringLiteral`) is a temporary,
 * single-scope fallback, not this language's entry into the shared
 * cross-file constant-fold used by the other languages in this plugin
 * (`constant-resolver.ts`, wired in via `java-const-resolver.ts` /
 * `python-const-resolver.ts` / `js-const-resolver.ts`). PHP has no such
 * binding yet — adding one is a real, separate project (this repo's PHP
 * import resolution for `use`-statements is its own multi-file subsystem
 * under `ingestion/languages/php/import-helpers.ts`, built for symbol/scope
 * resolution, not constant extraction) and is intentionally out of scope
 * here. Tracked as a follow-up, not silently punted.
 */

const LARAVEL_ROUTE_SPEC: PatternSpec<Record<string, never>> = {
  meta: {},
  query: `
    (scoped_call_expression
      scope: (name) @scope (#eq? @scope "Route")
      name: (name) @method (#match? @method "^(get|post|put|delete|patch)$")
      arguments: (arguments
        . (argument (string) @path)
        (argument [(anonymous_function) (arrow_function)] @closure)?))
  `,
};

const HTTP_FACADE_SPEC: PatternSpec<Record<string, never>> = {
  meta: {},
  query: `
    (scoped_call_expression
      scope: (name) @scope (#eq? @scope "Http")
      name: (name) @method (#match? @method "^(get|post|put|delete|patch)$")
      arguments: (arguments . (argument [(string) (encapsed_string)] @path)))
  `,
};

const GUZZLE_MEMBER_SPEC: PatternSpec<Record<string, never>> = {
  meta: {},
  query: `
    (member_call_expression
      name: (name) @method (#match? @method "^(get|post|put|delete|patch)$")
      arguments: (arguments . (argument [(string) (encapsed_string)] @path)))
  `,
};

const FILE_GET_CONTENTS_SPEC: PatternSpec<Record<string, never>> = {
  meta: {},
  query: `
    (function_call_expression
      function: (name) @fn (#eq? @fn "file_get_contents")
      arguments: (arguments . (argument [(string) (encapsed_string)] @path)))
  `,
};

/**
 * `new Request($method, $host . $resourcePath)` — the shape swagger-codegen /
 * openapi-generator-php emit for every operation of a generated API client
 * (Guzzle's `\GuzzleHttp\Psr7\Request`, or a bare `Request` behind a `use`
 * import). Matches both `(name)` and `(qualified_name)` class references;
 * `scan()` below filters to the last path segment being exactly `Request`
 * and resolves the concatenated path argument (see `resolveLocalStringLiteral`).
 */
const GUZZLE_REQUEST_CTOR_SPEC: PatternSpec<Record<string, never>> = {
  meta: {},
  query: `
    (object_creation_expression
      [(name) (qualified_name)] @class
      (arguments
        . (argument (_) @methodArg)
        . (argument (_) @pathArg)))
  `,
};

interface PhpPatternBundle {
  laravelRoute: CompiledPatterns<Record<string, never>>;
  httpFacade: CompiledPatterns<Record<string, never>>;
  guzzleMember: CompiledPatterns<Record<string, never>>;
  fileGetContents: CompiledPatterns<Record<string, never>>;
  guzzleRequestCtor: CompiledPatterns<Record<string, never>>;
}

const mk = (spec: PatternSpec<Record<string, never>>, suffix: string) =>
  compilePatterns({
    name: `php-${suffix}`,
    language: PHP.php_only,
    patterns: [spec],
  } satisfies LanguagePatterns<Record<string, never>>);

const PHP_PATTERNS: PhpPatternBundle = {
  laravelRoute: mk(LARAVEL_ROUTE_SPEC, 'laravel-route'),
  httpFacade: mk(HTTP_FACADE_SPEC, 'http-facade'),
  guzzleMember: mk(GUZZLE_MEMBER_SPEC, 'guzzle-member'),
  fileGetContents: mk(FILE_GET_CONTENTS_SPEC, 'file-get-contents'),
  guzzleRequestCtor: mk(GUZZLE_REQUEST_CTOR_SPEC, 'guzzle-request-ctor'),
};

/**
 * Extract the inner text of a PHP `string` node. The tree-sitter-php
 * grammar wraps single / double-quoted literals differently depending
 * on content; we try both the raw `text` (with quotes) through
 * `unquoteLiteral`, and a fallback via the `string_value` / `string_content`
 * child nodes. A variable or expression inside a double-quoted string
 * (`encapsed_string`) becomes `{param}`.
 */
function phpStringText(node: import('tree-sitter').SyntaxNode): string | null {
  if (node.type === 'encapsed_string') return readInterpolatedPath(node);
  const direct = unquoteLiteral(node.text);
  if (direct !== null && direct !== node.text) return direct;
  for (const child of node.children) {
    if (child.type === 'string_content' || child.type === 'string_value') {
      return child.text;
    }
  }
  return direct;
}

function isPhpString(node: import('tree-sitter').SyntaxNode): boolean {
  return node.type === 'string' || node.type === 'encapsed_string';
}

/**
 * HTTP client helpers (`Http::`, Guzzle) are almost always called with
 * a path relative to a configured base URL, or a full URL. File paths
 * are rare. Accept both relative (`/api/...`) and absolute (`http(s)://`).
 */
function isHttpClientPath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('http://') || path.startsWith('https://');
}

/**
 * `file_get_contents` is used for both HTTP and filesystem reads. Only
 * emit a consumer contract when the URL is an absolute HTTP(S) URL to
 * avoid false positives for local file paths and stream wrappers
 * (`php://input`, `file://`, `data:`, ...).
 */
function isHttpUrlLiteral(path: string): boolean {
  return path.startsWith('http://') || path.startsWith('https://');
}

/**
 * Last identifier segment of a class-name reference: `(name)` returns its
 * own text, `(qualified_name)` returns the text of its last child (the
 * unqualified class name — `\GuzzleHttp\Psr7\Request` → `Request`).
 */
function lastNameSegment(node: import('tree-sitter').SyntaxNode): string {
  if (node.type === 'qualified_name') {
    const last = node.child(node.childCount - 1);
    return last ? last.text : node.text;
  }
  return node.text;
}

/**
 * Return the variable at the LAST position of a `.`-concatenation
 * expression, if (and only if) that position is a plain variable —
 * generated clients build `<host> . <resourcePath>`, so the path segment
 * is the one closest to the end.
 *
 * No fallback to an earlier operand: if the rightmost position is anything
 * other than a variable, a parenthesized sub-expression, or a nested `.`
 * concatenation (a literal, a function call, ...), that position is a real
 * value we simply can't resolve — falling back to an EARLIER operand would
 * silently substitute a different value (e.g. the host) for the one that's
 * actually there. `null` here is a miss, not a signal to keep looking.
 */
function lastConcatVariable(
  node: import('tree-sitter').SyntaxNode,
): import('tree-sitter').SyntaxNode | null {
  if (node.type === 'variable_name') return node;
  if (node.type === 'parenthesized_expression') {
    const inner = node.namedChild(0);
    return inner ? lastConcatVariable(inner) : null;
  }
  if (node.type === 'binary_expression') {
    const operator = node.childForFieldName('operator');
    if (!operator || operator.text !== '.') return null; // not concatenation
    const right = node.childForFieldName('right');
    return right ? lastConcatVariable(right) : null;
  }
  return null;
}

function capturesMutableVariable(
  node: import('tree-sitter').SyntaxNode,
  target: string,
  fileScope: boolean,
): boolean {
  if (
    fileScope &&
    node
      .descendantsOfType('global_declaration')
      .some((declaration) => declaration.namedChildren.some((variable) => variable.text === target))
  )
    return true;
  const uses = node.namedChildren.find((child) => child.type === 'anonymous_function_use_clause');
  return (
    uses?.namedChildren.some(
      (child) => child.type === 'by_ref' && child.firstNamedChild?.text === target,
    ) ?? false
  );
}

type WriterSites = ReadonlySet<number> | 'any-call';
const WRITER_CALLS = [
  'function_call_expression',
  'scoped_call_expression',
  'member_call_expression',
  'nullsafe_member_call_expression',
];

function containsAssignmentTo(
  node: import('tree-sitter').SyntaxNode,
  target: string,
  fileScope: boolean,
  writers?: WriterSites,
): boolean {
  if (node.type === 'function_definition' || node.type === 'method_declaration') return false;
  if (WRITER_CALLS.includes(node.type) && (writers === 'any-call' || writers?.has(node.startIndex)))
    return true;
  if (node.type === 'anonymous_function' && !capturesMutableVariable(node, target, fileScope))
    return false;
  if (node.type === 'arrow_function') return false;
  if (
    node.type === 'assignment_expression' ||
    node.type === 'augmented_assignment_expression' ||
    node.type === 'reference_assignment_expression'
  ) {
    const lhs = node.childForFieldName('left');
    if (lhs?.type === 'variable_name' && lhs.text === target) return true;
  }
  return node.namedChildren.some((child) =>
    containsAssignmentTo(child, target, fileScope, writers),
  );
}

function* functionImports(root: SyntaxNode) {
  for (const statement of root.descendantsOfType('namespace_use_declaration')) {
    const group = statement.childForFieldName('body');
    const clauses = (group ?? statement).namedChildren.filter(
      (child) => child.type === 'namespace_use_clause',
    );
    // A leading "function" applies to a whole group or comma-separated list.
    // Mixed groups instead put the qualifier on each function clause.
    const kind = (group ? statement : clauses[0])?.childForFieldName('type')?.type;
    const prefix = statement.namedChildren.find((child) => child.type === 'namespace_name');
    for (const clause of clauses) {
      const type = clause.childForFieldName('type')?.type ?? kind;
      if (type === 'const') continue;
      const name = clause.namedChildren.find(
        (child) => child.type === 'name' || child.type === 'qualified_name',
      );
      if (!name) continue;
      const source = prefix ? `${prefix.text}\\${name.text}` : name.text;
      const local = clause.childForFieldName('alias')?.text ?? lastNameSegment(name);
      yield { statement, source, local, isFunction: type === 'function' };
    }
  }
}

function directCallee(call: SyntaxNode) {
  // PHP's first-class callable syntax obtains a closure without invoking it.
  if (call.childForFieldName('arguments')?.firstNamedChild?.type === 'variadic_placeholder') return;
  if (call.type !== 'function_call_expression') return call.childForFieldName('name');
  const target = call.childForFieldName('function');
  let inner = target;
  while (inner?.type === 'parenthesized_expression') {
    inner = inner.namedChildren.find((child) => child.type !== 'comment') ?? null;
  }
  return inner?.type === 'anonymous_function' ||
    inner?.type === 'arrow_function' ||
    inner?.type === 'variable_name'
    ? inner
    : target;
}

function localInstance(receiver: SyntaxNode) {
  const statement = receiver.closest(['expression_statement', 'return_statement']);
  for (let prev = statement?.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
    const expr = prev.type === 'expression_statement' ? prev.firstNamedChild : null;
    if (
      expr?.type === 'assignment_expression' &&
      expr.childForFieldName('left')?.text === receiver.text
    )
      return expr.childForFieldName('right');
    if (containsAssignmentTo(prev, receiver.text, false)) break;
  }
  return null;
}

function methodClass(call: SyntaxNode) {
  let receiver = call.childForFieldName('scope') ?? call.childForFieldName('object');
  if (!receiver) return;
  if (receiver.text === '$this' || ['self', 'static'].includes(receiver.text.toLowerCase()))
    return call.closest(['class_declaration'])?.childForFieldName('name');
  if (['name', 'qualified_name', 'relative_name'].includes(receiver.type)) return receiver;
  if (receiver.type === 'variable_name') receiver = localInstance(receiver);
  while (receiver?.type === 'parenthesized_expression') receiver = receiver.firstNamedChild;
  if (receiver?.type === 'object_creation_expression') return receiver.firstNamedChild;
}

function referenceParameters(node: SyntaxNode) {
  const params = node
    .childForFieldName('parameters')
    ?.namedChildren.filter(
      (param) => param.type === 'simple_parameter' || param.type === 'variadic_parameter',
    );
  return params?.some((p) => p.childForFieldName('reference_modifier')) ? params : undefined;
}

function argumentValue(argument: SyntaxNode) {
  let value = argument.namedChildren.find((child) => !child.isExtra && child.type !== 'name');
  while (value?.type === 'parenthesized_expression') {
    value = value.namedChildren.find((child) => !child.isExtra);
  }
  return value;
}

function argumentVariable(argument: SyntaxNode) {
  const value = argumentValue(argument);
  return value?.type === 'variable_name' ? value.text : undefined;
}

function callbackArgument(call: SyntaxNode, field: 'callback' | 'args' = 'callback') {
  const args = call
    .childForFieldName('arguments')
    ?.namedChildren.filter((arg) => arg.type === 'argument');
  const argument =
    args?.find((arg) => arg.childForFieldName('name')?.text === field) ??
    args?.[field === 'callback' ? 0 : 1];
  return argument && argumentValue(argument);
}

// call_user_func_array only forwards references explicitly stored in
// the array. A string key selects a named parameter.
function* arrayArguments(array: SyntaxNode) {
  for (const item of array.namedChildren) {
    if (item.type !== 'array_element_initializer') continue;
    const parts = item.namedChildren.filter((part) => !part.isExtra);
    const key = parts.length > 1 ? parts[0] : undefined;
    const value = parts.at(-1);
    yield {
      name: key && isPhpString(key) ? phpStringText(key) : undefined,
      variable: value?.type === 'by_ref' ? argumentVariable(value) : undefined,
    };
  }
}

function* argumentEntries(call: SyntaxNode) {
  if (call.type === 'array_creation_expression') return yield* arrayArguments(call);
  for (const arg of call.childForFieldName('arguments')?.namedChildren ?? []) {
    if (arg.type !== 'argument') continue;
    yield { name: arg.childForFieldName('name')?.text, variable: argumentVariable(arg) };
  }
}

// PHP passes a variable by reference according to the declaration, even
// when the call uses a different variable name or reorders named arguments.
function* referenceArguments(call: SyntaxNode, params: SyntaxNode[]) {
  const last = params.at(-1);
  const variadic = last?.type === 'variadic_parameter' ? last : undefined;
  let index = 0;
  for (const { name, variable } of argumentEntries(call)) {
    const param = name
      ? params.find((p) => p.childForFieldName('name')?.text === '$' + name)
      : params[index++];
    if (!(param ?? variadic)?.childForFieldName('reference_modifier')) continue;
    if (variable) yield variable;
  }
}

interface GlobalWrites {
  file: Map<string, Set<number>>;
  references: Map<string, Set<number>>;
  imports: Map<string, number>;
}

// Repeated blocks of the same namespace share declarations but not imports.
function globalFunctions(root: SyntaxNode) {
  const fold = (name: string) => name.replaceAll(/[A-Z]/g, (c) => c.toLowerCase());
  const blocks = root.namedChildren.filter((node) => node.type === 'namespace_definition');
  blocks.reverse();
  const [fileScope, ...namespaces] = [root, ...blocks].map((node) => {
    const name = node.childForFieldName('name')?.text;
    return {
      start: node.startIndex,
      prefix: name ? fold(name) + '\\' : '',
      imports: new Map<string, { start: number; target: string }>(),
      classImports: new Map<string, { start: number; target: string }>(),
    };
  });
  const namespaceAt = (node: SyntaxNode) =>
    namespaces.find((ns) => ns.start <= node.startIndex) ?? fileScope;
  for (const { statement, source, local, isFunction } of functionImports(root)) {
    const scope = namespaceAt(statement);
    const imports = isFunction ? scope.imports : scope.classImports;
    imports.set(fold(local), {
      start: statement.startIndex,
      target: fold(source.replace(/^\\/, '')),
    });
  }
  // Give each closure a private identity. Only a direct invocation supplies
  // an edge to its caller, so storing a closure cannot make its parent a writer.
  const definition = (node: SyntaxNode) => {
    const name = node.childForFieldName('name')?.text;
    if (name && node.type === 'function_definition') return namespaceAt(node).prefix + fold(name);
    if (name && node.type === 'method_declaration') {
      const owner = node.closest(['class_declaration'])?.childForFieldName('name');
      if (owner) return namespaceAt(node).prefix + fold(owner.text + '::' + name);
    }
    return `closure:${node.startIndex}`;
  };
  const declared = new Map(
    root
      .descendantsOfType(['function_definition', 'anonymous_function', 'arrow_function'])
      .map((node) => [definition(node), referenceParameters(node)] as const),
  );
  // A method can change a global directly or invoke another writer, even
  // when it has no reference parameters.
  const methods = new Set<string>();
  for (const method of root.descendantsOfType('method_declaration')) {
    const name = method.childForFieldName('name');
    if (!name) continue;
    methods.add(fold(name.text));
    declared.set(definition(method), referenceParameters(method));
  }
  const methodTarget = (call: SyntaxNode, method: string) => {
    if (!methods.has(method)) return;
    const owner = methodClass(call);
    if (!owner) return;
    const name = fold(owner.text);
    if (name.startsWith('\\')) return name.slice(1) + '::' + method;
    const scope = namespaceAt(call);
    const alias = name.split('\\', 1)[0];
    const imported = scope.classImports.get(alias);
    if (imported && imported.start < owner.startIndex)
      return imported.target + name.slice(alias.length) + '::' + method;
    return scope.prefix + name.replace(/^namespace\\/, '') + '::' + method;
  };
  const callbackTarget = (callee: SyntaxNode, globals?: GlobalWrites) => {
    if (callee.type === 'anonymous_function' || callee.type === 'arrow_function')
      return definition(callee);
    if (callee.type !== 'variable_name' && !isPhpString(callee)) return;
    // PHP uses a callable string as a fully qualified name, ignoring use aliases.
    const literal = isPhpString(callee)
      ? phpStringText(callee)
      : resolveLocalStringLiteral(callee, globals);
    if (!literal || literal.includes('{')) return null;
    return fold(literal.replaceAll('\\\\', '\\').replace(/^\\/, ''));
  };
  const calledFunction = (call: SyntaxNode, globals?: GlobalWrites) => {
    const callee = directCallee(call);
    if (!callee) return;
    if (call.type !== 'function_call_expression') return methodTarget(call, fold(callee.text));
    if (['anonymous_function', 'arrow_function', 'variable_name'].includes(callee.type))
      return callbackTarget(callee, globals);
    const name = fold(callee.text);
    if (name.startsWith('\\')) return name.slice(1);
    const scope = namespaceAt(call);
    const imported = callee.type === 'name' && scope.imports.get(name);
    if (imported && imported.start < call.startIndex) return imported.target;
    const local = scope.prefix + name.replace(/^namespace\\/, '');
    return callee.type === 'name' && !declared.has(local) ? name : local;
  };
  const invokedFunction = (call: SyntaxNode, globals?: GlobalWrites) => {
    const name = calledFunction(call, globals);
    if (name !== 'call_user_func' && name !== 'call_user_func_array') return { name, args: call };
    const callback = callbackArgument(call);
    const args = name === 'call_user_func_array' ? callbackArgument(call, 'args') : undefined;
    return {
      name: callback && callbackTarget(callback, globals),
      args: args?.type === 'array_creation_expression' ? args : undefined,
    };
  };
  return { definition, invokedFunction, declared };
}

// A nested function or closure does not execute when its parent is called.
function globalWriterGraph(
  calls: SyntaxNode[],
  functions: ReturnType<typeof globalFunctions>,
  globals?: GlobalWrites,
) {
  const callers = new Map<string | null, { site: number; caller?: string }[]>();
  const references = new Map<string, Set<number>>();
  for (const call of calls) {
    const { name, args } = functions.invokedFunction(call, globals);
    if (name === undefined || (name !== null && !functions.declared.has(name))) continue;
    const params = name && functions.declared.get(name);
    if (params && args) {
      for (const variable of referenceArguments(args, params)) {
        const sites = references.get(variable) ?? new Set<number>();
        sites.add(call.startIndex);
        references.set(variable, sites);
      }
    }
    const owner = call.closest([
      'function_definition',
      'method_declaration',
      'anonymous_function',
      'arrow_function',
    ]);
    const caller = owner ? functions.definition(owner) : undefined;
    const sites = callers.get(name) ?? [];
    sites.push({ site: call.startIndex, caller });
    callers.set(name, sites);
  }
  return { callers, references };
}

// Walk backwards from direct writers to the call sites that can reach them.
function globalWriterCalls(
  { callers, references }: ReturnType<typeof globalWriterGraph>,
  byVariable: Map<string, Set<string>>,
) {
  const writes = new Map(references);
  for (const [variable, direct] of byVariable) {
    // An unresolved variable call may reach any known global writer.
    const writers = new Set<string | null>(direct);
    writers.add(null);
    const sites = new Set(references.get(variable));
    // Set iteration visits newly added callers once, including cycles.
    for (const writer of writers) {
      for (const { site, caller } of callers.get(writer) ?? []) {
        sites.add(site);
        if (caller) writers.add(caller);
      }
    }
    writes.set(variable, sites);
  }
  return writes;
}

function* globalDeclarations(declarations: SyntaxNode[]) {
  for (const declaration of declarations) {
    const owner = declaration.closest([
      'function_definition',
      'method_declaration',
      'anonymous_function',
    ]);
    if (!owner) continue;
    for (const variable of declaration.namedChildren) {
      if (variable.type === 'variable_name') yield { owner, variable };
    }
  }
}

function indexGlobalWriters(
  declarations: SyntaxNode[],
  functions: ReturnType<typeof globalFunctions>,
  graph: ReturnType<typeof globalWriterGraph>,
): GlobalWrites {
  const imports = new Map<string, number>();
  const byVariable = new Map<string, Set<string>>();
  for (const { owner, variable } of globalDeclarations(declarations)) {
    const key = `${owner.startIndex}:${variable.text}`;
    if (!imports.has(key)) imports.set(key, variable.startIndex);
    const name = functions.definition(owner);
    const body = owner.childForFieldName('body');
    if (!body || !name) continue;
    if (!containsAssignmentTo(body, variable.text, false, graph.references.get(variable.text)))
      continue;
    const writers = byVariable.get(variable.text) ?? new Set<string>();
    writers.add(name);
    byVariable.set(variable.text, writers);
  }
  return { file: globalWriterCalls(graph, byVariable), references: graph.references, imports };
}

// Initially any intervening call can change a callable. Revisit uncertain
// targets once the graph identifies which calls can actually write them.
function globalWriters(root: SyntaxNode): GlobalWrites {
  const declarations = root.descendantsOfType('global_declaration');
  if (!declarations.length && !root.descendantsOfType('reference_modifier').length) {
    const empty = new Map<string, Set<number>>();
    return { file: empty, references: empty, imports: new Map() };
  }
  const functions = globalFunctions(root);
  const calls = root.descendantsOfType(WRITER_CALLS);
  const graph = globalWriterGraph(calls, functions);
  const initial = indexGlobalWriters(declarations, functions, graph);
  if (!graph.callers.has(null)) return initial;
  return indexGlobalWriters(declarations, functions, globalWriterGraph(calls, functions, initial));
}

/**
 * True if an `anonymous_function` node's `use (...)` clause lists
 * `$target`. PHP closures capture NOTHING automatically — only variables
 * named in `use (...)` are visible inside — unlike arrow functions
 * (`fn() => ...`), which auto-capture everything by value and have no
 * `compound_statement` body of their own, so they're never seen as a
 * `scope` by the walk below in the first place.
 */
function anonymousFunctionCaptures(
  anonFn: import('tree-sitter').SyntaxNode,
  target: string,
): boolean {
  for (let i = 0; i < anonFn.namedChildCount; i++) {
    const child = anonFn.namedChild(i);
    if (!child || child.type !== 'anonymous_function_use_clause') continue;
    for (let j = 0; j < child.namedChildCount; j++) {
      const v = child.namedChild(j);
      if (v && v.type === 'variable_name' && v.text === target) return true;
    }
    return false; // has a use(...) clause, but $target isn't in it
  }
  return false; // no use(...) clause at all — nothing is captured
}

function globalScope(
  scope: SyntaxNode,
  variable: SyntaxNode,
  imports?: ReadonlyMap<string, number>,
) {
  const owner = scope.closest(['function_definition', 'method_declaration', 'anonymous_function']);
  if (!owner) return 0;
  const declaration = imports?.get(`${owner.startIndex}:${variable.text}`);
  return declaration !== undefined && declaration < variable.startIndex ? declaration : undefined;
}

// Storing a closure does not execute its body. If its local binding is read
// before the request, it may have run or escaped to another caller.
function unusedStoredClosure(expression: SyntaxNode | null, statement: SyntaxNode) {
  if (
    expression?.type !== 'assignment_expression' ||
    expression.childForFieldName('right')?.type !== 'anonymous_function'
  )
    return false;
  const binding = expression.childForFieldName('left');
  if (binding?.type !== 'variable_name') return false;
  for (let next = expression.parent?.nextNamedSibling; next; next = next.nextNamedSibling) {
    if (next.descendantsOfType('variable_name').some((node) => node.text === binding.text))
      return false;
    if (next.id === statement.id) return true;
  }
  return false;
}

// undefined continues the search in the enclosing block. null stops it at
// the nearest write, even if the new value cannot be resolved.
function literalFromSiblings(
  statement: import('tree-sitter').SyntaxNode,
  target: string,
  globalStart: number | undefined,
  writers?: WriterSites,
): string | null | undefined {
  let sibling = statement.previousNamedSibling;
  while (sibling && sibling.endIndex > (globalStart ?? 0)) {
    const expression = sibling.type === 'expression_statement' ? sibling.firstNamedChild : null;
    const lhs = expression?.childForFieldName('left');
    if (
      expression?.type === 'assignment_expression' &&
      lhs?.type === 'variable_name' &&
      lhs.text === target
    ) {
      const rhs = expression.childForFieldName('right');
      return rhs && isPhpString(rhs) ? phpStringText(rhs) : null;
    }
    if (
      containsAssignmentTo(sibling, target, globalStart !== undefined, writers) &&
      !unusedStoredClosure(expression, statement)
    )
      return null;
    sibling = sibling.previousNamedSibling;
  }
  return undefined;
}

function isOuterScopeVisible(scope: import('tree-sitter').SyntaxNode, target: string): boolean {
  if (scope.type === 'program') return false;
  const enclosing = scope.parent;
  if (enclosing?.type === 'anonymous_function') return anonymousFunctionCaptures(enclosing, target);
  return enclosing?.type !== 'function_definition' && enclosing?.type !== 'method_declaration';
}

/**
 * Best-effort, single-scope constant fold: given a `variable_name` node
 * referenced inside a `new Request(...)` argument, walk BACKWARD through
 * the preceding statements of its immediately enclosing function/method
 * body (or file scope, for top-level script code) looking for the nearest
 * `$var = '<literal>';` assignment.
 *
 * "Enclosing body" is resolved level by level, not just the nearest
 * `compound_statement` — a call site nested in `if`/`foreach`/`try` inside
 * that function is still within the same function/method body, and a
 * preceding assignment above that conditional must still be found. Each
 * level searches only its own preceding siblings, then the search
 * continues from the enclosing block itself one level up, UNLESS that
 * block IS the body of a function/method/closure:
 *   - a regular `function_definition` or `method_declaration` boundary
 *     always stops the search — PHP gives a function or method no access
 *     to anything outside its own body (no automatic capture, no implicit
 *     global), so widening past one into the containing class or
 *     file-level scope would resolve a variable the call site could never
 *     actually see at runtime;
 *   - an `anonymous_function` boundary stops UNLESS `$target` is
 *     explicitly captured via `use (...)` — closures capture nothing
 *     automatically either.
 * It stops at `program` regardless, for the case where the call site was
 * at file/script scope all along.
 *
 * A preceding sibling that ISN'T a plain assignment but might reassign the
 * target somewhere inside itself (an `if`/`foreach`/`try`/`switch`, ...)
 * stops the search rather than being skipped over: whether that branch ran
 * is unknown, so an older literal further back can't be trusted either.
 *
 * Calls to known global writers invalidate a value. We do not propagate
 * values across functions or look up constants or properties. A miss means the endpoint stays
 * undetected, never a wrong one: this is exactly the class of case the
 * module docblock flags as in-scope only for one local scope.
 */
function resolveLocalStringLiteral(
  varNode: import('tree-sitter').SyntaxNode,
  globals?: GlobalWrites,
): string | null {
  const target = varNode.text; // includes the `$` sigil, e.g. "$resourcePath"
  let cursor: import('tree-sitter').SyntaxNode = varNode;

  for (;;) {
    let stmt = cursor;
    let scope = stmt.parent;
    while (scope && scope.type !== 'compound_statement' && scope.type !== 'program') {
      stmt = scope;
      scope = stmt.parent;
    }
    if (!scope) return null;

    const globalStart = globalScope(scope, varNode, globals?.imports);
    const known = globalStart === undefined ? globals?.references : globals?.file;
    const writers = known ? known.get(target) : 'any-call';
    const literal = literalFromSiblings(stmt, target, globalStart, writers);
    if (literal !== undefined) return literal;
    if (!isOuterScopeVisible(scope, target)) return null;
    cursor = scope; // one block up: search resumes from this block's own position
  }
}

export const PHP_HTTP_PLUGIN: HttpLanguagePlugin = {
  name: 'php-http',
  language: PHP.php_only,
  // Laravel `Route::<verb>(...)` definitions are emitted as Route nodes by
  // ingestion, so the graph is authoritative for PHP providers (#2138 Part 2).
  routeCoverage: 'complete',
  frameworkGetAcceptsHead: true,
  // Consumer signals scan() can detect: Laravel `Http::<verb>`, Guzzle client
  // `->get/post/.../request(...)`, `file_get_contents` of an HTTP URL, and a
  // generated-client `new ...Request(...)` constructor call. A provider-covered
  // file with any of these must still be parsed (ingestion emits no FETCHES for
  // PHP). Conservative — the `->verb(`/`new ...Request(` shapes over-match
  // ordinary method calls and unrelated constructors, which only costs a
  // parse, never data.
  hasConsumerSignals(content) {
    return /Http::|file_get_contents|->\s*(get|post|put|delete|patch|request)\s*\(|new\s+[\\\w]*Request\s*\(/i.test(
      content,
    );
  },
  scan(tree) {
    const out: HttpDetection[] = [];
    let globals: ReturnType<typeof globalWriters> | undefined;
    const resolveRequestVariable = (variable: import('tree-sitter').SyntaxNode) => {
      globals ??= globalWriters(tree.rootNode);
      return resolveLocalStringLiteral(variable, globals);
    };

    for (const match of runCompiledPatterns(PHP_PATTERNS.laravelRoute, tree)) {
      const methodNode = match.captures.method;
      const pathNode = match.captures.path;
      if (!methodNode || !pathNode) continue;
      const path = phpStringText(pathNode);
      if (path === null) continue;
      // A closure handler (`Route::get('/x', function(){…})` / `fn() => …`) has
      // no name → emit `name: null` + the registration line so it resolves to
      // its containing symbol (e.g. a service-provider `boot()` or controller
      // method) by line-span containment. A named-controller route keeps the
      // `'route'` label — resolving its array/string handler to a real method is
      // a separate, graph-backed concern. NOTE: a closure at FILE scope
      // (routes/web.php) has no enclosing function and PHP closures are not yet
      // indexed as symbols, so it still degrades to file-level (see #2276).
      const closureNode = match.captures.closure;
      const method = methodNode.text.toUpperCase();
      out.push({
        role: 'provider',
        framework: 'laravel',
        method,
        ...(method === 'GET' ? { acceptsHead: true } : {}),
        path,
        name: closureNode ? null : 'route',
        line: (closureNode ?? pathNode).startPosition.row + 1,
        confidence: 0.8,
      });
    }

    for (const match of runCompiledPatterns(PHP_PATTERNS.httpFacade, tree)) {
      const methodNode = match.captures.method;
      const pathNode = match.captures.path;
      if (!methodNode || !pathNode) continue;
      const path = phpStringText(pathNode);
      if (path === null || !isHttpClientPath(path)) continue;
      out.push({
        role: 'consumer',
        framework: 'laravel-http',
        method: methodNode.text.toUpperCase(),
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    for (const match of runCompiledPatterns(PHP_PATTERNS.guzzleMember, tree)) {
      const methodNode = match.captures.method;
      const pathNode = match.captures.path;
      if (!methodNode || !pathNode) continue;
      const path = phpStringText(pathNode);
      if (path === null || !isHttpClientPath(path)) continue;
      out.push({
        role: 'consumer',
        framework: 'guzzle',
        method: methodNode.text.toUpperCase(),
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    for (const match of runCompiledPatterns(PHP_PATTERNS.fileGetContents, tree)) {
      const pathNode = match.captures.path;
      if (!pathNode) continue;
      const path = phpStringText(pathNode);
      if (path === null || !isHttpUrlLiteral(path)) continue;
      out.push({
        role: 'consumer',
        framework: 'file-get-contents',
        method: 'GET',
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    for (const match of runCompiledPatterns(PHP_PATTERNS.guzzleRequestCtor, tree)) {
      const classNode = match.captures.class;
      const methodArg = match.captures.methodArg;
      const pathArg = match.captures.pathArg;
      if (!classNode || !methodArg || !pathArg) continue;
      // PHP class names are case-insensitive at the language level, and
      // `hasConsumerSignals` above matches case-insensitively (`/i`) for
      // the same reason — this comparison must agree with it, or a valid
      // `new request(...)` / `new \NS\REQUEST(...)` call would be waved
      // through the parse-skip gate as a signal and then silently dropped
      // here.
      if (lastNameSegment(classNode).toLowerCase() !== 'request') continue;

      // Path: a direct string literal, or the last variable in a
      // concatenation chain (see `lastConcatVariable`) resolved to a
      // locally-assigned literal.
      let path: string | null = null;
      if (isPhpString(pathArg)) {
        path = phpStringText(pathArg);
      } else {
        const lastVar = lastConcatVariable(pathArg);
        path = lastVar ? resolveRequestVariable(lastVar) : null;
      }
      if (path === null || !isHttpClientPath(path)) continue;

      // The HTTP verb is a literal, a local variable resolved the same way
      // as the path (see `resolveLocalStringLiteral` above), or — commonly
      // in generated clients — a parameter of the enclosing builder method
      // fixed by ITS caller, not by this call site. That last case needs
      // the same interprocedural reach the module docblock rules out, so it
      // falls through to a wildcard verb, matching this project's own
      // convention for a contract whose verb isn't pinned (see manifest
      // links, `http::*::`).
      let method: string | null = null;
      if (isPhpString(methodArg)) {
        method = phpStringText(methodArg);
      } else if (methodArg.type === 'variable_name') {
        method = resolveRequestVariable(methodArg);
      }
      // `"$verb"` does not pin the verb either.
      if (method?.includes('{param}')) method = null;

      out.push({
        role: 'consumer',
        framework: 'guzzle-request-ctor',
        method: method ? method.toUpperCase() : '*',
        path,
        name: null,
        // Line of the path ARGUMENT, not the `new Request(` call — same
        // choice the other three consumer patterns in this file make, but
        // this is the one pattern where the two routinely differ (generated
        // clients wrap the call across multiple lines). Line-span
        // containment still resolves to the right symbol either way.
        line: pathArg.startPosition.row + 1,
        confidence: 0.6,
      });
    }

    return out;
  },
};
