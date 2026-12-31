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
import {
  namespaceScopes,
  normalizePhpFqn,
  type NamespaceScope,
  resolvePhpClassRef,
  scopeAt,
  scopedImportTarget,
} from './namespace-scopes.js';
import { namedOrPositionalArgument } from './call-argument.js';
import { staticPhpStringLiteral } from './static-literal.js';

export type LaravelViewCallKind = 'helper' | 'facade' | 'response' | 'route';

export interface LaravelViewCall extends ViewRenderSite {
  kind: LaravelViewCallKind;
}

const normalize = normalizePhpFqn;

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
  const imported = scopedImportTarget(scope.functions, written, fn.startIndex);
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
  const resolved = resolvePhpClassRef(ref, scope);
  return resolved === facade || resolved === name;
};

/**
 * The argument PHP binds to the view parameter: the one at `index` by
 * position, or the one named `view` (every entry point names it `$view`;
 * names are case-sensitive). Undefined once an argument is unpacked
 * (`...$args`), whose values are only known at runtime.
 */
const viewArgument = (call: SyntaxNode, index: number): SyntaxNode | undefined =>
  namedOrPositionalArgument(call, 'view', index);

/** Static single/double-quoted PHP string literal (decodes octal, hex, Unicode, and single-char escapes). */
const staticString = staticPhpStringLiteral;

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

/** Every view-render call in a PHP file, in source order. */
export const extractLaravelViewCalls = (tree: Parser.Tree): LaravelViewCall[] => {
  const nodes = tree.rootNode.descendantsOfType([
    'function_call_expression',
    'scoped_call_expression',
    'member_call_expression',
  ]);
  if (!nodes.length) return [];
  const scopes = namespaceScopes(tree.rootNode);
  const calls: LaravelViewCall[] = [];
  for (const node of nodes) {
    const call = viewCallAt(node, scopes);
    if (call) calls.push(call);
  }
  return calls;
};
