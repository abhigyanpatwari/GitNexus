import { inSeries } from '../../../../lib/utils.js';
import type Parser from 'tree-sitter';
import Python from 'tree-sitter-python';
import {
  compilePatterns,
  runCompiledPatterns,
  unquoteLiteral,
  type LanguagePatterns,
} from '../tree-sitter-scanner.js';
import { normalizeExtractedRoutePath } from '../../../ingestion/route-extractors/route-path.js';
import { getProviderForFile } from '../../../ingestion/languages/index.js';
import { createTreeReleaser } from '../../../tree-sitter/native-tree-release.js';
import {
  extractFastAPIRouterBindings,
  type ExtractedRouterConstructorPrefix,
  type ExtractedRouterImport,
  type ExtractedRouterInclude,
  type ExtractedRouterModuleAlias,
} from '../../../ingestion/route-extractors/fastapi-router-bindings.js';
import {
  mergeMountPrefixes,
  resolveFastAPIRouterPrefixes,
} from '../../../ingestion/route-extractors/fastapi-router-prefixes.js';
import {
  resolveOperands,
  type ModuleConstants,
} from '../../../ingestion/route-extractors/python-const-resolver.js';
import type { HttpDetection, HttpLanguagePlugin, RepoContext } from './types.js';

/**
 * Python HTTP plugin. Handles:
 *   - FastAPI `@app.get("/path")` provider decorators
 *   - Django `path("route/", view)` provider calls
 *   - `requests.get/post/...("url")` consumer calls
 *   - Generic `requests.request("METHOD", "url")` consumer calls
 *   - `requests.Session`, `aiohttp.ClientSession`, `httpx.Client` and
 *     `httpx.AsyncClient` instances calling `.get/.post/...("url")`, including
 *     aliased imports such as `import httpx as hx`,
 *     `from httpx import AsyncClient`, and
 *     `from httpx import AsyncClient as HttpxAsyncClient`.
 *     Locally rebound names (e.g. `AsyncClient = mock_factory()` inside a
 *     function) are excluded to avoid false-positive consumer contracts.
 */

const FASTAPI_VERBS: Record<string, string> = {
  get: 'GET',
  post: 'POST',
  put: 'PUT',
  delete: 'DELETE',
  patch: 'PATCH',
};

// ─── Provider: FastAPI @app.<verb> / @router.<verb> ──────────────────
// Two separate patterns so we can tag detections by decorator object.
// Only `@router.*` detections participate in `include_router(prefix=)`
// path-prefix joining (see `PythonRepoContext` + `joinPrefix`); `@app.*`
// routes already carry their final path verbatim.
const FASTAPI_APP_PATTERNS = compilePatterns({
  name: 'python-fastapi-app',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (decorator
          (call
            function: (attribute
              object: (identifier) @obj (#eq? @obj "app")
              attribute: (identifier) @method (#match? @method "^(get|post|put|delete|patch)$"))
            arguments: (argument_list . (string) @path)))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// NOTE: Django providers are NOT extracted by this per-file source scan.
// A standalone scan of `path()`/`re_path()` calls cannot tell a route from an
// `include()` mount point, nor compose the include() prefix across files, so it
// emitted bogus fragments (e.g. `/api` for a mount and `/items` un-prefixed
// instead of the real `/api/items`). Django provider contracts come from the
// graph Route nodes, which the ingestion route extractor builds with the
// includes already composed.

const FASTAPI_ROUTER_PATTERNS = compilePatterns({
  name: 'python-fastapi-router',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (decorator
          (call
            function: (attribute
              object: (identifier) @obj (#eq? @obj "router")
              attribute: (identifier) @method (#match? @method "^(get|post|put|delete|patch)$"))
            arguments: (argument_list . (string) @path)))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// #2391: `@router.<verb>` / `@app.<verb>` whose first argument is a non-literal
// path — a bare imported constant or a `+`-concatenation. The path is resolved
// against the repo-wide constant map (parity with the ingestion side) and, on
// failure, the route is skipped (no provider contract) exactly like ingestion.
const FASTAPI_ROUTER_EXPR_PATTERNS = compilePatterns({
  name: 'python-fastapi-router-expr',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (decorator
          (call
            function: (attribute
              object: (identifier) @obj (#eq? @obj "router")
              attribute: (identifier) @method (#match? @method "^(get|post|put|delete|patch)$"))
            arguments: (argument_list . [(identifier) (binary_operator)] @path)))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

const FASTAPI_APP_EXPR_PATTERNS = compilePatterns({
  name: 'python-fastapi-app-expr',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (decorator
          (call
            function: (attribute
              object: (identifier) @obj (#eq? @obj "app")
              attribute: (identifier) @method (#match? @method "^(get|post|put|delete|patch)$"))
            arguments: (argument_list . [(identifier) (binary_operator)] @path)))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// ─── Provider: Flask `app.add_url_rule('/path', view_func=handler)` ───
// The imperative Flask route registration: unlike `@app.route` (whose handler
// is the decorated function, same-file), `view_func` is frequently an IMPORTED
// (and sometimes aliased) view, so the handler resolves through the file's
// imports. `add_url_rule` + a `view_func=` keyword is highly Flask-specific, so
// the false-positive risk is low. Method(s) come from a `methods=[...]` keyword
// (default GET), extracted in code from the captured call.
const FLASK_ADD_URL_RULE_PATTERNS = compilePatterns({
  name: 'python-flask-add-url-rule',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (call
          function: (attribute
            attribute: (identifier) @fn (#eq? @fn "add_url_rule"))
          arguments: (argument_list
            . (string) @path
            (keyword_argument
              name: (identifier) @kw (#eq? @kw "view_func")
              value: (identifier) @handler))) @call
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// ─── include_router(<router_obj>, prefix='/x') across the repo ────────
// Two shapes are common:
//   app.include_router(assistant.router, prefix='/ai')
//   app.include_router(my_router, prefix='/ai')
// The first names the originating module via `<module>.router`; the second
// references a name imported into the host file. We capture both.
const INCLUDE_ROUTER_ATTR_PATTERNS = compilePatterns({
  name: 'python-fastapi-include-router-attr',
  language: Python,
  patterns: [
    {
      meta: {},
      // Match any `<host>.include_router(<module>.router, ..., prefix='/x')`
      // call. We deliberately do NOT pin `<host>` to the literal name `app`
      // — production code routinely uses `api`, `application`, `asgi_app`,
      // etc. The shape (`include_router` invoked with a router argument and
      // a `prefix=` keyword) is specific enough on its own; restricting the
      // host produces false negatives without removing meaningful false
      // positives.
      query: `
        (call
          function: (attribute
            attribute: (identifier) @incl (#eq? @incl "include_router"))
          arguments: (argument_list
            (attribute
              object: (identifier) @router_module
              attribute: (identifier) @router_attr (#eq? @router_attr "router"))
            (keyword_argument
              name: (identifier) @kw (#eq? @kw "prefix")
              value: (string) @prefix)))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

const INCLUDE_ROUTER_NAME_PATTERNS = compilePatterns({
  name: 'python-fastapi-include-router-name',
  language: Python,
  patterns: [
    {
      meta: {},
      // Same `<host>` rationale as INCLUDE_ROUTER_ATTR_PATTERNS — see above.
      query: `
        (call
          function: (attribute
            attribute: (identifier) @incl (#eq? @incl "include_router"))
          arguments: (argument_list
            (identifier) @router_name
            (keyword_argument
              name: (identifier) @kw (#eq? @kw "prefix")
              value: (string) @prefix)))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

const API_ROUTER_PREFIX_PATTERNS = compilePatterns({
  name: 'python-fastapi-apirouter-prefix',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (assignment
          left: (identifier) @router_name (#eq? @router_name "router")
          right: (call
            function: (identifier) @factory (#eq? @factory "APIRouter")
            arguments: (argument_list
              (keyword_argument
                name: (identifier) @kw (#eq? @kw "prefix")
                value: (string) @prefix))))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// `from .api.assistant import router` style — used together with
// INCLUDE_ROUTER_NAME so we can map a local name back to its module
// path, then back to the file the router was declared in.
const FROM_IMPORT_ROUTER_PATTERNS = compilePatterns({
  name: 'python-fastapi-from-import-router',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (import_from_statement
          module_name: (_) @module
          name: (dotted_name (identifier) @imported (#eq? @imported "router")))
      `,
    },
    {
      meta: {},
      query: `
        (import_from_statement
          module_name: (_) @module
          name: (aliased_import
            name: (dotted_name (identifier) @imported (#eq? @imported "router"))
            alias: (identifier) @alias))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// `from api import users` / `from api import users as u` — module-level
// imports where the imported name is itself the module that owns
// `<name>.router`. Lets Shape A (`<host>.include_router(<name>.router, …)`)
// look up the full package path of `<name>` and pin the prefix onto the
// exact file (`api/users.py`) rather than every file basenamed `users.py`.
const FROM_IMPORT_MODULE_PATTERNS = compilePatterns({
  name: 'python-fastapi-from-import-module',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (import_from_statement
          module_name: (_) @module
          name: (dotted_name (identifier) @imported))
      `,
    },
    {
      meta: {},
      query: `
        (import_from_statement
          module_name: (_) @module
          name: (aliased_import
            name: (dotted_name (identifier) @imported)
            alias: (identifier) @alias))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// ─── Consumer: requests.get/post/...("literal") ──────────────────────
const REQUESTS_VERB_PATTERNS = compilePatterns({
  name: 'python-requests-verb',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (call
          function: (attribute
            object: (identifier) @obj (#eq? @obj "requests")
            attribute: (identifier) @method (#match? @method "^(get|post|put|delete|patch)$"))
          arguments: (argument_list . (string) @path))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// ─── Consumer: requests.get/post/...(url=VALUE) keyword ──────────────
const REQUESTS_KEYWORD_URL_PATTERNS = compilePatterns({
  name: 'python-requests-keyword-url',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (call
          function: (attribute
            object: (identifier) @obj (#eq? @obj "requests")
            attribute: (identifier) @method (#match? @method "^(get|post|put|delete|patch)$"))
          arguments: (argument_list
            (keyword_argument
              name: (identifier) @kw (#eq? @kw "url")
              value: (string) @path)))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// ─── Consumer: requests.request("METHOD", "url") ─────────────────────
const REQUESTS_GENERIC_PATTERNS = compilePatterns({
  name: 'python-requests-generic',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (call
          function: (attribute
            object: (identifier) @obj (#eq? @obj "requests")
            attribute: (identifier) @method (#eq? @method "request"))
          arguments: (argument_list . (string) @http_method (string) @path))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// ─── Consumer: wrapper classes with uri= or url= keyword argument ──────
// Common pattern: wrapper classes like RequestFetch that accept URL via
// named argument instead of positional argument:
//   obj.fetch(uri="api/v1/camera/info/")
//   obj.get(url="api/v1/camera/info/")
//   obj.post(uri="api/v1/config/update/")
const WRAPPER_URI_PATTERNS = compilePatterns({
  name: 'python-http-wrapper-uri',
  language: Python,
  patterns: [
    {
      meta: {},
      // Match any method call where keyword argument is `uri` or `url`
      query: `
        (call
          function: (attribute
            object: (_) @client
            attribute: (identifier) @method)
          arguments: (argument_list
            (keyword_argument
              name: (identifier) @kw (#match? @kw "^(uri|url)$")
              value: (string) @path)))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// Map wrapper method names to HTTP verbs
const WRAPPER_METHOD_TO_HTTP: Record<string, string> = {
  get: 'GET',
  post: 'POST',
  put: 'PUT',
  delete: 'DELETE',
  patch: 'PATCH',
  fetch: 'GET',
  request: 'GET',
};

// ─── Variable-to-string propagation patterns ─────────────────────────
// Many repos assign URL paths to local variables then pass them as
// keyword arguments: uri = "api/v1/endpoint/"; obj.fetch(uri=uri, body)
// These patterns + buildLocalStringMap resolve the variable → literal chain.

// Track local string constants: uri = "api/v1/endpoint/"
const LOCAL_STRING_ASSIGNMENTS = compilePatterns({
  name: 'python-local-string-assign',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (assignment
          left: (identifier) @var_name
          right: (string) @var_value)
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// Match method calls where uri=/url= value is a variable that was previously
// assigned a string literal
const WRAPPER_URI_VAR_PATTERNS = compilePatterns({
  name: 'python-http-wrapper-uri-var',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (call
          function: (attribute
            object: (_) @client
            attribute: (identifier) @method)
          arguments: (argument_list
            (keyword_argument
              name: (identifier) @kw (#match? @kw "^(uri|url)$")
              value: (identifier) @path_var)))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

/**
 * Map each `from <module> import <name> [as <alias>]` binding to its declared
 * name + raw module specifier (the spec keeps the leading dots for relative
 * imports — `.users`, `..pkg.users` — which the extractor resolves to a target
 * file). Lets a Flask `view_func` handler resolve through an alias to the real
 * symbol in its module rather than the local alias text. `import x` / `import x
 * as y` (module imports, not symbol imports) are left out — a route handler is a
 * symbol, addressed via `from … import …`.
 */
function buildPythonImportMap(tree: Parser.Tree): Map<string, { name: string; module: string }> {
  const map = new Map<string, { name: string; module: string }>();
  const walk = (node: Parser.SyntaxNode): void => {
    if (node.type === 'import_from_statement') {
      const moduleNode = node.childForFieldName('module_name');
      const module = moduleNode?.text ?? null;
      if (module !== null) {
        for (let i = 0; i < node.namedChildCount; i++) {
          const c = node.namedChild(i);
          if (!c || c.id === moduleNode?.id) continue;
          if (c.type === 'dotted_name') {
            map.set(c.text, { name: c.text, module });
          } else if (c.type === 'aliased_import') {
            const nameNode = c.childForFieldName('name');
            const aliasNode = c.childForFieldName('alias');
            if (nameNode && aliasNode) {
              map.set(aliasNode.text, { name: nameNode.text, module });
            }
          }
        }
      }
    }
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c) walk(c);
    }
  };
  walk(tree.rootNode);
  return map;
}

/**
 * HTTP verbs declared on a Flask `add_url_rule(..., methods=[...])` call, upper-
 * cased. Defaults to `['GET']` when no `methods` keyword is present (Flask's own
 * default). Reads the captured call node directly since the list value is awkward
 * to capture in a tree-sitter query.
 */
function extractFlaskMethods(callNode: Parser.SyntaxNode): string[] {
  const args = callNode.childForFieldName('arguments');
  if (args) {
    for (let i = 0; i < args.namedChildCount; i++) {
      const kw = args.namedChild(i);
      if (!kw || kw.type !== 'keyword_argument') continue;
      if (kw.childForFieldName('name')?.text !== 'methods') continue;
      const list = kw.childForFieldName('value');
      if (!list) continue;
      const methods: string[] = [];
      for (let j = 0; j < list.namedChildCount; j++) {
        const el = list.namedChild(j);
        const v = el && el.type === 'string' ? unquoteLiteral(el.text) : null;
        if (v) methods.push(v.toUpperCase());
      }
      if (methods.length > 0) return methods;
    }
  }
  return ['GET'];
}

/**
 * A consumer URL argument as text. An f/t-string's interpolations become
 * `${…}` spans, so the shared consumer normalizer treats a leading one as a
 * host binding and later ones as path params, as it does for a JS template
 * (#1675, #3111). Other literals go through `unquoteLiteral`.
 */
function pythonUrlLiteral(node: Parser.SyntaxNode): string | null {
  const start = node.namedChildren[0];
  if (start?.type !== 'string_start' || !/[fFtT]/.test(start.text)) {
    return unquoteLiteral(node.text);
  }
  let url = '';
  for (const part of node.namedChildren) {
    if (part.type === 'string_content') url += part.text.replace(/([{}])\1/g, '$1');
    if (part.type === 'interpolation') {
      // Braces inside the expression (`{d['}']}`) would end the span early.
      const expression = (part.childForFieldName('expression')?.text ?? '').replace(/[{}]/g, '');
      url += `\${${expression || '_'}}`;
    }
  }
  return url;
}

// Pre-scan: collect local string assignments (uri = "api/v1/endpoint/")
function buildLocalStringMap(tree: Parser.Tree): Map<string, string> {
  const map = new Map<string, string>();
  for (const match of runCompiledPatterns(LOCAL_STRING_ASSIGNMENTS, tree)) {
    const varNode = match.captures.var_name;
    const valNode = match.captures.var_value;
    if (!varNode || !valNode) continue;
    const val = pythonUrlLiteral(valNode);
    if (val === null) continue;
    map.set(varNode.text, val);
  }
  return map;
}

/** Modules with an HTTP client, and the names in them that create one. */
const HTTP_CLIENT_FACTORIES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['httpx', new Set(['AsyncClient', 'Client'])],
  ['requests', new Set(['Session', 'session'])],
  ['aiohttp', new Set(['ClientSession'])],
]);

// ─── Consumer: HTTP client assignments (see HTTP_CLIENT_FACTORIES) ───
// Module-scope clients are only matched
// at module scope; calls inside functions require a function/class-local tracked
// client to avoid false positives from same-name local variables.
const HTTP_CLIENT_MODULE_IMPORT_PATTERNS = compilePatterns({
  name: 'python-http-client-module-imports',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (import_statement
          name: (aliased_import
            name: (dotted_name (identifier) @module)
            alias: (identifier) @alias))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

const HTTP_CLIENT_IMPORT_PATTERNS = compilePatterns({
  name: 'python-http-client-imports',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (import_from_statement
          module_name: (dotted_name (identifier) @module)
          name: (dotted_name (identifier) @client_class))
      `,
    },
    {
      meta: {},
      query: `
        (import_from_statement
          module_name: (dotted_name (identifier) @module)
          name: (aliased_import
            name: (dotted_name (identifier) @client_class)
            alias: (identifier) @alias))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

const HTTP_CLIENT_ASSIGN_PATTERNS = compilePatterns({
  name: 'python-http-client-assign',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (assignment
          left: (_) @client
          right: (call
            function: (attribute
              object: (identifier) @module
              attribute: (identifier) @client_class)))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

const HTTP_CLIENT_DIRECT_ASSIGN_PATTERNS = compilePatterns({
  name: 'python-http-client-direct-assign',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (assignment
          left: (_) @client
          right: (call
            function: (identifier) @client_class))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// ─── Consumer: (async) with httpx.AsyncClient() as client ────────────
const HTTP_CLIENT_WITH_ALIAS_PATTERNS = compilePatterns({
  name: 'python-http-client-with-alias',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (as_pattern
          (call
            function: (attribute
              object: (identifier) @module
              attribute: (identifier) @client_class))
          (as_pattern_target (identifier) @client))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

const HTTP_CLIENT_DIRECT_WITH_ALIAS_PATTERNS = compilePatterns({
  name: 'python-http-client-direct-with-alias',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (as_pattern
          (call
            function: (identifier) @client_class)
          (as_pattern_target (identifier) @client))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

function getScopeKey(node: Parser.SyntaxNode | null, preferClass = false): string {
  if (preferClass) {
    let current: Parser.SyntaxNode | null = node;
    while (current) {
      if (current.type === 'class_definition') {
        return `class:${current.startIndex}:${current.endIndex}`;
      }
      current = current.parent;
    }
  }

  let current: Parser.SyntaxNode | null = node;
  while (current) {
    if (current.type === 'function_definition') {
      return `function:${current.startIndex}:${current.endIndex}`;
    }
    current = current.parent;
  }

  return 'module';
}

function trackedClientScopeKey(clientNode: Parser.SyntaxNode): string {
  return getScopeKey(clientNode.parent, clientNode.text.includes('.'));
}

function callScopeKeys(clientNode: Parser.SyntaxNode): string[] {
  return [getScopeKey(clientNode.parent, clientNode.text.includes('.'))];
}

// Returns the scope key that a rebind of an imported alias would shadow under
// Python LEGB rules, or `null` when the rebind does not shadow anything that
// could produce a false-positive consumer detection.
//   - Rebind inside a function/method → that function's scope.
//   - Rebind at module top level → 'module' (shadows the whole file).
//   - Rebind in a class body without an enclosing function → null. Python
//     class attributes do not shadow bare-name lookups inside methods (methods
//     see the module binding, not the class attribute), so we must not poison
//     them.
function shadowScopeKey(node: Parser.SyntaxNode | null): string | null {
  let current = node;
  let passedThroughClass = false;
  while (current) {
    if (current.type === 'function_definition') {
      // Reuse getScopeKey's key format so the two helpers cannot drift apart.
      return getScopeKey(current);
    }
    if (current.type === 'class_definition') {
      passedThroughClass = true;
    }
    current = current.parent;
  }
  return passedThroughClass ? null : 'module';
}

/** Local names of the client modules, and of their imported factories, with the module of each. */
function collectHttpClientImportAliases(tree: Parser.Tree): {
  moduleAliases: Map<string, string>;
  factoryAliases: Map<string, string>;
} {
  const moduleAliases = new Map([...HTTP_CLIENT_FACTORIES.keys()].map((name) => [name, name]));
  const factoryAliases = new Map<string, string>();

  // The @module capture is a single identifier inside a `dotted_name`, so for
  // `import package.httpx as hx` the pattern would match the inner `httpx`
  // segment. Check the full `dotted_name` text via `parent` to anchor the match.
  for (const match of runCompiledPatterns(HTTP_CLIENT_MODULE_IMPORT_PATTERNS, tree)) {
    const moduleName = match.captures.module?.parent?.text ?? '';
    const aliasNode = match.captures.alias;
    if (HTTP_CLIENT_FACTORIES.has(moduleName) && aliasNode) {
      moduleAliases.set(aliasNode.text, moduleName);
    }
  }

  for (const match of runCompiledPatterns(HTTP_CLIENT_IMPORT_PATTERNS, tree)) {
    const moduleName = match.captures.module?.parent?.text ?? '';
    const classNode = match.captures.client_class;
    if (!classNode || !HTTP_CLIENT_FACTORIES.get(moduleName)?.has(classNode.text)) continue;
    factoryAliases.set(match.captures.alias?.text ?? classNode.text, moduleName);
  }

  return { moduleAliases, factoryAliases };
}

// Tracks local rebindings (`AsyncClient = ...`, `hx = ...`) that shadow an
// imported alias. We treat the whole enclosing scope (module, class, or
// function) as shadowed for that alias name, so subsequent constructions in
// that scope are not falsely detected as HTTP consumers. Covers bare-identifier
// targets and the common tuple / list destructuring shapes.
const ALIAS_SHADOW_PATTERNS = compilePatterns({
  name: 'python-http-client-alias-shadow',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `(assignment left: (identifier) @name)`,
    },
    {
      meta: {},
      query: `(assignment left: (pattern_list (identifier) @name))`,
    },
    {
      meta: {},
      query: `(assignment left: (tuple_pattern (identifier) @name))`,
    },
    {
      meta: {},
      query: `(assignment left: (list_pattern (identifier) @name))`,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

function collectAliasShadowScopes(
  tree: Parser.Tree,
  aliases: ReadonlySet<string>,
): Map<string, Set<string>> {
  const shadowed = new Map<string, Set<string>>();
  if (aliases.size === 0) return shadowed;

  for (const match of runCompiledPatterns(ALIAS_SHADOW_PATTERNS, tree)) {
    const nameNode = match.captures.name;
    if (!nameNode || !aliases.has(nameNode.text)) continue;
    const scopeKey = shadowScopeKey(nameNode.parent);
    if (scopeKey === null) continue;
    const set = shadowed.get(nameNode.text) ?? new Set<string>();
    set.add(scopeKey);
    shadowed.set(nameNode.text, set);
  }

  return shadowed;
}

function isAliasShadowed(
  shadowed: Map<string, Set<string>>,
  aliasName: string,
  node: Parser.SyntaxNode,
): boolean {
  const scopes = shadowed.get(aliasName);
  if (!scopes || scopes.size === 0) return false;
  let current: Parser.SyntaxNode | null = node.parent;
  while (current) {
    if (current.type === 'function_definition') {
      // Reuse getScopeKey's key format so the two helpers cannot drift apart.
      if (scopes.has(getScopeKey(current))) return true;
    }
    current = current.parent;
  }
  // A module-level rebind shadows the alias for the entire file.
  return scopes.has('module');
}

/** The module of each HTTP client, by the client's text and its scope. */
function collectHttpClients(tree: Parser.Tree): Map<string, Map<string, string>> {
  const clients = new Map<string, Map<string, string>>();
  const { moduleAliases, factoryAliases } = collectHttpClientImportAliases(tree);
  // Module aliases (`hx`) and factory aliases (`AsyncClient`,
  // `HttpxAsyncClient`) share disjoint name spaces, so one shadow map keyed by
  // alias name serves both lookups and we only walk the tree for rebinds once.
  const shadowed = collectAliasShadowScopes(
    tree,
    new Set([...moduleAliases.keys(), ...factoryAliases.keys()]),
  );

  const addClient = (clientNode: Parser.SyntaxNode | undefined, moduleName: string) => {
    if (!clientNode) return;
    const scopeKey = trackedClientScopeKey(clientNode);
    const clientText = clientNode.text;
    const scopes = clients.get(clientText) ?? new Map<string, string>();
    scopes.set(scopeKey, moduleName);
    clients.set(clientText, scopes);
  };

  for (const match of runCompiledPatterns(HTTP_CLIENT_ASSIGN_PATTERNS, tree)) {
    const moduleNode = match.captures.module;
    const classNode = match.captures.client_class;
    if (!moduleNode || !classNode) continue;
    const moduleName = moduleAliases.get(moduleNode.text);
    if (!moduleName || !HTTP_CLIENT_FACTORIES.get(moduleName)?.has(classNode.text)) continue;
    if (isAliasShadowed(shadowed, moduleNode.text, moduleNode)) continue;
    addClient(match.captures.client, moduleName);
  }

  for (const match of runCompiledPatterns(HTTP_CLIENT_DIRECT_ASSIGN_PATTERNS, tree)) {
    const classNode = match.captures.client_class;
    const moduleName = classNode && factoryAliases.get(classNode.text);
    if (!moduleName) continue;
    if (isAliasShadowed(shadowed, classNode.text, classNode)) continue;
    addClient(match.captures.client, moduleName);
  }

  for (const match of runCompiledPatterns(HTTP_CLIENT_WITH_ALIAS_PATTERNS, tree)) {
    const moduleNode = match.captures.module;
    const classNode = match.captures.client_class;
    if (!moduleNode || !classNode) continue;
    const moduleName = moduleAliases.get(moduleNode.text);
    if (!moduleName || !HTTP_CLIENT_FACTORIES.get(moduleName)?.has(classNode.text)) continue;
    if (isAliasShadowed(shadowed, moduleNode.text, moduleNode)) continue;
    addClient(match.captures.client, moduleName);
  }

  for (const match of runCompiledPatterns(HTTP_CLIENT_DIRECT_WITH_ALIAS_PATTERNS, tree)) {
    const classNode = match.captures.client_class;
    const moduleName = classNode && factoryAliases.get(classNode.text);
    if (!moduleName) continue;
    if (isAliasShadowed(shadowed, classNode.text, classNode)) continue;
    addClient(match.captures.client, moduleName);
  }

  return clients;
}

/** The module of the HTTP client that a call is made on, if it is one. */
function trackedHttpClientModule(
  clients: Map<string, Map<string, string>>,
  clientNode: Parser.SyntaxNode,
): string | undefined {
  const scopes = clients.get(clientNode.text);
  return callScopeKeys(clientNode)
    .map((scopeKey) => scopes?.get(scopeKey))
    .find((moduleName) => moduleName !== undefined);
}

// ─── Consumer: HTTP client .get/.post/...("url") ────────────────────
const HTTP_CLIENT_VERB_PATTERNS = compilePatterns({
  name: 'python-http-client-verb',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (call
          function: (attribute
            object: (_) @client
            attribute: (identifier) @method (#match? @method "^(get|post|put|delete|patch)$"))
          arguments: (argument_list . (string) @path))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// ─── Consumer: HTTP client .request("METHOD", "url") ───────────────
const HTTP_CLIENT_GENERIC_PATTERNS = compilePatterns({
  name: 'python-http-client-generic',
  language: Python,
  patterns: [
    {
      meta: {},
      query: `
        (call
          function: (attribute
            object: (_) @client
            attribute: (identifier) @method (#eq? @method "request"))
          arguments: (argument_list . (string) @http_method (string) @path))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// ─── prepareRepo: build router-module → prefix list map ─────────────
//
// FastAPI splits route declarations across files: handler decorators
// live in `api/<feature>.py` while `app.include_router(<x>.router,
// prefix='/ai')` lives in `main.py`. A per-file plugin scan therefore
// can't see the prefix that ought to be applied. We resolve this by
// running a one-shot pre-pass over the repo: for every file that
// hosts an `app.include_router(...)` we record the module the router
// came from (either via `module.router` attribute access, or via a
// local name resolved through a `from <module> import router` import)
// together with the prefix string. At scan time the python plugin
// looks up the current file's module key in this map and joins each
// prefix with each `@router.<verb>` decorator's path.
//
// Multiple prefixes for the same module are kept and emitted as
// separate detections — this matches FastAPI's behaviour when one
// router is mounted under several prefixes.
//
// Module keying is two-tiered to avoid prefix bleed between same-named
// files in different packages (e.g. `api/users.py` vs `admin/users.py`):
//   • short key — file basename without `.py`           (`users`)
//   • long  key — `<parent-dir>/<basename>`             (`api/users`)
// Import-resolved mounts use exact file paths, including package
// `__init__.py` routers and nested child includes. Long/short keys remain
// fallback-only for unresolved imports.
interface PythonRepoContext {
  /** Exact source-file paths for import-resolved direct and nested router mounts. */
  prefixesByFile: Map<string, Set<string>>;
  /** `<parent>/<stem>` → set of prefixes (precise, package-aware) */
  prefixesByLongKey: Map<string, Set<string>>;
  /** stem only → set of prefixes (basename fallback, may collide) */
  prefixesByShortKey: Map<string, Set<string>>;
  /**
   * File-path-keyed module string constants (#2391), for resolving non-literal
   * `@router`/`@app` decorator paths. Empty when the repo has no composed-constant
   * route (cost gate). Keyed identically to the ingestion aggregate so provider
   * contracts and graph Route nodes resolve the same paths (R4 parity).
   */
  constantsByFile: Map<string, ModuleConstants>;
}

/** Strip `.py` and return the bare basename (e.g. `api/users.py` → `users`). */
function fileShortKey(rel: string): string {
  const normalized = rel.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  const file = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  return file.endsWith('.py') ? file.slice(0, -3) : file;
}

/**
 * Long key for a `.py` file: parent directory + stem, joined with `/`.
 * Files at the repo root return the empty string (no parent), in which
 * case callers should fall back to the short key.
 */
function fileLongKey(rel: string): string {
  const normalized = rel.replace(/\\/g, '/');
  const noExt = normalized.endsWith('.py') ? normalized.slice(0, -3) : normalized;
  const lastSlash = noExt.lastIndexOf('/');
  if (lastSlash < 0) return '';
  const beforeLast = noExt.slice(0, lastSlash);
  const stem = noExt.slice(lastSlash + 1);
  const prevSlash = beforeLast.lastIndexOf('/');
  const parent = prevSlash >= 0 ? beforeLast.slice(prevSlash + 1) : beforeLast;
  return `${parent}/${stem}`;
}

/** Last `.`-separated segment of a (possibly relative) module path. */
function lastSegmentOfDotted(text: string): string {
  const stripped = text.replace(/^\.+/, '');
  if (!stripped) return '';
  const dot = stripped.lastIndexOf('.');
  return dot >= 0 ? stripped.slice(dot + 1) : stripped;
}

/**
 * Last two `.`-separated segments of a (possibly relative) module path
 * joined with `/`, e.g. `api.users` → `api/users`. Single-segment paths
 * and pure-dot inputs return the empty string; callers should fall back
 * to the short key in that case.
 */
function lastTwoSegmentsAsLongKey(text: string): string {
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

function recordPrefix(target: Map<string, Set<string>>, key: string, prefix: string): void {
  const set = target.get(key) ?? new Set<string>();
  set.add(prefix);
  target.set(key, set);
}

// Cheap cost-gate pre-filter: a `@router`/`@app.<verb>(` call whose first
// argument is non-literal — either it STARTS with an identifier (a bare constant
// or the head of `CONST + "/x"`), or it is a string-literal-LEADING concat
// (`"/api" + SUFFIX`) detected by a `+` before the decorator's closing paren
// (#2393). `[^)]*` spans the whole argument, including a Black-formatted concat
// that wraps across lines, but stays bounded by the decorator's own `)`. Gating
// the literal-leading case on the `+` (not merely a leading quote) keeps a plain
// string route `@router.get("/x")` OFF the gate, so a literal-only repo pays no
// parse pass. Deliberately loose — a false positive only costs a parse; a false
// negative would silently drop the feature.
const NONLITERAL_ROUTE_DECORATOR_RE =
  /@\s*(?:app|router)\s*\.\s*(?:get|post|put|delete|patch)\s*\(\s*(?:[A-Za-z_]|["'][^)]*\+)/;

interface LocalImport {
  moduleShort: string;
  moduleLong: string;
}

function resolveRouterIncludes(files: string[], pyContents: Map<string, string>) {
  const routerIncludes: ExtractedRouterInclude[] = [];
  const routerImports: ExtractedRouterImport[] = [];
  const routerModuleAliases: ExtractedRouterModuleAlias[] = [];
  const routerConstructorPrefixes: ExtractedRouterConstructorPrefix[] = [];

  for (const [rel, src] of pyContents) {
    if (src.includes('include_router')) {
      extractFastAPIRouterBindings(
        rel,
        src,
        routerIncludes,
        routerImports,
        routerModuleAliases,
        routerConstructorPrefixes,
      );
    }
  }
  // Resolve against every repo path, empty files included, so module
  // ambiguity matches ingestion (which passes all scanned paths).
  const { prefixesByFile, resolvedIncludes } = resolveFastAPIRouterPrefixes(
    files,
    routerIncludes,
    routerImports,
    routerModuleAliases,
    routerConstructorPrefixes,
  );
  const resolvedIncludeKeys = new Set(
    [...resolvedIncludes].map((inc) => JSON.stringify([inc.filePath, inc.routerExpr, inc.prefix])),
  );

  return { prefixesByFile, resolvedIncludeKeys };
}

function routerImportsIn(tree: Parser.Tree): Map<string, LocalImport> {
  // Local name → (short, long) map for the current file, populated
  // from `from <module> import router [as <alias>]` statements. The
  // alias (or 'router' when there is no alias) is the local name
  // we'll later see passed to `<host>.include_router`.
  const localNameToModule = new Map<string, LocalImport>();
  for (const m of runCompiledPatterns(FROM_IMPORT_ROUTER_PATTERNS, tree)) {
    const moduleNode = m.captures.module;
    const aliasNode = m.captures.alias;
    const importedNode = m.captures.imported;
    if (!moduleNode || !importedNode) continue;
    const localName = aliasNode?.text ?? importedNode.text;
    const moduleShort = lastSegmentOfDotted(moduleNode.text);
    if (!moduleShort) continue;
    const moduleLong = lastTwoSegmentsAsLongKey(moduleNode.text);
    localNameToModule.set(localName, { moduleShort, moduleLong });
  }
  return localNameToModule;
}

function moduleAliasesIn(tree: Parser.Tree): Map<string, string> {
  // Module-alias map: name imported from a multi-segment package →
  // long key. Lets Shape A look up the precise file for `<name>.router`
  // even when `<name>` collides with another package's basename.
  const localNameToModuleAlias = new Map<string, string>();
  for (const m of runCompiledPatterns(FROM_IMPORT_MODULE_PATTERNS, tree)) {
    const moduleNode = m.captures.module;
    const importedNode = m.captures.imported;
    const aliasNode = m.captures.alias;
    if (!moduleNode || !importedNode) continue;
    // Skip the `router` shape — already handled by FROM_IMPORT_ROUTER_PATTERNS
    // above and stored under its router-aware semantics.
    if (importedNode.text === 'router') continue;
    const moduleLong = lastTwoSegmentsAsLongKey(`${moduleNode.text}.${importedNode.text}`);
    if (!moduleLong) continue;
    const localName = aliasNode?.text ?? importedNode.text;
    localNameToModuleAlias.set(localName, moduleLong);
  }
  return localNameToModuleAlias;
}

interface UnresolvedPrefixes {
  prefixesByLongKey: Map<string, Set<string>>;
  prefixesByShortKey: Map<string, Set<string>>;
  resolvedIncludeKeys: Set<string>;
}

function recordUnresolvedMount(
  target: UnresolvedPrefixes,
  rel: string,
  expression: string,
  prefixNode: Parser.SyntaxNode,
  moduleShort: string,
  moduleLong?: string,
): void {
  const prefix = unquoteLiteral(prefixNode.text);
  if (prefix === null || target.resolvedIncludeKeys.has(JSON.stringify([rel, expression, prefix])))
    return;
  if (moduleLong) recordPrefix(target.prefixesByLongKey, moduleLong, prefix);
  else recordPrefix(target.prefixesByShortKey, moduleShort, prefix);
}

function collectRouterMounts(tree: Parser.Tree, rel: string, target: UnresolvedPrefixes): void {
  const imports = routerImportsIn(tree);
  const aliases = moduleAliasesIn(tree);
  // A qualified router uses the module alias, then the router-aware import, then its basename.
  for (const { captures } of runCompiledPatterns(INCLUDE_ROUTER_ATTR_PATTERNS, tree)) {
    const name = captures.router_module?.text;
    if (name === undefined || !captures.prefix) continue;
    const longKey = aliases.get(name) ?? imports.get(name)?.moduleLong;
    recordUnresolvedMount(target, rel, `${name}.router`, captures.prefix, name, longKey);
  }
  // A bare router needs a binding from a router import.
  for (const { captures } of runCompiledPatterns(INCLUDE_ROUTER_NAME_PATTERNS, tree)) {
    const name = captures.router_name?.text;
    if (name === undefined || !captures.prefix) continue;
    const binding = imports.get(name);
    if (binding)
      recordUnresolvedMount(
        target,
        rel,
        name,
        captures.prefix,
        binding.moduleShort,
        binding.moduleLong,
      );
  }
}

async function buildPythonRepoContext(
  files: string[],
  parser: Parser,
  readFile: (rel: string) => string | null,
  parseSource: (parser: Parser, src: string) => Parser.Tree | null,
  releaseTrees: () => Promise<void> = createTreeReleaser(),
): Promise<PythonRepoContext> {
  const prefixesByLongKey = new Map<string, Set<string>>();
  const prefixesByShortKey = new Map<string, Set<string>>();
  // Single read pass (#2393): slurp every `.py` file's content ONCE. This used to
  // be two passes — the include_router pre-pass below and the #2391 constant cost
  // gate each re-read every `.py` file. The composed-route cost gate is computed
  // in the same pass so a literal-only repo still does exactly one read and zero
  // parses.
  const pyContents = new Map<string, string>();
  let hasComposedRoute = false;
  for (const rel of files) {
    if (!rel.endsWith('.py')) continue;
    const src = readFile(rel);
    if (!src) continue;
    pyContents.set(rel, src);
    if (!hasComposedRoute && NONLITERAL_ROUTE_DECORATOR_RE.test(src)) hasComposedRoute = true;
  }
  const { prefixesByFile, resolvedIncludeKeys } = resolveRouterIncludes(files, pyContents);
  const target = { prefixesByLongKey, prefixesByShortKey, resolvedIncludeKeys };

  // Single PARSE pass (#2391): parse each `.py` at most once and feed BOTH the
  // include_router prefix pre-pass and the composed-constant map below. This used
  // to be two loops, so an include_router file in a composed repo was parsed
  // twice. A file that needs neither pass is not parsed at all (cost gates intact).
  //
  // Cross-file pre-pass: only `include_router` sites need it — they bind a prefix
  // declared in one file to a router defined in another. Same-file
  // `APIRouter(prefix=...)` is resolved in scan() from the file's own tree.
  const constantsByFile = new Map<string, ModuleConstants>();
  await inSeries(pyContents, async ([rel, src]) => {
    const needsRouter = src.includes('include_router');
    if (!needsRouter && !hasComposedRoute) return;
    // Lets the previous iterations' dropped trees be freed.
    await releaseTrees();
    parser.setLanguage(Python);
    const tree = parseSource(parser, src);
    if (!tree) return;

    if (needsRouter) collectRouterMounts(tree, rel, target);

    // #2391: build the repo-wide constant map for resolving non-literal decorator
    // paths (KTD6 cost gate: only when `hasComposedRoute`). Parse EVERY `.py` so
    // the resolvable set matches the ingestion aggregate (R4 parity) — a narrower
    // set would return null where ingestion resolves.
    if (hasComposedRoute) {
      const mc = getProviderForFile(rel)?.extractModuleConstants?.(tree);
      if (!mc) return;
      if (mc.literals.size > 0 || mc.exprs.size > 0 || mc.imports.size > 0) {
        constantsByFile.set(rel, mc);
      }
    }
  });

  // The context outlives every file; the clone copies the prefixes, keys and
  // constants sliced from their sources, so they do not keep the sources alive.
  return structuredClone({
    prefixesByFile,
    prefixesByLongKey,
    prefixesByShortKey,
    constantsByFile,
  });
}

function joinPrefix(prefix: string, route: string): string {
  // Delegate to the shared route-path normalizer so the group contract and the
  // ingestion Route node join prefixes identically — one helper, no
  // trailing-slash drift on empty routes (`APIRouter(prefix="/x")` + `@get("")`).
  return normalizeExtractedRoutePath(route, prefix);
}
export const PYTHON_HTTP_PLUGIN: HttpLanguagePlugin = {
  name: 'python-http',
  language: Python,
  // routeCoverage intentionally LEFT at the default 'partial' (#2138 Part 2).
  // 'complete' is now an active data-loss risk rather than a no-op: FastAPI and
  // Flask decorator routes do carry a handlerName (Python's
  // `decoratorRouteHandlerName` hook reads the `decorated_definition`), so their
  // files can resolve every handlerSymbolId and become parse-skip candidates.
  // The flag asserts more than that — it asserts ingestion emits a Route node
  // for EVERY provider route this scan() finds, and it does not: Flask's
  // imperative `add_url_rule('/p', view_func=handler)` registration below has no
  // ingestion counterpart, so skipping a file that mixes it with resolved
  // decorator routes would drop those providers. `hasConsumerSignals` is kept
  // (and is a true superset of scan()'s consumer shapes) so the consumer half of
  // the precondition already holds once provider parity is closed.
  // Consumer signals scan() can detect: `requests.<verb>`/`requests.request`,
  // `httpx` (sync/async client), the `uri=`/`url=` keyword/variable wrapper
  // calls, plus aiohttp/urllib. Conservative — over-matching only costs a parse.
  hasConsumerSignals(content) {
    return /\brequests\s*\.|\bhttpx\b|\baiohttp\b|\burllib\b|\burlopen\b|\buri\s*=|\burl\s*=/.test(
      content,
    );
  },
  prepareRepo({ files, parser, readFile, parseSource, releaseTrees }): Promise<RepoContext> {
    return buildPythonRepoContext(files, parser, readFile, parseSource, releaseTrees);
  },
  scan(tree, repoContext, fileRel) {
    const out: HttpDetection[] = [];
    const httpClients = collectHttpClients(tree);
    const ctx = repoContext as PythonRepoContext | undefined;
    // Local-binding → { declared name, module } for the file's `from … import …`
    // statements, so an imperatively-registered handler (Flask `view_func`) that
    // is an imported (possibly aliased) symbol resolves to its real definition.
    const importMap = buildPythonImportMap(tree);

    // Use the same captured path and module constant grammar as ingestion.
    const resolveExprArg = (argNode: Parser.SyntaxNode): string | null => {
      if (!fileRel) {
        // Standalone scans without a filename can only unquote simple strings.
        if (
          argNode.type !== 'string' ||
          argNode.namedChildren.some((n) => n.type === 'interpolation')
        )
          return null;
        return unquoteLiteral(argNode.text);
      }
      const decorator = argNode.closest('decorator');
      if (!decorator) return null;
      const path = getProviderForFile(fileRel)?.decoratorRoutePath?.(decorator, argNode);
      if (!path) return null;
      if (!path.routePathOperands) return path.routePath;
      const cbf = ctx?.constantsByFile;
      // Build an operand list and fold via `resolveOperands` — the SAME entry the
      // ingestion side uses (parse-impl folds `routePathOperands`). Using the
      // by-name `resolveConstant` here would enter `foldName` one depth shallower,
      // so at the MAX_RESOLVE_DEPTH boundary the group would resolve a chain
      // ingestion drops, breaking R4 parity (#2393).
      return cbf ? resolveOperands(fileRel, path.routePathOperands, cbf) : null;
    };
    const emitAppProvider = (httpMethod: string, pathVal: string, line: number): void => {
      out.push({
        role: 'provider',
        framework: 'fastapi',
        method: httpMethod,
        path: pathVal,
        name: null,
        // The decorated handler has no captured name → resolve by line-span
        // containment. Best-effort fallback: FastAPI routes are graph-backed
        // (ingestion decorator routes) and the function span starts at `def`
        // (decorators excluded), so this lands the single-decorator case and
        // degrades to file-level for multi-decorator stacks.
        line,
        confidence: 0.8,
      });
    };

    // Providers: FastAPI @app.<verb>("/path") — already absolute path.
    for (const match of runCompiledPatterns(FASTAPI_APP_PATTERNS, tree)) {
      const methodNode = match.captures.method;
      const pathNode = match.captures.path;
      if (!methodNode || !pathNode) continue;
      const httpMethod = FASTAPI_VERBS[methodNode.text];
      if (!httpMethod) continue;
      const path = resolveExprArg(pathNode);
      if (path === null) continue;
      emitAppProvider(httpMethod, path, pathNode.startPosition.row + 1);
    }
    // Providers: FastAPI @app.<verb>(CONST | A + "/x") — resolved composed path.
    for (const match of runCompiledPatterns(FASTAPI_APP_EXPR_PATTERNS, tree)) {
      const methodNode = match.captures.method;
      const pathNode = match.captures.path;
      if (!methodNode || !pathNode) continue;
      const httpMethod = FASTAPI_VERBS[methodNode.text];
      if (!httpMethod) continue;
      const resolved = resolveExprArg(pathNode);
      if (resolved === null) continue; // skip floor
      emitAppProvider(httpMethod, resolved, pathNode.startPosition.row + 1);
    }

    // Django providers come from the graph Route nodes (includes composed by
    // the ingestion route extractor), not a per-file source scan — see the note
    // at the top of this file.

    // Same-file `router = APIRouter(prefix="/x")` (router-only). Read from this
    // file's own tree, so there is no cross-file map and no prefix bleed across
    // same-stem files; it stacks under any include_router(prefix=...) below.
    let constructorPrefix: string | undefined;
    for (const m of runCompiledPatterns(API_ROUTER_PREFIX_PATTERNS, tree)) {
      const prefixNode = m.captures.prefix;
      if (!prefixNode) continue;
      const p = unquoteLiteral(prefixNode.text);
      if (p === null) continue;
      constructorPrefix = p;
    }

    // Providers: FastAPI @router.<verb>("/path") — must be joined
    // with the prefix(es) declared at the include_router site. When
    // no prefix is found we still emit the unprefixed path so this
    // change is strictly additive vs. the prior @app-only behaviour;
    // when the same router is mounted under multiple prefixes we emit
    // one detection per prefix.
    // Join a `@router.<verb>` path with the include_router / APIRouter prefix(es)
    // that apply to this file and emit one provider detection per prefix. Shared
    // by the literal and the #2391 non-literal (resolved) router loops so both
    // stack prefixes identically.
    const emitRouterProvider = (httpMethod: string, rawPath: string, line: number): void => {
      // Exact file matches plus the legacy long/short fallback. This mirrors
      // ingestion so graph Route nodes and contracts agree on mounted paths.
      const longKey = fileRel ? fileLongKey(fileRel) : '';
      const longPrefixes = longKey ? ctx?.prefixesByLongKey.get(longKey) : undefined;
      const shortKey = fileRel ? fileShortKey(fileRel) : '';
      const shortPrefixes =
        longPrefixes || !shortKey ? undefined : ctx?.prefixesByShortKey.get(shortKey);
      const prefixSet = mergeMountPrefixes(
        fileRel ? ctx?.prefixesByFile.get(fileRel.replace(/\\/g, '/')) : undefined,
        longPrefixes ?? shortPrefixes,
      );
      // Stack the same-file APIRouter(prefix=...) under any cross-file
      // include_router prefix.
      const localPath = constructorPrefix ? joinPrefix(constructorPrefix, rawPath) : rawPath;
      const paths =
        prefixSet && prefixSet.size > 0
          ? [...prefixSet].map((p) => joinPrefix(p, localPath))
          : [localPath];

      for (const p of paths) {
        out.push({
          role: 'provider',
          framework: 'fastapi',
          method: httpMethod,
          path: p,
          name: null,
          // Best-effort containment fallback — see the @app provider note above.
          line,
          confidence: 0.8,
        });
      }
    };

    for (const match of runCompiledPatterns(FASTAPI_ROUTER_PATTERNS, tree)) {
      const methodNode = match.captures.method;
      const pathNode = match.captures.path;
      if (!methodNode || !pathNode) continue;
      const httpMethod = FASTAPI_VERBS[methodNode.text];
      if (!httpMethod) continue;
      const rawPath = resolveExprArg(pathNode);
      if (rawPath === null) continue;
      emitRouterProvider(httpMethod, rawPath, pathNode.startPosition.row + 1);
    }
    // Providers: FastAPI @router.<verb>(CONST | A + "/x") — resolved composed path
    // (#2391). Null resolution → skip, so provider/graph parity holds.
    for (const match of runCompiledPatterns(FASTAPI_ROUTER_EXPR_PATTERNS, tree)) {
      const methodNode = match.captures.method;
      const pathNode = match.captures.path;
      if (!methodNode || !pathNode) continue;
      const httpMethod = FASTAPI_VERBS[methodNode.text];
      if (!httpMethod) continue;
      const resolved = resolveExprArg(pathNode);
      if (resolved === null) continue;
      emitRouterProvider(httpMethod, resolved, pathNode.startPosition.row + 1);
    }

    // Providers: Flask `app.add_url_rule('/path', view_func=handler, methods=[…])`.
    // The handler is a `view_func` identifier, frequently an imported (possibly
    // aliased) view, so resolve it through the file's imports to the declared
    // symbol + its module for import-pinned resolution downstream.
    for (const match of runCompiledPatterns(FLASK_ADD_URL_RULE_PATTERNS, tree)) {
      const pathNode = match.captures.path;
      const handlerNode = match.captures.handler;
      const callNode = match.captures.call;
      if (!pathNode || !handlerNode || !callNode) continue;
      const path = unquoteLiteral(pathNode.text);
      if (path === null) continue;
      const imported = importMap.get(handlerNode.text);
      for (const method of extractFlaskMethods(callNode)) {
        out.push({
          role: 'provider',
          framework: 'flask',
          method,
          path,
          name: imported ? imported.name : handlerNode.text,
          handlerImport: imported,
          line: (imported ? pathNode : handlerNode).startPosition.row + 1,
          confidence: 0.8,
        });
      }
    }

    // Consumers: requests.<verb>
    for (const match of runCompiledPatterns(REQUESTS_VERB_PATTERNS, tree)) {
      const methodNode = match.captures.method;
      const pathNode = match.captures.path;
      if (!methodNode || !pathNode) continue;
      const path = pythonUrlLiteral(pathNode);
      if (path === null) continue;
      out.push({
        role: 'consumer',
        framework: 'python-requests',
        method: methodNode.text.toUpperCase(),
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    // Consumers: requests.<verb>(url="literal") keyword
    for (const match of runCompiledPatterns(REQUESTS_KEYWORD_URL_PATTERNS, tree)) {
      const methodNode = match.captures.method;
      const pathNode = match.captures.path;
      if (!methodNode || !pathNode) continue;
      const path = pythonUrlLiteral(pathNode);
      if (path === null) continue;
      out.push({
        role: 'consumer',
        framework: 'python-requests',
        method: methodNode.text.toUpperCase(),
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    // Consumers: requests.request("METHOD", "url")
    for (const match of runCompiledPatterns(REQUESTS_GENERIC_PATTERNS, tree)) {
      const methodNode = match.captures.http_method;
      const pathNode = match.captures.path;
      if (!methodNode || !pathNode) continue;
      const methodRaw = unquoteLiteral(methodNode.text);
      const path = pythonUrlLiteral(pathNode);
      if (methodRaw === null || path === null) continue;
      out.push({
        role: 'consumer',
        framework: 'python-requests',
        method: methodRaw.toUpperCase(),
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    // Consumers: <HTTP client>.<verb>("url")
    for (const match of runCompiledPatterns(HTTP_CLIENT_VERB_PATTERNS, tree)) {
      const clientNode = match.captures.client;
      const methodNode = match.captures.method;
      const pathNode = match.captures.path;
      if (!clientNode || !methodNode || !pathNode) continue;
      const clientModule = trackedHttpClientModule(httpClients, clientNode);
      if (!clientModule) continue;
      const path = pythonUrlLiteral(pathNode);
      if (path === null) continue;
      out.push({
        role: 'consumer',
        framework: `python-${clientModule}`,
        method: methodNode.text.toUpperCase(),
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    // Consumers: <HTTP client>.request("METHOD", "url")
    for (const match of runCompiledPatterns(HTTP_CLIENT_GENERIC_PATTERNS, tree)) {
      const clientNode = match.captures.client;
      const methodNode = match.captures.http_method;
      const pathNode = match.captures.path;
      if (!clientNode || !methodNode || !pathNode) continue;
      const clientModule = trackedHttpClientModule(httpClients, clientNode);
      if (!clientModule) continue;
      const methodRaw = unquoteLiteral(methodNode.text);
      const path = pythonUrlLiteral(pathNode);
      if (methodRaw === null || path === null) continue;
      out.push({
        role: 'consumer',
        framework: `python-${clientModule}`,
        method: methodRaw.toUpperCase(),
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    // Consumers: wrapper classes with uri= or url= keyword argument
    //   obj.fetch(uri="api/v1/camera/info/")
    //   obj.post(url="api/v1/config/update/")
    const seenUriDetections = new Set<string>(); // node byte ranges, to avoid duplicates
    for (const match of runCompiledPatterns(WRAPPER_URI_PATTERNS, tree)) {
      const methodNode = match.captures.method;
      const pathNode = match.captures.path;
      if (!methodNode || !pathNode) continue;
      const path = pythonUrlLiteral(pathNode);
      if (path === null) continue;

      // Deduplicate: the two pattern branches can match the same call. Key on
      // node byte offsets, not line arithmetic (lineNum*1000+row can collide in
      // files over 1000 lines, and miss a real dup when a node straddles a line).
      const dedupKey = `${pathNode.startIndex}:${methodNode.startIndex}`;
      if (seenUriDetections.has(dedupKey)) continue;
      seenUriDetections.add(dedupKey);

      const methodName = methodNode.text.toLowerCase();
      // Map wrapper method name to HTTP verb (fetch, request → GET)
      const httpMethod = WRAPPER_METHOD_TO_HTTP[methodName] ?? 'GET';

      out.push({
        role: 'consumer',
        framework: 'python-http-wrapper',
        method: httpMethod,
        path,
        name: null,
        line: methodNode.startPosition.row + 1,
        confidence: 0.65,
      });
    }

    // Variable propagation: uri = "api/v1/endpoint/"; obj.fetch(uri=uri)
    // Many repos assign URL paths to local vars then pass as keyword args.
    const localStrings = buildLocalStringMap(tree);
    const seenVarDetections = new Set<string>();
    for (const match of runCompiledPatterns(WRAPPER_URI_VAR_PATTERNS, tree)) {
      const methodNode = match.captures.method;
      const pathVarNode = match.captures.path_var;
      if (!methodNode || !pathVarNode) continue;
      const dedupKey = `${pathVarNode.startPosition.row}:${methodNode.startPosition.row}`;
      if (seenVarDetections.has(dedupKey)) continue;
      seenVarDetections.add(dedupKey);
      const resolved = localStrings.get(pathVarNode.text);
      if (!resolved) continue;
      // A root url is skipped, including one behind a stripped host binding.
      if (normalizeConsumerPath(resolved.replace(/^(?:\$\{[^}]*\})+/, '')) === '/') continue;
      const httpMethod = WRAPPER_METHOD_TO_HTTP[methodNode.text.toLowerCase()] ?? 'GET';
      out.push({
        role: 'consumer',
        framework: 'python-http-wrapper',
        method: httpMethod,
        // Raw, like the literal sites: a leading `${…}` binding is stripped by
        // the shared consumer normalizer, which this local one would turn into
        // a `{param}` segment first.
        path: resolved,
        name: null,
        line: methodNode.startPosition.row + 1,
        confidence: 0.6,
      });
    }

    return out;
  },
};

/** Normalize consumer path: strip host, template literals, numeric segments → {param} */
function normalizeConsumerPath(url: string): string {
  let s = url.replace(/\$\{[^}]+\}/g, '{param}').trim();
  if (/^https?:\/\//i.test(s)) {
    try {
      s = new URL(s).pathname;
    } catch {
      s = s.replace(/^https?:\/\/[^/]+/i, '');
    }
  }
  if (!s.startsWith('/')) s = '/' + s;
  const segments = s
    .split('/')
    .filter(Boolean)
    .map((seg) => (/^\d+$/.test(seg) ? '{param}' : seg));
  s = '/' + segments.join('/');
  return s.replace(/\/+$/, '') || '/';
}
