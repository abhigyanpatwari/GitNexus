import type Parser from 'tree-sitter';
import { pythonStringLiteral } from '../languages/python/string-literal.js';

/**
 * FastAPI router-prefix detection — pure functions, no worker thread.
 *
 * NOT A WORKER. This module exports plain synchronous functions; it
 * does not import `worker_threads`, does not call `parentPort`, and
 * is not a new worker entry point. It lives next to the other route
 * extractors (expo, nextjs, php, laravel) for that reason.
 *
 * The implementation was historically inlined in `workers/parse-worker.ts`,
 * but parse-worker.ts is itself the worker entry point and cannot be
 * loaded from the main thread (see the same constraint used by
 * `test/unit/call-attribution-issue-1166.test.ts`). Splitting the pure
 * extraction here lets unit tests import the function directly without
 * booting a worker, satisfying DoD §2.7.
 *
 * Worker phase is per-file, so the cross-file resolution lives in
 * `fastapi-router-prefixes.ts` and `pipeline-phases/parse-impl.ts`. Here we extract raw record
 * kinds and let the pipeline aggregate them across files:
 *
 *   • {@link ExtractedRouterInclude} — every
 *     `<host>.include_router(<routerExpr>, prefix='/x')` mount, plus
 *     unprefixed `<host>.include_router(<routerExpr>[, <other kwargs>])`
 *     calls recorded with `prefix: ''`. `<routerExpr>` is either
 *     `<module>.router` (Shape A) or a bare local name (Shape B). The
 *     extractor leaves `<host>` unconstrained (production code uses `app`,
 *     `api`, `application`, `asgi_app`, …); unprefixed records are only
 *     propagation edges, and `fastapi-router-prefixes.ts` passes a parent
 *     prefix through them only when the host is `router`.
 *
 *   • {@link ExtractedRouterImport} — every
 *     `from <module> import router [as <alias>]`, captured for both
 *     absolute and relative module paths (`from .calls import …`).
 *     parse-impl uses the imports to resolve Shape-B local names back
 *     to the file that declares the router.
 *
 * Module keying is two-tiered to avoid prefix bleed between same-named
 * files in different packages (e.g. `api/users.py` vs `admin/users.py`):
 *
 *   • short key — basename without `.py`                  (`users`)
 *   • long  key — `<parent-dir>/<basename>`               (`api/users`)
 *
 * Imports retain their module path for exact-file resolution. The short and
 * long keys remain for the conservative fallback when that resolution fails.
 *
 * The functions in this module are pure (no Worker / parentPort
 * dependency) so they can be unit-tested directly without booting a
 * worker thread.
 */

/**
 * One `<host>.include_router(<routerExpr>, prefix='/x')` site, or a
 * simple child include without a local prefix.
 *
 * `routerExpr` is the raw text of the first argument — either
 * `<module>.router` (Shape A) or a bare local name (Shape B).
 * Cross-file resolution uses {@link ExtractedRouterImport} records
 * emitted by the same file.
 */
export interface ExtractedRouterInclude {
  filePath: string;
  host: string;
  routerExpr: string;
  prefix: string;
  lineNumber: number;
  /** Set when `routerExpr` is a bare `router` that this file creates itself. */
  definedInFile?: true;
  /** Set when this file creates the host with `FastAPI(...)`. */
  hostIsApp?: true;
}

/**
 * One `from <module> import router [as <alias>]` discovered in a
 * Python file.
 *
 * `moduleKey` is the short key (last `.`-segment of the module path,
 * e.g. `api.users` → `users`). `moduleKeyLong` is the long key (last
 * two segments joined with `/`, e.g. `api/users`); it is the empty
 * string / undefined when the import is single-segment (e.g.
 * `from users import router`) or pure-dots (e.g. `from . import
 * router`). The long key, when present, gives parse-impl a precise
 * way to bind a Shape-B `include_router` call to exactly one Python
 * file even when other packages contain a same-named module.
 */
export interface ExtractedRouterImport {
  filePath: string;
  localName: string;
  modulePath: string;
  moduleKey: string;
  moduleKeyLong?: string;
}

/**
 * One `from <package> import <module>` discovered in a Python file
 * where `<module>` is later used as a Shape-A include receiver
 * (`<host>.include_router(<module>.router, prefix='/x')`). Without
 * this record parse-impl would have to fall back to the short key
 * `<module>`, which collides between e.g. `api/users.py` and
 * `admin/users.py`. The record carries the long key
 * (`<package>/<module>`) so parse-impl can pin the prefix onto the
 * exact source file.
 *
 * Only emitted when the import path was multi-segment (a single
 * `from users import users` would yield no long key). All fields
 * carry the same module-key semantics as
 * {@link ExtractedRouterImport}.
 */
export interface ExtractedRouterModuleAlias {
  filePath: string;
  /** Local name in the importing file (== imported name or its alias). */
  localName: string;
  modulePath: string;
  /** Long key (`<parent>/<stem>`) — non-empty for every emitted record. */
  moduleKeyLong: string;
}

export interface ExtractedRouterConstructorPrefix {
  filePath: string;
  prefix: string;
}

/**
 * Last `.`-separated segment of a (possibly relative) Python module
 * path. Strips any leading dots first so `from .api.assistant import
 * …` and `from api.assistant import …` both yield `assistant`.
 * Pure-dot inputs (`.`, `..`) have no segment and return the empty
 * string; callers should skip empty results.
 */
export function lastDottedSegment(text: string): string {
  const stripped = text.replace(/^\.+/, '');
  if (!stripped) return '';
  const dot = stripped.lastIndexOf('.');
  return dot >= 0 ? stripped.slice(dot + 1) : stripped;
}

/**
 * Last two `.`-separated segments of a (possibly relative) module
 * path joined with `/`, e.g. `api.users` → `api/users`. Mirrors the
 * long-key shape used for files (`api/users.py` → `api/users`).
 * Returns the empty string when no parent segment is available
 * (single-segment imports or pure dots); callers should fall back
 * to the short key in that case.
 */
export function lastTwoSegmentsAsPath(text: string): string {
  const stripped = text.replace(/^\.+/, '');
  if (!stripped) return '';
  const last = stripped.lastIndexOf('.');
  if (last <= 0) return '';
  const beforeLast = stripped.slice(0, last);
  const stem = stripped.slice(last + 1);
  const prev = beforeLast.lastIndexOf('.');
  const parent = prev >= 0 ? beforeLast.slice(prev + 1) : beforeLast;
  return `${parent}/${stem}`;
}

/** The call in `<name> = <factory>(...)` or `<name> = <module>.<factory>(...)`. */
function constructorCall(
  assignment: Parser.SyntaxNode,
  factory: string,
): Parser.SyntaxNode | undefined {
  const call = assignment.childForFieldName('right');
  const callee = call?.type === 'call' ? call.childForFieldName('function') : null;
  const name = callee?.type === 'attribute' ? callee.childForFieldName('attribute') : callee;
  return call && name?.text === factory ? call : undefined;
}

function argumentsOf(call: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const list = call.childForFieldName('arguments')?.namedChildren ?? [];
  return list.filter((arg) => arg.type !== 'comment');
}

/** Value of a `prefix=` string. An f-string counts when it has no braces or escapes. */
function routerPrefixLiteral(node: Parser.SyntaxNode): string | undefined {
  const plain = pythonStringLiteral(node);
  if (plain !== undefined) return plain;
  if (node.type === 'concatenated_string') {
    // `f"/api" "/v1"`: known when every part is.
    const parts = node.namedChildren
      .filter((part) => part.type !== 'comment')
      .map(routerPrefixLiteral);
    return parts.includes(undefined) ? undefined : parts.join('');
  }
  if (node.type !== 'string') return undefined;
  return /^(?:f|fr|rf)("""|'''|"|')([^\\{}]*)\1$/i.exec(node.text)?.[2];
}

function keywordValue(call: Parser.SyntaxNode, name: string): Parser.SyntaxNode | undefined {
  const keyword = argumentsOf(call).find(
    (arg) => arg.type === 'keyword_argument' && arg.childForFieldName('name')?.text === name,
  );
  return keyword?.childForFieldName('value') ?? undefined;
}

/** Literal `prefix=` of a call: `''` without one, `undefined` when its value is not known. */
function prefixOf(call: Parser.SyntaxNode): string | undefined {
  const value = keywordValue(call, 'prefix');
  return value ? routerPrefixLiteral(value) : '';
}

/** One place that gives a name its value. */
interface Binding {
  index: number;
  /** Id of the function or class that owns the name, `undefined` at module level. */
  scope: number | undefined;
  /** The `APIRouter(...)` call, when that is the value. */
  router?: Parser.SyntaxNode;
  isApp?: boolean;
}

/**
 * Scopes whose names `node` can see, innermost first, `undefined` for the module.
 * As in Python, a function does not see the names of a class around it.
 */
function visibleScopes(node: Parser.SyntaxNode): (number | undefined)[] {
  const scopes: (number | undefined)[] = [];
  for (let up = node.parent; up; up = up.parent) {
    if (up.type === 'function_definition' || (up.type === 'class_definition' && !scopes.length))
      scopes.push(up.id);
  }
  return [...scopes, undefined];
}

/** Names that a target sets: `router`, `self.app`, `router, (a, *b)`. `routers[0]` sets none. */
function targetNames(target: Parser.SyntaxNode | null): string[] {
  if (!target) return [];
  if (target.type === 'identifier' || target.type === 'attribute') return [target.text];
  return target.type === 'subscript' ? [] : target.namedChildren.flatMap(targetNames);
}

/** Every name the file binds, by name and in source order. */
function collectBindings(root: Parser.SyntaxNode): Map<string, Binding[]> {
  const bindings = new Map<string, Binding[]>();
  // Scope that a name belongs to after `global` or `nonlocal`, by scope and name.
  const declared = new Map<string, number | undefined>();
  const bind = (name: string | undefined, node: Parser.SyntaxNode, value?: Partial<Binding>) => {
    if (!name) return;
    // `self.app` belongs to an object, so every function can reach it.
    const own = name.includes('.') ? undefined : visibleScopes(node)[0];
    const key = `${own}:${name}`;
    const scope = declared.has(key) ? declared.get(key) : own;
    const known = bindings.get(name) ?? [];
    known.push({ index: node.startIndex, scope, ...value });
    bindings.set(name, known);
  };
  for (const node of root.descendantsOfType([
    'import_from_statement',
    'import_statement',
    'assignment',
    'named_expression',
    'as_pattern_target',
    'function_definition',
    'class_definition',
    'parameters',
    'for_statement',
    'global_statement',
    'nonlocal_statement',
  ])) {
    if (node.type === 'global_statement' || node.type === 'nonlocal_statement') {
      const [own, ...outer] = visibleScopes(node);
      for (const name of node.namedChildren) {
        // `nonlocal` means the nearest function around that has the name.
        const owner = outer.find((scope) =>
          bindings.get(name.text)?.some((entry) => entry.scope === scope),
        );
        const isGlobal = node.type === 'global_statement';
        declared.set(`${own}:${name.text}`, isGlobal ? undefined : owner);
      }
    } else if (node.type === 'assignment') {
      const router = constructorCall(node, 'APIRouter');
      const isApp = constructorCall(node, 'FastAPI') !== undefined;
      for (const name of targetNames(node.childForFieldName('left')))
        bind(name, node, { router, isApp });
    } else if (node.type === 'for_statement') {
      for (const name of targetNames(node.childForFieldName('left'))) bind(name, node);
    } else if (node.type === 'as_pattern_target') {
      for (const name of targetNames(node)) bind(name, node);
    } else if (node.type === 'import_statement') {
      // `import a.b` gives the name `a`.
      for (const child of node.namedChildren)
        bind(child.childForFieldName('alias')?.text ?? child.text.split('.')[0], node);
    } else if (node.type !== 'parameters' && node.type !== 'import_from_statement') {
      // `(router := x)`, `def router():` and `class router:`
      bind(node.childForFieldName('name')?.text, node);
    } else if (node.type === 'parameters') {
      for (const child of node.namedChildren) bind(/^\w+/.exec(child.text)?.[0], node);
    } else {
      for (const child of node.namedChildren.slice(1))
        bind((child.childForFieldName('alias') ?? child).text, node);
    }
  }
  return bindings;
}

/** What `name` refers to where `node` uses it. */
function bindingFor(
  name: string,
  node: Parser.SyntaxNode,
  bindings: ReadonlyMap<string, readonly Binding[]>,
): Binding | undefined {
  const known = bindings.get(name) ?? [];
  const [own, ...outer] = visibleScopes(node);
  const before = known.filter((entry) => entry.scope === own && entry.index < node.startIndex);
  if (before.length > 0) return before.at(-1);
  // A function usually runs after the code around it, so there the last binding counts.
  for (const scope of outer) {
    const last = known.filter((entry) => entry.scope === scope).at(-1);
    if (last) return last;
  }
  return undefined;
}

/**
 * Prefix of the file's own `router = APIRouter(prefix='/x')`, when it has one.
 *
 * A file has one such prefix. With several routers it is that of a router the
 * file uses (`@router.get`, `router.include_router`), at module level if possible.
 */
export function routerConstructorPrefix(
  root: Parser.SyntaxNode,
  known?: ReadonlyMap<string, readonly Binding[]>,
): string | undefined {
  if (!root.text.includes('APIRouter')) return undefined;
  const bindings = known ?? collectBindings(root);
  let created = (bindings.get('router') ?? []).filter((entry) => entry.router);
  if (created.length > 1) {
    const used = new Set(
      root
        .descendantsOfType('attribute')
        .filter((node) => node.childForFieldName('object')?.text === 'router')
        .map((node) => bindingFor('router', node, bindings)),
    );
    const usedHere = created.filter((entry) => used.has(entry));
    if (usedHere.length > 0) created = usedHere;
  }
  const own = created.filter((entry) => entry.scope === undefined).at(-1) ?? created.at(-1);
  return (own?.router && prefixOf(own.router)) || undefined;
}

/** Text of the router a call includes: `<module>.router` or a bare name. */
function includedRouter(call: Parser.SyntaxNode): string | undefined {
  const router = keywordValue(call, 'router') ?? argumentsOf(call)[0];
  if (router?.type === 'identifier') return router.text;
  if (router?.type !== 'attribute') return undefined;
  const owner = router.childForFieldName('object');
  return owner?.type === 'identifier' && router.childForFieldName('attribute')?.text === 'router'
    ? `${owner.text}.router`
    : undefined;
}

function collectImport(
  filePath: string,
  statement: Parser.SyntaxNode,
  outImports: ExtractedRouterImport[],
  outModuleAliases: ExtractedRouterModuleAlias[] | undefined,
): void {
  const moduleNode = statement.childForFieldName('module_name');
  const modulePath = moduleNode?.text.replace(/\s+/g, '') ?? '';
  const moduleKey = lastDottedSegment(modulePath);
  if (!moduleKey) return;
  for (const child of statement.namedChildren.slice(1)) {
    const name = child.type === 'aliased_import' ? child.childForFieldName('name') : child;
    if (name?.type !== 'dotted_name') continue;
    const localName = child.childForFieldName('alias')?.text ?? name.text;
    if (name.text === 'router') {
      // The key of the imported MODULE: `from api.users import router` → `api/users`.
      const moduleKeyLong = lastTwoSegmentsAsPath(modulePath);
      outImports.push({
        filePath,
        localName,
        modulePath,
        moduleKey,
        ...(moduleKeyLong ? { moduleKeyLong } : {}),
      });
      continue;
    }
    // Any other name may be a module that owns `<name>.router`, so its key
    // includes the name: `from api import users` → `api/users`.
    const aliasPath = `${modulePath}.${name.text}`;
    outModuleAliases?.push({
      filePath,
      localName,
      modulePath: aliasPath,
      moduleKeyLong: lastTwoSegmentsAsPath(aliasPath),
    });
  }
}

/**
 * Collect a Python file's `include_router` calls, the `from <module> import`
 * bindings they may use, and the prefixes of its own `APIRouter(...)`, appending
 * raw records to the supplied collectors.
 *
 * It reads the syntax tree, so comments, strings and layout cannot be mistaken
 * for code. `content` only decides whether the tree is worth walking.
 */
export function extractFastAPIRouterBindings(
  filePath: string,
  content: string,
  root: Parser.SyntaxNode,
  outIncludes: ExtractedRouterInclude[],
  outImports: ExtractedRouterImport[],
  outModuleAliases?: ExtractedRouterModuleAlias[],
  outConstructorPrefixes?: ExtractedRouterConstructorPrefix[],
): void {
  if (!content.includes('router')) return;

  for (const statement of root.descendantsOfType('import_from_statement'))
    collectImport(filePath, statement, outImports, outModuleAliases);
  const bindings = collectBindings(root);
  const ownPrefix = routerConstructorPrefix(root, bindings);
  if (ownPrefix) outConstructorPrefixes?.push({ filePath, prefix: ownPrefix });

  if (!content.includes('include_router')) return;
  for (const call of root.descendantsOfType('call')) {
    const callee = call.childForFieldName('function');
    if (callee?.type !== 'attribute') continue;
    if (callee.childForFieldName('attribute')?.text !== 'include_router') continue;
    const host = callee.childForFieldName('object')?.text ?? '';
    const routerExpr = includedRouter(call);
    const prefix = prefixOf(call);
    if (!/^[A-Za-z_][\w.]*$/.test(host) || !routerExpr || prefix === undefined) continue;
    outIncludes.push({
      filePath,
      host,
      routerExpr,
      prefix,
      lineNumber: call.startPosition.row + 1,
      ...(routerExpr === 'router' && bindingFor('router', call, bindings)?.router
        ? { definedInFile: true }
        : {}),
      ...(bindingFor(host, call, bindings)?.isApp ? { hostIsApp: true } : {}),
    });
  }
}
