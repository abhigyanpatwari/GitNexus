import type Parser from 'tree-sitter';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../tree-sitter/parser-loader.js';
import { normalizeRouteMethod } from '../../../ingestion/route-extractors/route-path.js';
import { compilePatterns, runCompiledPatterns, type CaptureMap } from '../tree-sitter-scanner.js';
import { createTreeReleaser } from '../../../tree-sitter/native-tree-release.js';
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
 *      (`.post`, `HTTPMethod.head`, `"POST"`). The wildcard `*`, which the
 *      matcher pairs with a provider of any verb on the path, means only
 *      "no method evidence": no `method:` on a non-Alamofire receiver (on
 *      `AF` or an Alamofire `Session` it is GET, `request`'s default) or a
 *      `method:` the scan cannot
 *      read (a variable, `config.method`). A readable value that is not a
 *      verb providers can carry (`.query`, `"FOO"`) is known evidence of a
 *      method nothing can match, so the call is not emitted at all.
 *
 * String interpolation `\(expr)` becomes a `${expr}` placeholder, the
 * form the orchestrator's consumer-path normalizer already folds into
 * `{param}` (and strips when it is a leading base-URL prefix).
 *
 * Escapes (`\u{75}`, `\"`, `\\`, ...) are decoded to the characters they
 * denote first, so `"/api/\u{75}sers"` is the static path `/api/users`
 * rather than a `{param}`-looking segment.
 *
 * Every emitted consumer becomes an exact cross-link, so `get`/`post`/
 * `request` count only when the RECEIVER is identified as an HTTP client,
 * never from its name (`apiCache.get("/api/users")` is a cache):
 *   - Alamofire's `AF` / `Session`, only in a file that imports Alamofire
 *     and does not declare (or, for `AF`, bind) its own type of that name;
 *   - a client type: a type declared in the repo (class / struct / enum /
 *     actor, or an extension of it) whose body uses `URLSession`,
 *     `URLRequest` or Alamofire, plus repo protocols such a type conforms
 *     to. `prepareRepo` collects these across the repo; `scan` adds the
 *     current file's own, so it also works without the pre-pass;
 *   - receivers resolve statically (`APIClient.get`, `APIClient.shared.get`)
 *     or through a declaration in the same file (`let client: APIClient`,
 *     `var api = APIClient()`, a `client: APIClient` parameter). A name the
 *     file binds to any non-client type is ambiguous and rejected.
 * The literal must also look like a URL path: it starts with `/` (not
 * `//`), `http(s)://`, or an interpolated base followed by a single `/`.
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

/** Evidence that a type declaration talks HTTP. */
const HTTP_IMPL_RE = /\b(?:URLSession|URLRequest|Alamofire)\b|\bAF\s*\./;
/** Cheap, parse-free collection of protocol names from every Swift file. */
const PROTOCOL_DECL_RE = /\bprotocol\s+([A-Za-z_]\w*)/g;

/**
 * HTTP-client facts. `clients` are types whose own declaration uses an HTTP
 * API; `conformances` are what those types conform to; `protocols` are the
 * repo's protocol names. A conformance that is a repo protocol is a client
 * type too, so `let client: APIClientProtocol` resolves.
 */
interface ClientFacts {
  clients: Set<string>;
  conformances: Set<string>;
  protocols: Set<string>;
}

const emptyFacts = (): ClientFacts => ({
  clients: new Set(),
  conformances: new Set(),
  protocols: new Set(),
});

function mergeFacts(into: ClientFacts, from: ClientFacts): void {
  for (const n of from.clients) into.clients.add(n);
  for (const n of from.conformances) into.conformances.add(n);
  for (const n of from.protocols) into.protocols.add(n);
}

function clientTypes(facts: ClientFacts): Set<string> {
  const types = new Set(facts.clients);
  for (const name of facts.conformances) if (facts.protocols.has(name)) types.add(name);
  return types;
}

/** `Kit.APIClient<T>?` → `APIClient`. */
function typeName(node: Parser.SyntaxNode | null | undefined): string | null {
  const text = node?.text;
  if (!text) return null;
  const generic = text.indexOf('<');
  const bare = (generic >= 0 ? text.slice(0, generic) : text).replace(/[?!\s]/g, '');
  return bare ? (bare.split('.').pop() ?? null) : null;
}

// ponytail: a declaration's text includes its nested types, so a type that
// merely CONTAINS an HTTP-using nested type counts as a client too. Checking
// the body minus nested declarations would tighten it if that ever misfires.
function collectClientFacts(root: Parser.SyntaxNode, facts: ClientFacts): void {
  // tree-sitter-swift parses class, struct, enum, actor AND extension
  // declarations all as `class_declaration` (told apart by its
  // `declaration_kind` field), so this one node type covers every client kind.
  for (const decl of root.descendantsOfType(['class_declaration', 'protocol_declaration'])) {
    const name = typeName(decl.childForFieldName('name'));
    if (!name) continue;
    if (decl.type === 'protocol_declaration') {
      facts.protocols.add(name);
      continue;
    }
    if (!HTTP_IMPL_RE.test(decl.text)) continue;
    facts.clients.add(name);
    for (const spec of decl.namedChildren) {
      const conformance = spec.type === 'inheritance_specifier' ? typeName(spec) : null;
      if (conformance) facts.conformances.add(conformance);
    }
  }
}

/** Root type a declaration's value names: `APIClient()`, `APIClient.shared`, `Kit.make()`. */
function valueTypeName(value: Parser.SyntaxNode | null | undefined): string | null {
  if (!value) return null;
  const callee = value.type === 'call_expression' ? value.namedChildren[0] : value;
  if (callee?.type !== 'simple_identifier' && callee?.type !== 'navigation_expression') {
    return null;
  }
  return callee.text.split('.')[0] || null;
}

/**
 * Names this file binds to a type: properties and locals with a type
 * annotation or a constructor / static-member value, and parameters.
 */
// ponytail: file-wide, not scope-aware. A name bound to several types anywhere
// in the file must be a client in every binding (see `isClientReceiver`).
function fileBindings(root: Parser.SyntaxNode): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const bind = (name: string | undefined, type: string | null) => {
    if (!name || !type) return;
    let types = out.get(name);
    if (!types) {
      types = new Set();
      out.set(name, types);
    }
    types.add(type);
  };
  for (const n of root.descendantsOfType(['property_declaration', 'parameter'])) {
    const name = n.childForFieldName('name')?.text;
    if (n.type === 'parameter') {
      bind(name, typeName(n.namedChildren.find((c) => c.type.endsWith('_type'))));
      continue;
    }
    const annotation = n.namedChildren.find((c) => c.type === 'type_annotation');
    bind(
      name,
      annotation
        ? typeName(annotation.namedChildren[0])
        : valueTypeName(n.childForFieldName('value')),
    );
  }
  return out;
}

/** Types this file declares itself (not extensions, which add to an existing type). */
function declaredTypeNames(root: Parser.SyntaxNode): Set<string> {
  const names = new Set<string>();
  for (const decl of root.descendantsOfType(['class_declaration', 'protocol_declaration'])) {
    if (decl.childForFieldName('declaration_kind')?.text === 'extension') continue;
    const name = typeName(decl.childForFieldName('name'));
    if (name) names.add(name);
  }
  return names;
}

function importsAlamofire(root: Parser.SyntaxNode): boolean {
  return root.namedChildren.some(
    (n) => n.type === 'import_declaration' && /\bAlamofire\b/.test(n.text),
  );
}

interface ReceiverScope {
  types: Set<string>;
  bindings: Map<string, Set<string>>;
  /** The file imports Alamofire. */
  alamofire: boolean;
  /** The file declares or binds its own `AF`, which shadows Alamofire's. */
  ownsAF: boolean;
  /** `Session` is Alamofire's: imported and not declared by the file. */
  alamofireSession: boolean;
}

/** `self.client?` → `client`. */
function normalizeReceiver(receiver: string): string {
  return receiver.replace(/[?!\s]/g, '').replace(/^self\./, '');
}

/**
 * The receiver is Alamofire's: `AF` / `Alamofire.AF`, a `Session` used
 * statically (`Session.default`), or a name the file binds only to `Session`.
 * Only where the module is imported and the name is not the file's own.
 */
function isAlamofireReceiver(r: string, scope: ReceiverScope): boolean {
  if (!scope.alamofire) return false;
  if (r === 'Alamofire.AF') return true;
  if (r === 'AF') return !scope.ownsAF;
  if (!scope.alamofireSession) return false;
  if (r.replace(/^Alamofire\./, '').split('.')[0] === 'Session') return true;
  if (r.includes('.')) return false;
  const bound = scope.bindings.get(r);
  return !!bound && [...bound].every((t) => t === 'Session');
}

function isClientReceiver(r: string, scope: ReceiverScope): boolean {
  if (isAlamofireReceiver(r, scope)) return true;
  // Static use of a client type: `APIClient.get`, `APIClient.shared.get`.
  if (scope.types.has(r.split('.')[0])) return true;
  // Instance chains (`vm.client.get`) need data flow; only a bound name resolves.
  if (r.includes('.')) return false;
  const bound = scope.bindings.get(r);
  return !!bound && [...bound].every((t) => scope.types.has(t));
}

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

/**
 * The method name a `method:` value spells statically (`.post`,
 * `HTTPMethod.head`, `"POST"`), or undefined when it cannot be read
 * (a variable, `config.method`, a call).
 */
function readableMethodName(value: Parser.SyntaxNode | null | undefined): string | undefined {
  if (!value) return undefined;
  if (value.type === 'prefix_expression') return value.childForFieldName('target')?.text;
  if (value.type === 'navigation_expression') {
    const target = value.childForFieldName('target')?.text;
    if (target !== 'HTTPMethod' && target !== 'Alamofire.HTTPMethod') return undefined;
    return value.childForFieldName('suffix')?.childForFieldName('suffix')?.text;
  }
  return swiftStringLiteral(value) ?? undefined;
}

/**
 * Verb of a `method:` argument, checked against the repo's canonical set:
 * the verb (`.head` stays HEAD), `*` when there is no static evidence, or
 * null for a readable value providers cannot carry (`.query`), which must
 * not widen to `*` and link to every verb on the path.
 */
function readMethodArg(value: Parser.SyntaxNode | null | undefined): string | null {
  const name = readableMethodName(value);
  if (name === undefined) return '*';
  return normalizeRouteMethod(name) ?? null;
}

/**
 * Verb of a `request(...)` call. GET is Alamofire's default (`AF` and any
 * `Session`); a custom `request` wrapper's default is unknown, so it stays `*`.
 */
function requestMethod(args: Parser.SyntaxNode[], alamofire: boolean): string | null {
  const methodArg = args.find((a) => argLabel(a) === 'method');
  if (methodArg) return readMethodArg(methodArg.childForFieldName('value'));
  return alamofire ? 'GET' : '*';
}

/** HTTP verb and framework label for a call, or null when `fn` is not an HTTP call. */
function callVerb(
  fn: string,
  args: Parser.SyntaxNode[],
  alamofire: boolean,
): { method: string; framework: string } | null {
  if (fn === 'request') {
    const method = requestMethod(args, alamofire);
    return method ? { method, framework: 'swift-request' } : null;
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

function detectCall(captures: CaptureMap, scope: ReceiverScope): HttpDetection | null {
  const fn = captures.fn?.text;
  const receiver = normalizeReceiver(captures.recv?.text ?? '');
  const args = captures.args?.namedChildren.filter((n) => n.type === 'value_argument') ?? [];
  if (!fn || args.length === 0 || !isClientReceiver(receiver, scope)) return null;

  const verb = callVerb(fn, args, isAlamofireReceiver(receiver, scope));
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
        async prepareRepo(args) {
          // The orchestrator hands over a bare parser; bind Swift before parsing.
          args.parser.setLanguage(Swift);
          const facts = emptyFacts();
          const releaseTrees = args.releaseTrees ?? createTreeReleaser();
          for (const rel of args.files) {
            if (!rel.endsWith('.swift')) continue;
            const src = args.readFile(rel);
            if (!src) continue;
            for (const m of src.matchAll(PROTOCOL_DECL_RE))
              facts.protocols.add(structuredClone(m[1]));
            // Only files that use an HTTP API can declare a client type.
            if (!HTTP_IMPL_RE.test(src)) continue;
            await releaseTrees();
            // Per file: `parseSource` throws on a parse timeout, and one bad
            // file must not discard the client types every other file found.
            try {
              const tree = args.parseSource(args.parser, src);
              if (!tree) continue;
              const fileFacts = emptyFacts();
              collectClientFacts(tree.rootNode, fileFacts);
              // The clone copies the names out of the source so it can be freed.
              mergeFacts(facts, structuredClone(fileFacts));
            } catch {
              // Skip this file; its own scan still adds its local client types.
            }
          }
          return facts;
        },
        scan(tree, repoContext) {
          const facts = emptyFacts();
          if (repoContext) mergeFacts(facts, repoContext as ClientFacts);
          collectClientFacts(tree.rootNode, facts);
          const types = clientTypes(facts);
          const bindings = fileBindings(tree.rootNode);
          const declared = declaredTypeNames(tree.rootNode);
          const owns = (name: string) => bindings.has(name) || declared.has(name);
          const alamofire = importsAlamofire(tree.rootNode);
          const scope: ReceiverScope = {
            types,
            bindings,
            alamofire,
            ownsAF: owns('AF'),
            // Alamofire's `Session`, unless the file declares its own.
            alamofireSession: alamofire && !declared.has('Session'),
          };
          const out: HttpDetection[] = [];
          for (const match of runCompiledPatterns(CALL_PATTERNS, tree)) {
            const detection = detectCall(match.captures, scope);
            if (detection) out.push(detection);
          }
          return out;
        },
      }
    : null;
