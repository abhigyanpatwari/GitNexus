import type Parser from 'tree-sitter';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../tree-sitter/parser-loader.js';
import { normalizeRouteMethod } from '../../../ingestion/route-extractors/route-path.js';
import { compilePatterns, runCompiledPatterns, type CaptureMap } from '../tree-sitter-scanner.js';
import type { HttpDetection, HttpLanguagePlugin } from './types.js';

/**
 * Swift HTTP plugin (consumers only, #1677).
 *
 * iOS / macOS apps and Swift-on-server clients almost never call
 * `URLSession` directly at each call site; they go through a thin wrapper
 * or Alamofire. This plugin covers the two dominant shapes:
 *
 *   1. Verb-named wrapper methods on a receiver:
 *        client.get("/api/users")
 *        try await api.post(path: "/api/orders", body: data)
 *        Client.delete(url: "\(baseURL)/api/items/\(id)")
 *      The verb is the method name (`get`/`post`/`put`/`patch`/`delete`);
 *      the path is the FIRST argument when unlabeled, or the argument
 *      labeled `path:` / `url:` anywhere in the list.
 *
 *   2. Alamofire-style `request`:
 *        AF.request("https://api.example.com/v1/items", method: .post)
 *      The path is the first argument; the verb comes from `method:`
 *      (`.post`, `HTTPMethod.post`, `"POST"`). No `method:` argument means
 *      GET only on `AF` (Alamofire's default); on any other receiver the
 *      default is the wrapper's own and unknown, so it is `*`. A `method:` the scan cannot read
 *      statically (a variable) yields the wildcard `*`, which the matcher
 *      pairs with a provider of any verb on the same path.
 *
 * String interpolation `\(expr)` becomes a `${expr}` placeholder, the
 * form the orchestrator's consumer-path normalizer already folds into
 * `{param}` (and strips when it is a leading base-URL prefix).
 *
 * Escapes (`\u{75}`, `\"`, `\\`, ...) are decoded to the characters they
 * denote first, so `"/api/\u{75}sers"` is the static path `/api/users`
 * rather than a `{param}`-looking segment.
 *
 * Because `get`/`post`/`request` are common method names, a detection needs
 * two pieces of evidence:
 *   - the receiver's name says HTTP client (`client`, `api`, `http`,
 *     `network`, `session`, Alamofire / `AF`), so `cache.get("/api/users")`
 *     is not mistaken for a request;
 *   - the literal looks like a URL path: it starts with `/` (not `//`),
 *     `http(s)://`, or an interpolated base followed by a single `/`.
 *
 * Out of scope (needs data-flow the source scan does not have):
 *   - `var request = URLRequest(url: ...); request.httpMethod = "POST"`
 *   - bare `URLSession.shared.data(from: URL(string: "...")!)`
 *   - paths held in variables or constants rather than literals.
 *
 * tree-sitter-swift is a vendored grammar; when its native binding is
 * unavailable, or Swift is skipped via `GITNEXUS_SKIP_OPTIONAL_GRAMMARS`,
 * the plugin exports `null` and `index.ts` skips `.swift`.
 *
 * AST shape (tree-sitter-swift):
 *   call_expression
 *     navigation_expression
 *       target: <receiver>
 *       suffix: navigation_suffix  suffix: simple_identifier   ← verb / `request`
 *     call_suffix
 *       value_arguments
 *         value_argument  (name: value_argument_label)?  value: line_string_literal
 */

// Loaded through the shared parser loader, not `requireVendoredGrammar`, so the
// runtime opt-out `GITNEXUS_SKIP_OPTIONAL_GRAMMARS=swift` disables this plugin
// exactly as it disables Swift ingestion. Null when skipped or unavailable.
let Swift: Parser.Language | null = null;
try {
  Swift = getLanguageGrammar(SupportedLanguages.Swift);
} catch {
  Swift = null;
}

// A Map, not an object literal: `obj[fn]` would hit inherited names such as
// `constructor` / `toString` and yield a function instead of a verb.
const VERB_TO_HTTP = new Map([
  ['get', 'GET'],
  ['post', 'POST'],
  ['put', 'PUT'],
  ['patch', 'PATCH'],
  ['delete', 'DELETE'],
]);

const PATH_LABELS = new Set(['path', 'url']);

/** Receivers known to be Alamofire's global session, whose `request` defaults to GET. */
const ALAMOFIRE_RECEIVERS = new Set(['AF', 'Alamofire.AF']);

// ponytail: name heuristic, the source scan has no receiver types. A client
// named off-pattern (`backend.get(...)`) is missed; resolving the receiver's
// declared type through the graph would lift that ceiling.
const HTTP_RECEIVER_RE = /client|api|http|network|session|alamofire|^AF$/i;

/** Swift escapes other than `\u{...}`; a Map so no inherited keys match. */
const SIMPLE_ESCAPES = new Map([
  [String.raw`\0`, '\0'],
  [String.raw`\\`, '\\'],
  [String.raw`\t`, '\t'],
  [String.raw`\n`, '\n'],
  [String.raw`\r`, '\r'],
  [String.raw`\"`, '"'],
  [String.raw`\'`, "'"],
]);

/** The character a `str_escaped_char` denotes, or null if it is not valid Swift. */
function decodeSwiftEscape(text: string): string | null {
  const unicode = /^\\u\{([0-9a-fA-F]{1,8})\}$/.exec(text);
  if (unicode) {
    const codePoint = Number.parseInt(unicode[1], 16);
    return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : null;
  }
  return SIMPLE_ESCAPES.get(text) ?? null;
}

const CALL_PATTERNS = Swift
  ? compilePatterns({
      name: 'swift-http-calls',
      language: Swift,
      patterns: [
        {
          meta: {},
          query: `
            (call_expression
              (navigation_expression
                target: (_) @recv
                suffix: (navigation_suffix suffix: (simple_identifier) @fn))
              (call_suffix (value_arguments) @args)) @call
          `,
        },
      ],
    })
  : null;

/** Label of a `value_argument`, or null when it is positional. */
function argLabel(arg: Parser.SyntaxNode): string | null {
  return arg.childForFieldName('name')?.text ?? null;
}

/**
 * Value of a single-line string literal, with escapes decoded and each
 * `\(expr)` replaced by a `${expr}` placeholder. Null for anything that is
 * not a plain `line_string_literal` (variables, concatenations, multi-line
 * strings) or that holds an invalid escape.
 */
function swiftStringLiteral(node: Parser.SyntaxNode | null | undefined): string | null {
  if (node?.type !== 'line_string_literal') return null;
  let out = '';
  for (const part of node.namedChildren) {
    if (part.type === 'interpolated_expression') {
      out += '${p}';
    } else if (part.type === 'str_escaped_char') {
      const ch = decodeSwiftEscape(part.text);
      if (ch === null) return null;
      out += ch;
    } else {
      out += part.text;
    }
  }
  return out;
}

function looksLikeUrlPath(s: string): boolean {
  // `//host/...` is protocol-relative (a host, not a path); reject it like
  // `stripLeadingTemplatePrefix` does, here and after an interpolated base.
  return /^(?:\/(?!\/)|https?:\/\/|(?:\$\{p\})+\/(?!\/))/i.test(s);
}

/** `.post` / `HTTPMethod.head` / `"POST"` → that verb; unreadable or not a standard verb → `*`. */
function readMethodArg(value: Parser.SyntaxNode | null | undefined): string {
  if (!value) return '*';
  let name: string | null | undefined = null;
  if (value.type === 'prefix_expression') {
    name = value.childForFieldName('target')?.text;
  } else if (value.type === 'navigation_expression') {
    name = value.childForFieldName('suffix')?.childForFieldName('suffix')?.text;
  } else {
    name = swiftStringLiteral(value);
  }
  // The repo's canonical verb set, so a readable `.head` stays HEAD (a `*`
  // would link it to every verb on the path) and a verb providers cannot
  // carry (`.query`) is not emitted under a method nothing can match.
  return normalizeRouteMethod(name) ?? '*';
}

/**
 * Verb of a `request(...)` call. GET is Alamofire's default only; a custom
 * `request` wrapper's default verb is unknown, so it stays a wildcard.
 */
function requestMethod(args: Parser.SyntaxNode[], receiver: string): string {
  const methodArg = args.find((a) => argLabel(a) === 'method');
  if (methodArg) return readMethodArg(methodArg.childForFieldName('value'));
  return ALAMOFIRE_RECEIVERS.has(receiver) ? 'GET' : '*';
}

/** HTTP verb and framework label for a call, or null when `fn` is not an HTTP call. */
function callVerb(
  fn: string,
  args: Parser.SyntaxNode[],
  receiver: string,
): { method: string; framework: string } | null {
  if (fn === 'request') {
    return { method: requestMethod(args, receiver), framework: 'swift-request' };
  }
  const verb = VERB_TO_HTTP.get(fn);
  return verb ? { method: verb, framework: 'swift-wrapper' } : null;
}

/** The path argument's value: first positional argument, else the first `path:` / `url:` one. */
function pathArgument(args: Parser.SyntaxNode[]): Parser.SyntaxNode | null {
  const arg =
    argLabel(args[0]) === null ? args[0] : args.find((a) => PATH_LABELS.has(argLabel(a) ?? ''));
  return arg?.childForFieldName('value') ?? null;
}

function detectCall(captures: CaptureMap): HttpDetection | null {
  const fn = captures.fn?.text;
  const receiver = captures.recv?.text ?? '';
  const args = captures.args?.namedChildren.filter((n) => n.type === 'value_argument') ?? [];
  if (!fn || args.length === 0 || !HTTP_RECEIVER_RE.test(receiver)) return null;

  const verb = callVerb(fn, args, receiver);
  const pathNode = pathArgument(args);
  const path = swiftStringLiteral(pathNode);
  if (!verb || !pathNode || path === null || !looksLikeUrlPath(path)) return null;

  return {
    role: 'consumer',
    ...verb,
    path,
    name: null,
    // Call site, per the HttpDetection.line contract; differs from the
    // path literal's line when arguments wrap onto later lines.
    line: (captures.call ?? pathNode).startPosition.row + 1,
    confidence: 0.7,
  };
}

export const SWIFT_HTTP_PLUGIN: HttpLanguagePlugin | null =
  Swift && CALL_PATTERNS
    ? {
        name: 'swift-http',
        language: Swift,
        scan(tree) {
          const out: HttpDetection[] = [];
          for (const match of runCompiledPatterns(CALL_PATTERNS, tree)) {
            const detection = detectCall(match.captures);
            if (detection) out.push(detection);
          }
          return out;
        },
      }
    : null;
