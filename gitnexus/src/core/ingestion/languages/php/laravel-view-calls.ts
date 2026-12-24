/**
 * Laravel view-render call sites.
 *
 * Finds the PHP calls that render a Blade view by name, so a later step can
 * link the callable that holds each call to the template it renders:
 *
 *   view('posts.show', $data)          \view('posts.show')
 *   View::make('posts.show')           response()->view('errors.404', [], 404)
 *   Route::view('/welcome', 'welcome')
 *
 * Only a plain string literal is accepted as the view name, passed by
 * position or as the named `view:` argument. A name built at runtime
 * (`$view`, `"{$prefix}.nav"`, `'a' . $b`, `...$args`) and a package view
 * (`mail::message`) are skipped rather than guessed, matching the Blade
 * processor's rule for view-to-view links.
 */

import type Parser from 'tree-sitter';
import type { ViewRenderSite } from '../../language-provider.js';
import { STATIC_VIEW_NAME_RE } from './blade-views.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { normalizeQualifiedName } from '../../utils/qualified-name.js';
import { splitNamespaceUseDeclaration } from './import-decomposer.js';
import { asciiLowerCase } from './qualified-function.js';

export type LaravelViewCallKind = 'helper' | 'facade' | 'response' | 'route';

export interface LaravelViewCall extends ViewRenderSite {
  kind: LaravelViewCallKind;
}

/**
 * A name in dot-joined, lowercase form: `\Illuminate\Support\Facades\View`
 * → `illuminate.support.facades.view`. Lowercase because PHP function, class
 * and method names are case-insensitive.
 */
const normalize = (text: string): string => normalizeQualifiedName(text).toLowerCase();

/**
 * What one namespace block says about names: whether it is a named
 * namespace, its `use` imports (classes and functions apart, as PHP keeps
 * them), and the functions it declares itself. `use` imports and unqualified
 * names are scoped to their namespace block, so each block gets its own.
 */
interface NamespaceScope {
  /** Byte range of the block's statements. */
  start: number;
  end: number;
  /** The block's namespace as written (`App\Http`), `''` for the global namespace. */
  name: string;
  /** Local class alias (lowercase) → imported class (normalized). */
  classes: Map<string, string>;
  /** Local function alias (lowercase) → imported function (normalized). */
  functions: Map<string, string>;
  /** Functions declared at the top of this block (lowercase). */
  declaredFunctions: Set<string>;
}

const newScope = (start: number, end: number, name: string): NamespaceScope => ({
  start,
  end,
  name,
  classes: new Map(),
  functions: new Map(),
  declaredFunctions: new Set(),
});

const SKIP_FUNCTION_SCAN_SUBTREE = new Set([
  'class_declaration',
  'interface_declaration',
  'trait_declaration',
  'enum_declaration',
  'anonymous_class',
  'function_definition',
  'method_declaration',
  'anonymous_function',
  'arrow_function',
  'namespace_definition',
  'namespace_use_declaration',
]);

/** Record a block-level statement's imports and namespace-level (including conditional) function declarations. */
const recordStatement = (scope: NamespaceScope, statement: SyntaxNode): void => {
  if (statement.type === 'namespace_use_declaration') {
    for (const match of splitNamespaceUseDeclaration(statement)) {
      const source = match['@import.source']?.text;
      const local = match['@import.alias']?.text ?? match['@import.name']?.text;
      if (!source || !local) continue;
      // `symbol-kind` survives aliasing (`use function X\view as v` has kind
      // `alias` but symbol-kind `function`), so it decides the table.
      const symbolKind = match['@import.symbol-kind']?.text;
      if (symbolKind === 'const') continue;
      const target = symbolKind === 'function' ? scope.functions : scope.classes;
      target.set(local.toLowerCase(), normalize(source));
    }
    return;
  }

  const stack: SyntaxNode[] = [statement];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    if (node.type === 'function_definition') {
      const name = node.childForFieldName('name')?.text;
      if (name) scope.declaredFunctions.add(name.toLowerCase());
      continue;
    }
    if (SKIP_FUNCTION_SCAN_SUBTREE.has(node.type)) continue;
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child !== null) stack.push(child);
    }
  }
};

export type PhpNamespaceScope = NamespaceScope;

/**
 * The file's namespace blocks: braced `namespace X { … }` bodies, the stretch
 * after each statement-form `namespace X;`, and the global code before any.
 */
export const computePhpNamespaceScopes = (root: SyntaxNode): NamespaceScope[] => {
  const scopes: NamespaceScope[] = [];
  let current = newScope(root.startIndex, root.endIndex, '');
  scopes.push(current);
  for (const statement of root.namedChildren) {
    if (statement.type !== 'namespace_definition') {
      recordStatement(current, statement);
      continue;
    }
    const name = statement.childForFieldName('name')?.text.trim() ?? '';
    const body = statement.childForFieldName('body');
    if (body) {
      const block = newScope(body.startIndex, body.endIndex, name);
      for (const inner of body.namedChildren) recordStatement(block, inner);
      scopes.push(block);
    } else {
      current.end = statement.startIndex;
      current = newScope(statement.endIndex, root.endIndex, name);
      scopes.push(current);
    }
  }
  return scopes;
};

/** The innermost namespace block holding `node`. */
const scopeAt = (scopes: readonly NamespaceScope[], node: SyntaxNode): NamespaceScope => {
  let found: NamespaceScope | undefined;
  for (const scope of scopes) {
    if (node.startIndex < scope.start || node.startIndex >= scope.end) continue;
    if (found === undefined || scope.end - scope.start < found.end - found.start) found = scope;
  }
  return found ?? scopes[0];
};

/** A call taken for the global function, with the project functions that could shadow it. */
type GlobalFunctionMatch = { shadowedBy: string[] } | null;

/**
 * Whether a function call names the global function `name` (`view`,
 * `response`). `\view()` is global. `App\view()` is not. An unqualified
 * call goes through the block's `use function` imports under the name as
 * written, so `use function view as render;` makes `render()` the global
 * helper and `use function App\view;` makes `view()` something else.
 * Otherwise an unqualified `view()` is global unless the block declares its
 * own. Whatever the spelling, the project may declare the global `view`
 * itself, and in a named namespace PHP tries `<namespace>\view` first, which
 * another file may declare: those names come back as `shadowedBy` for the
 * graph-level check.
 */
const globalFunctionMatch = (
  fn: SyntaxNode | null,
  name: string,
  scope: NamespaceScope,
): GlobalFunctionMatch => {
  if (fn === null) return null;
  const raw = fn.text.trim();
  const written = normalize(raw);
  const helperOnly = { shadowedBy: [name] };
  if (raw.startsWith('\\')) return written === name ? helperOnly : null;
  // Aliases are single labels, so a qualified `App\render` never matches one.
  const imported = scope.functions.get(written);
  if (imported !== undefined) return imported === name ? helperOnly : null;
  if (written !== name || scope.declaredFunctions.has(name)) return null;
  return scope.name === '' ? helperOnly : { shadowedBy: [`${scope.name}\\${raw}`, name] };
};

/**
 * Whether a class reference names Laravel's facade `name` (`view`, `route`),
 * resolved the way PHP resolves class names:
 *  - fully qualified (`\Illuminate\Support\Facades\View`, or `\View`, the
 *    global alias Laravel registers) is taken as written;
 *  - a qualified relative name resolves its first segment through the
 *    block's `use` imports, else against the current namespace;
 *  - a short name resolves through the block's imports, else to the current
 *    namespace (the global alias only applies outside a named namespace).
 */
const isFacade = (ref: SyntaxNode, name: string, scope: NamespaceScope): boolean => {
  const facade = `illuminate.support.facades.${name}`;
  const raw = ref.text.trim();
  const written = normalize(raw);
  if (raw.startsWith('\\')) return written === facade || written === name;
  const [first, ...rest] = written.split('.');
  const imported = scope.classes.get(first);
  if (imported !== undefined) {
    const resolved = [imported, ...rest].join('.');
    return resolved === facade || resolved === name;
  }
  if (scope.name !== '') return false;
  return written === facade || written === name;
};

/**
 * The argument PHP binds to the view parameter: the one at `index` by
 * position, or the one named `view` (every entry point names it `$view`;
 * names are case-sensitive). Undefined once an argument is unpacked
 * (`...$args`), whose values are only known at runtime.
 */
const viewArgument = (call: SyntaxNode, index: number): SyntaxNode | undefined => {
  const args = call.childForFieldName('arguments');
  if (!args) return undefined;
  let position = 0;
  for (const arg of args.namedChildren) {
    if (arg.type !== 'argument') continue;
    if (arg.children.some((c) => c.type === '...')) return undefined;
    const name = arg.childForFieldName('name')?.text;
    const value = arg.namedChildren.at(-1);
    if (name !== undefined) {
      if (name === 'view') return value;
    } else if (position++ === index) {
      return value;
    }
  }
  return undefined;
};

/** Single-character PHP escapes. Single-quoted strings only ever hold `\'` and `\\`. */
const SIMPLE_ESCAPES = new Map([
  ['n', '\n'],
  ['t', '\t'],
  ['r', '\r'],
  ['v', '\v'],
  ['e', '\x1b'],
  ['f', '\f'],
  ['\\', '\\'],
  ['$', '$'],
  ['"', '"'],
  ["'", "'"],
]);
const OCTAL_ESCAPE_RE = /^[0-7]{1,3}$/;
const HEX_ESCAPE_RE = /^x[0-9a-f]{1,2}$/i;
const UNICODE_ESCAPE_RE = /^u\{([0-9a-f]+)\}$/i;

/**
 * What a PHP escape sequence stands for (`\x2e` → `.`, `\056` → `.`,
 * `\u{2E}` → `.`), or null for one this does not decode. Byte values above
 * 0x7f come out as single characters; a view name rejects them either way.
 */
const decodeEscape = (sequence: string): string | null => {
  const body = sequence.slice(1);
  const simple = SIMPLE_ESCAPES.get(body);
  if (simple !== undefined) return simple;
  if (OCTAL_ESCAPE_RE.test(body)) return String.fromCodePoint(Number.parseInt(body, 8) & 0xff);
  if (HEX_ESCAPE_RE.test(body)) return String.fromCodePoint(Number.parseInt(body.slice(1), 16));
  const unicode = UNICODE_ESCAPE_RE.exec(body);
  const codePoint = unicode ? Number.parseInt(unicode[1], 16) : Number.NaN;
  return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : null;
};

/**
 * The value one part of a string literal contributes: its text, or its
 * decoded escape. Null for interpolation (`$x`, `{$x}`), which stays unresolved.
 * Tree-sitter only marks `\'` and `\\` as escapes inside single quotes, so
 * `'admin\x2eusers'` keeps its backslash, as in PHP.
 */
const stringPartValue = (part: SyntaxNode): string | null => {
  if (part.type === 'string_content') return part.text;
  if (part.type === 'escape_sequence') return decodeEscape(part.text);
  return null;
};

/**
 * The value of a string literal with no interpolation, with its escapes
 * decoded as PHP does, so `"admin\x2eusers"` is `admin.users`; null otherwise.
 * `"{$x}.nav"` has a variable part, and `'a' . $b` is a binary expression,
 * so both fail. An unknown escape such as `\q` stays in the text, as in PHP.
 */
const staticString = (node: SyntaxNode | undefined): string | null => {
  if (!node || (node.type !== 'string' && node.type !== 'encapsed_string')) return null;
  let value = '';
  for (const part of node.namedChildren) {
    const text = stringPartValue(part);
    if (text === null) return null;
    value += text;
  }
  return value;
};

/** Which argument names the view for this call, and what kind of call it is. */
type CallMatch = { kind: LaravelViewCallKind; argIndex: number; shadowedBy?: string[] } | null;

const classifyStaticCall = (node: SyntaxNode, scope: NamespaceScope): CallMatch => {
  const ref = node.childForFieldName('scope');
  const name = node.childForFieldName('name')?.text.toLowerCase();
  if (!ref) return null;
  if (name === 'make' && isFacade(ref, 'view', scope)) return { kind: 'facade', argIndex: 0 };
  if (name === 'view' && isFacade(ref, 'route', scope)) return { kind: 'route', argIndex: 1 };
  return null;
};

/**
 * Only `response()->view(...)`: `->view()` on an arbitrary object is not
 * known to render a Blade template, so it is not guessed at.
 */
const classifyMemberCall = (node: SyntaxNode, scope: NamespaceScope): CallMatch => {
  if (node.childForFieldName('name')?.text.toLowerCase() !== 'view') return null;
  const object = node.childForFieldName('object');
  if (object?.type !== 'function_call_expression') return null;
  const match = globalFunctionMatch(object.childForFieldName('function'), 'response', scope);
  return match && { kind: 'response', argIndex: 0, ...match };
};

const classify = (node: SyntaxNode, scope: NamespaceScope): CallMatch => {
  switch (node.type) {
    case 'function_call_expression': {
      const match = globalFunctionMatch(node.childForFieldName('function'), 'view', scope);
      return match && { kind: 'helper', argIndex: 0, ...match };
    }
    case 'scoped_call_expression':
      return classifyStaticCall(node, scope);
    case 'member_call_expression':
      return classifyMemberCall(node, scope);
    default:
      return null;
  }
};

/** The view a call renders, when it is a view-render call naming a static view. */
const viewCallAt = (
  node: SyntaxNode,
  scopes: readonly NamespaceScope[],
): LaravelViewCall | null => {
  const match = classify(node, scopeAt(scopes, node));
  if (!match) return null;
  const viewName = staticString(viewArgument(node, match.argIndex));
  if (!viewName || !STATIC_VIEW_NAME_RE.test(viewName)) return null;
  const call: LaravelViewCall = {
    viewName,
    lineNumber: node.startPosition.row,
    kind: match.kind,
    node,
  };
  if (match.shadowedBy !== undefined) call.shadowedBy = match.shadowedBy;
  return call;
};

/**
 * Whether a call expression names the PHP global function `functionName`,
 * respecting `shadowedBy` against same-file namespace blocks and any cross-file
 * `declaredFunctions` (ASCII-lowercased backslash FQNs).
 */
export const matchPhpGlobalFunction = (
  nameNode: SyntaxNode,
  functionName: string,
  scopesOrRoot: readonly PhpNamespaceScope[] | SyntaxNode,
  declaredFunctions?: ReadonlySet<string>,
): GlobalFunctionMatch => {
  const scopes: readonly PhpNamespaceScope[] = Array.isArray(scopesOrRoot)
    ? scopesOrRoot
    : computePhpNamespaceScopes(scopesOrRoot as SyntaxNode);
  const scope = scopeAt(scopes, nameNode);
  const match = globalFunctionMatch(nameNode, functionName, scope);
  if (match === null) return null;
  for (const candidate of match.shadowedBy) {
    const lowerCandidate = asciiLowerCase(candidate);
    if (declaredFunctions?.has(lowerCandidate)) return null;
    const sep = lowerCandidate.lastIndexOf('\\');
    const candNs = sep < 0 ? '' : lowerCandidate.slice(0, sep);
    const candFn = sep < 0 ? lowerCandidate : lowerCandidate.slice(sep + 1);
    if (scopes.some((s) => asciiLowerCase(s.name) === candNs && s.declaredFunctions.has(candFn))) {
      return null;
    }
  }
  return match;
};

/** Whether a call expression names the PHP global function `functionName` (Laravel helper ownership). */
export const matchesPhpGlobalFunction = (
  nameNode: SyntaxNode,
  functionName: string,
  scopesOrRoot: readonly PhpNamespaceScope[] | SyntaxNode,
  declaredFunctions?: ReadonlySet<string>,
): boolean =>
  matchPhpGlobalFunction(nameNode, functionName, scopesOrRoot, declaredFunctions) !== null;

/** Top-level function FQNs (ASCII-lowercased, backslash-joined) declared in `scopes`. */
export const declaredPhpFunctionFqns = (scopes: readonly PhpNamespaceScope[]): string[] => {
  const fqns: string[] = [];
  for (const scope of scopes) {
    const ns = asciiLowerCase(scope.name);
    for (const fn of scope.declaredFunctions) {
      fqns.push(ns === '' ? fn : `${ns}\\${fn}`);
    }
  }
  return fqns;
};

/** Every view-render call in a PHP file, in source order. */
export const extractLaravelViewCalls = (tree: Parser.Tree): LaravelViewCall[] => {
  const nodes = tree.rootNode.descendantsOfType([
    'function_call_expression',
    'scoped_call_expression',
    'member_call_expression',
  ]);
  if (!nodes.length) return [];
  const scopes = computePhpNamespaceScopes(tree.rootNode);
  const calls: LaravelViewCall[] = [];
  for (const node of nodes) {
    const call = viewCallAt(node, scopes);
    if (call) calls.push(call);
  }
  return calls;
};
