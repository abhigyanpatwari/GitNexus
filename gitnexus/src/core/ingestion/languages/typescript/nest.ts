/**
 * NestJS decorator routes for the indexer.
 *
 * A NestJS endpoint is declared across two decorators: `@Controller('venues')`
 * on the class supplies the prefix, and `@Get('search')` on a method supplies
 * the verb and the remainder. Neither half is a route on its own, which is why
 * a pattern that only looks at one of them finds nothing.
 *
 * Until this existed, TypeScript's `extractDecoratorRoutes` hook was dispatch
 * guards plus static data route tables only, so a NestJS repo produced
 * essentially no `Route` nodes. That is not a quiet gap: `route_map`,
 * `api_impact` and `shape_check` all read `Route` nodes and answer "no routes
 * matching …" when there are none — so `api_impact`, whose documented job is to
 * be run BEFORE modifying a route handler, reported every live endpoint as
 * non-existent, and a not-found reads as a safe change (#3009).
 *
 * The extraction mirrors `spring.ts`, which solves the identical shape for
 * `@RequestMapping` + `@GetMapping`: collect class-level prefixes keyed by class
 * node id, then walk method decorators and attach the prefix of their enclosing
 * class. As there, the prefix travels on `ExtractedDecoratorRoute.prefix` and
 * the routes phase performs the join via `normalizeExtractedRoutePath`, so
 * NestJS routes are keyed identically to every other framework's.
 *
 * The multi-path form `@Get(['a', 'b'])` mounts the handler at BOTH paths, so
 * it emits both routes: N paths is N elements of the returned
 * `ExtractedDecoratorRoute[]`, which is already how this layer spells N routes
 * — the same representation `spring.ts` reaches for `@GetMapping({"/a","/b"})`,
 * and the reason neither needs a special case downstream. The CLASS-level array
 * (`@Controller(['a', 'b'])`) is the same shape one level up: Nest registers
 * the controller once per mount path, each time with all of its handlers, so
 * the class's routes are emitted once per path (#4540). `spring.ts` still
 * declines an array-form class prefix; the two no longer agree on that half.
 *
 * A controller also serves the handlers it INHERITS. Nest's `PathsExplorer`
 * reads method names off the whole prototype chain (`MetadataScanner
 * .getAllMethodNames`), so `class UsersController extends CrudController`
 * mounts every `@Get`/`@Post` of `CrudController` under the `users` prefix
 * even when the subclass body is empty. Those routes are emitted here for a
 * base class declared in the SAME file; see {@link inheritedRoutesInFile}.
 * Where the chain leaves the file, {@link extractNestInheritanceFacts} records
 * what this file knows and `nest-inherited-routes.ts` joins the files.
 *
 * The URLs produced here are CONTROLLER-RELATIVE. A global prefix
 * (`app.setGlobalPrefix('api')`) is set in the bootstrap file, not by any
 * decorator this file can see: {@link extractNestInheritanceFacts} records
 * what each file says about applications and modules, and
 * `nest-global-prefix.ts` joins the prefix to `ExtractedDecoratorRoute.prefix`
 * for the controllers an application provably serves. The module's "drop
 * rather than guess" floor is unavailable for the others: the evidence lives
 * in a different file, so honouring it would mean dropping every Nest route of
 * every repo whose bootstrap this module cannot read. They keep the URL
 * produced here.
 *
 * URI versioning puts a segment between the prefix and the controller path:
 * `/api/v1/venues/search`. The versions are read here, the `version` of a
 * `@Controller({ path, version })` and the `@Version()` of a handler, and the
 * segment is joined with the prefix in `nest-global-prefix.ts`, since only the
 * bootstrap says whether URI versioning is on.
 *
 * Known limitation: `RouterModule` paths are not reflected. They too sit
 * between the prefix and the controller path, so an application that registers
 * them keeps its routes controller-relative, prefix included. `spring.ts` has
 * the same hole for `server.servlet.context-path`.
 */

import type Parser from 'tree-sitter';
import { buildPositionIndex, buildScopeTree, lookupLexicalName } from 'gitnexus-shared';
import type { ParsedImport, Range } from 'gitnexus-shared';
import { canonicalizeEcmaBindings } from './canonicalize-bindings.js';
import { canonicalTypeScriptName, literalMethodName } from './identifiers.js';
import { splitImportStatement } from './import-decomposer.js';
import { interpretTsImport } from './interpret.js';
import {
  canonicalModuleExportName,
  prototypePropertyKey,
} from '../../utils/ecmascript-literals.js';
import { localExportSpecifiers } from '../../ts-js-export-marker.js';
import { emitJsScopeCaptures } from '../javascript/captures.js';
import { jsCachedTreeMatchesGrammar } from '../javascript/grammar.js';
import { emitTsScopeCaptures } from './captures.js';
import { tsCachedTreeMatchesGrammar } from './query.js';
import { extract as extractScopes } from '../../scope-extractor.js';
import {
  createLexicalBindings,
  isModuleValueBinding,
  patternBindingNames,
  type LexicalBindings,
} from '../../route-extractors/lexical-bindings.js';
import type { ExtractedDecoratorRoute } from '../../workers/parse-worker.js';
import { plainString } from '../../route-extractors/data-route-table.js';
import {
  nestRouteClaim,
  type NestBaseRef,
  type NestClassFacts,
  type NestInheritanceFacts,
  type NestOpenController,
} from '../../route-extractors/nest-inherited-routes.js';
import { normalizeExtractedRoutePath } from '../../route-extractors/route-path.js';
import {
  extractNestApplications,
  literalVersions,
  NEST_APPLICATION_HINT,
  NEST_MODULE_HINT,
  nestModuleFacts,
  optionKey,
  type NestApplicationScope,
  type NestFileScope,
} from './nest-application.js';
import {
  UNREADABLE_NEST_VERSIONS,
  type NestDecoratorRoute,
  type NestVersions,
} from '../../route-extractors/nest-global-prefix.js';
import { isDev } from '../../utils/env.js';
import { logger } from '../../../logger.js';

function standaloneScopes(tree: Parser.Tree, filePath: string, withImports = false) {
  const source = tree.rootNode.text;
  const scriptLanguage = tsCachedTreeMatchesGrammar(tree, 'file.tsx') ? 'tsx' : 'ts';
  const captures = jsCachedTreeMatchesGrammar(tree)
    ? emitJsScopeCaptures(source, filePath, tree)
    : emitTsScopeCaptures(source, filePath, tree, { scriptLanguage });
  // The JS/TS captures already carry the declaring scope and name space of
  // each runtime name claim. This lookup needs no type or call interpretation.
  return extractScopes(
    captures,
    filePath,
    withImports ? { interpretImport: interpretTsImport } : {},
  );
}

function standaloneOwnership(tree: Parser.Tree, filePath: string): LexicalBindings['ownership'] {
  return createLexicalBindings(standaloneScopes(tree, filePath), 0, tree.rootNode).ownership;
}

type DecoratorOwner = (reference: Parser.SyntaxNode, name: string) => boolean;

/** Different identifier spellings can denote the same local import or shadow. */
function escapedDecoratorOwner(tree: Parser.Tree, filePath: string): DecoratorOwner {
  try {
    const parsed = canonicalizeEcmaBindings(standaloneScopes(tree, filePath));
    const scopes = buildScopeTree(parsed.scopes);
    const positions = buildPositionIndex(parsed.scopes);
    return (reference, name) => {
      const { row, column } = reference.startPosition;
      const position = { startLine: row + 1, startCol: column };
      const scope = positions.atPosition(filePath, position.startLine, column);
      return (
        scope !== undefined &&
        lookupLexicalName(scope, name, { scopes }, { purpose: 'value', position }).scope?.kind ===
          'Module'
      );
    };
  } catch {
    return () => false;
  }
}

function decoratorOwner(tree: Parser.Tree, filePath: string, source: string): DecoratorOwner {
  if (!source.includes(String.raw`\u`)) {
    return (reference) => isModuleValueBinding(reference, filePath, standaloneOwnership);
  }
  let lookup: DecoratorOwner | undefined;
  return (reference, name) => {
    lookup ??= escapedDecoratorOwner(tree, filePath);
    return lookup(reference, name);
  };
}

/**
 * NestJS method decorators → HTTP verb. A Map rather than an object literal
 * because the lookup key is an arbitrary decorator name read out of source: a
 * plain object answers `@toString()` with `Object.prototype.toString`, which is
 * truthy and would be emitted verbatim as the route's httpMethod.
 */
const NEST_METHOD_DECORATORS: ReadonlyMap<string, string> = new Map([
  ['Get', 'GET'],
  ['Post', 'POST'],
  ['Put', 'PUT'],
  ['Patch', 'PATCH'],
  ['Delete', 'DELETE'],
  ['Head', 'HEAD'],
  ['Options', 'OPTIONS'],
  ['All', '*'],
  // `@Sse` mounts a real GET endpoint that streams; it is as much a route as
  // `@Get`. `@Search` is deliberately absent — `normalizeRouteMethod` rejects
  // SEARCH as non-standard and would key the route by URL alone, colliding
  // with every other verb on that path.
  ['Sse', 'GET'],
]);

/** Whether a route came from this extractor or from the pass that joins its facts. */
export const isNestDecoratorRoute = (route: ExtractedDecoratorRoute): boolean =>
  route.source === undefined && NEST_METHOD_DECORATORS.has(route.decoratorName);

/**
 * Class node types that can carry a `@Controller`. `export abstract class C`
 * parses as `abstract_class_declaration`, a DIFFERENT node type — and a
 * decorated abstract base sharing CRUD routes with its subclasses is ordinary
 * Nest, so matching `class_declaration` alone silently drops the whole
 * controller rather than one route.
 */
const CLASS_DECLARATION_TYPES: ReadonlySet<string> = new Set([
  'class_declaration',
  'abstract_class_declaration',
]);

/** Literal spelling used to skip files without a controller or a matching named import. */
const CONTROLLER_HINT = '@Controller';
const METHOD_DECORATOR_PATTERN = [...NEST_METHOD_DECORATORS.keys()].join('|');
// Aliases still import a Nest export name. An escape can hide its source spelling.
const DECORATOR_IMPORT_HINT = new RegExp(
  String.raw`\\|\b(?:Controller|Version|VERSION_NEUTRAL|${METHOD_DECORATOR_PATTERN})\b`,
);

/** `import * as N from …`, whose `N.Version` and `N.VERSION_NEUTRAL` are read. */
const NAMESPACE_IMPORT_HINT = /\*\s*as\b/;

/** `@nestjs/common` exports read for URI versioning, besides the route decorators. */
const VERSION_EXPORTS: ReadonlySet<string> = new Set(['Version', 'VERSION_NEUTRAL']);

interface DecoratorImports {
  ownsValue: DecoratorOwner;
  names: Map<string, string | null>;
  /** Local names of a `Version` from another module, which may re-export Nest's. */
  otherVersions: Set<string>;
  /** Runtime namespace imports by local name, including module-level `require` bindings. */
  namespaces: Map<string, string>;
  hasController: boolean;
  hasMethod: boolean;
}

const decoratorImportsByTree = new WeakMap<Parser.Tree, DecoratorImports>();

/** Record named and namespace imports that can supply version decorators. */
function recordVersionBinding(
  imports: DecoratorImports,
  local: string,
  binding: { name: string; source: string | null; namespace: boolean },
): void {
  if (binding.source !== '@nestjs/common' && binding.name === 'Version')
    imports.otherVersions.add(local);
  if (binding.namespace && binding.source) imports.namespaces.set(local, binding.source);
}

function collectDecoratorImports(statement: Parser.SyntaxNode, imports: DecoratorImports) {
  if (!DECORATOR_IMPORT_HINT.test(statement.text) && !NAMESPACE_IMPORT_HINT.test(statement.text))
    return;
  const target = statement.childForFieldName('source');
  const source = target && plainString(target);
  for (const capture of splitImportStatement(statement)) {
    const entry = interpretTsImport(capture);
    // A side-effect import has no binding; default and namespace bindings have
    // no Nest decorator export under their local name.
    if (!entry || !('importedName' in entry)) continue;
    const name = entry.importedName;
    const runtimeNest = source === '@nestjs/common' && !entry.typeOnly;
    const controller = runtimeNest && name === 'Controller';
    const method = runtimeNest && NEST_METHOD_DECORATORS.has(name);
    const version = runtimeNest && VERSION_EXPORTS.has(name);
    const local = canonicalTypeScriptName(entry.localName);
    imports.names.set(local, controller || method || version ? name : null);
    recordVersionBinding(imports, local, {
      name,
      source,
      namespace: entry.kind === 'namespace' && !entry.typeOnly,
    });
    imports.hasController ||= controller;
    imports.hasMethod ||= method;
  }
}

/** The provider also recognizes `const N = require(...)` and `import N = require(...)`. */
function collectRequiredNamespaces(tree: Parser.Tree, filePath: string, imports: DecoratorImports) {
  try {
    const { parsedImports, moduleScope } = standaloneScopes(tree, filePath, true);
    const topLevel = parsedImports.filter((entry) => entry.declaredAtScope === moduleScope);
    for (const [name, source] of importedNamespaces(topLevel)) {
      if (source) imports.namespaces.set(canonicalTypeScriptName(name), source);
    }
  } catch {
    // An incomplete scope tree cannot establish loader bindings. ESM imports remain readable.
  }
}

/** An explicit import determines a decorator's origin, even without an alias. */
function decoratorImports(tree: Parser.Tree, filePath: string, source: string) {
  const cached = decoratorImportsByTree.get(tree);
  if (cached) return cached;
  if (!source.includes('@') || !DECORATOR_IMPORT_HINT.test(source)) return undefined;
  const checkRequires =
    source.includes('require') && /\\u|\b(?:Version|VERSION_NEUTRAL)\b/.test(source);
  if (!source.includes('import') && !checkRequires) return undefined;

  const imports: DecoratorImports = {
    ownsValue: decoratorOwner(tree, filePath, source),
    names: new Map(),
    otherVersions: new Set(),
    namespaces: new Map(),
    hasController: false,
    hasMethod: false,
  };
  // Comments and string literals can match every text hint. Only a decorator
  // can use a required namespace here, and collecting one rebuilds file scopes.
  if (checkRequires && tree.rootNode.descendantsOfType('decorator').length > 0) {
    collectRequiredNamespaces(tree, filePath, imports);
  }
  // Read ESM imports last so their decoded module names win over raw scope captures.
  for (const statement of tree.rootNode.namedChildren) {
    if (statement.type === 'import_statement') collectDecoratorImports(statement, imports);
  }
  decoratorImportsByTree.set(tree, imports);
  return imports;
}

/** The decorator's name — `Controller` for `@Controller('x')`, `Get` for `@Get()`. */
function decoratorName(decorator: Parser.SyntaxNode): string | null {
  const inner = decorator.namedChild(0);
  const identifier =
    inner?.type === 'call_expression' ? inner.childForFieldName('function') : inner;
  if (identifier?.type !== 'identifier') return null;
  const local = canonicalTypeScriptName(identifier.text);
  const bindings = decoratorImportsByTree.get(decorator.tree);
  const imported = bindings?.names.get(local);
  if (imported === undefined || !bindings) return local;
  return imported && bindings.ownsValue(identifier, local) ? imported : null;
}

/**
 * The literal path(s) a decorator call mounts, one entry per path — or `['']`
 * when the decorator takes no argument (`@Controller()` / `@Get()` — both legal
 * and both meaning "no path segment of my own").
 *
 * A list rather than a single string because `@Get(['a', 'b'])` mounts the
 * handler at two URLs, and two routes is what the caller's output contract
 * already says that in: `ExtractedDecoratorRoute[]`. No new field, and no
 * special case at the emit site — the same shape `spring.ts` gets for free from
 * a query that matches one element at a time.
 *
 * Returns `null` when an argument IS present but is not a readable literal.
 * That is deliberately distinct from `['']`: a computed prefix
 * (`@Controller(ROUTES.VENUES)`) whose value we cannot read must drop the route
 * rather than silently mount it at the wrong URL. `route_map` presents its
 * output as fact, and a wrong path is worse than a missing one. `[]` is a third
 * answer and means neither of those: `@Get([])` is legal, knowably mounts
 * nothing, and so emits nothing — it must never be read as the unknowable case,
 * which is the one that suppresses a whole controller.
 *
 * Reading one literal is delegated to `plainString`, the same judge the
 * data-route-table extractor uses, so both agree on what is readable. Filtering
 * `string_fragment` children and joining them looks equivalent and is not:
 * tree-sitter SPLITS a literal around each `escape_sequence`, and the join then
 * DELETES the escape rather than decoding it. `@Get(':id(\\d+)')` — the ordinary
 * spelling of a Nest regex param, whose value is `:id(\d+)` — came out as
 * `:id(d+)`, and `@Get('/v\u0069ews')` came out as `/vews`. Both are paths the
 * app never serves, i.e. the wrong-URL outcome the paragraph above forbids.
 */
function decoratorLiteralPaths(decorator: Parser.SyntaxNode): readonly string[] | null {
  const call = decorator.namedChild(0);
  // A Nest route decorator is a FACTORY: `@Get()` invokes it and returns the
  // decorator that registers the route. A BARE `@Get` is the factory itself,
  // never applied, so Nest registers nothing — emitting a route for it would
  // publish a URL the app does not serve. The same holds one level up for a
  // bare `@Controller`, which registers no controller.
  //
  // `@Get()` with no ARGUMENT is different and still a real pathless route:
  // what distinguishes them is the call, not the argument list. That case falls
  // through to the `!first` branch below.
  if (call?.type !== 'call_expression') return null;
  let first = call.childForFieldName('arguments')?.firstNamedChild;
  while (first?.type === 'comment') first = first.nextNamedSibling;
  if (!first) return [''];
  // The object form belongs to `@Controller` alone — a verb decorator takes
  // `string | string[]`, so Nest mounts nothing for `@Get({ path: 'a' })`.
  // Reading it as a route would mint a URL the app never serves, which is the
  // invented fact this module refuses; an unreadable shape drops instead.
  if (first.type === 'object' && decoratorName(decorator) !== 'Controller') return null;
  return literalPaths(first);
}

/**
 * The paths carried by one decorator ARGUMENT node, split out from
 * {@link decoratorLiteralPaths} only so the object form can re-enter it: Nest
 * accepts an array inside `{ path: … }` as well, and reusing the same judge is
 * what keeps `@Controller({ path: ['a', 'b'] })` from being read by a second,
 * laxer set of rules that has drifted from this one.
 */
function literalPaths(node: Parser.SyntaxNode): readonly string[] | null {
  if (node.type === 'object') return objectLiteralPaths(node);
  if (node.type === 'array') return arrayLiteralPaths(node);
  const value = plainString(node);
  return value === null ? null : [value];
}

// `@Controller({ path: 'cats', version: '1' })` is the documented form for
// URI/header versioning, and its path is a plain literal sitting right there.
// Worth reading rather than dropping, because the asymmetry is severe: an
// unreadable METHOD path costs one route, an unreadable PREFIX costs every
// route on the class.
function objectLiteralPaths(node: Parser.SyntaxNode): readonly string[] | null {
  const values = controllerOptions(node);
  if (values === null) return null;
  const path = values.get('path');
  // A missing `path` keeps the existing drop and must never read as `''`:
  // `@Controller({ version: '1' })` mounts at a prefix this decorator does
  // not state, and `''` would publish every one of its methods at the root.
  return path === undefined ? null : literalPaths(path);
}

/** The members of a `@Controller({ … })` object by key, or `null` when one could hide another. */
function controllerOptions(node: Parser.SyntaxNode): ReadonlyMap<string, Parser.SyntaxNode> | null {
  // But a `path` pair only PROVES the mount when nothing else in the object
  // can replace it, and the first match proves nothing on its own:
  // `{ path: 'cats', ...options }` mounts wherever `options.path` says, and
  // `{ path: 'cats', path: 'dogs' }` mounts at `dogs` — last write wins in
  // both. Either one publishes `/cats`, a URL the app never serves, and it
  // looks exactly like a correct one, which is the wrong-answer-dressed-as-
  // fact this module refuses. So the object is read only when EVERY member is
  // a named, non-repeated pair. That whole-entry fail-closed walk is the
  // shape `routeFromObject` uses in `data-route-table.ts`.
  const values = new Map<string, Parser.SyntaxNode>();
  for (const child of node.namedChildren) {
    // Skipped FIRST. A comment between two pairs is ordinary formatting; run
    // through the not-a-pair test below it would refuse the object and cost
    // the class every route it has, over a comment.
    if (child.type === 'comment') continue;
    // `spread_element` (`{ ...options }`), `shorthand_property_identifier`
    // (`{ path }`) and `method_definition` (`{ getFoo() {} }`) all land here
    // — probed and identical across the three grammars this extractor runs
    // under. None offers a key/value this file can read, and the first can
    // introduce or overwrite `path` from a value declared elsewhere.
    if (child.type !== 'pair') return null;
    const key = child.childForFieldName('key');
    const value = child.childForFieldName('value');
    if (key === null || value === null) return null;
    // Compared through `optionKey`, the same judge used to READ the key —
    // so `{ path: … }` and `{ 'path': … }` are one key and collide as
    // duplicates. Comparing raw key text instead makes them two distinct
    // keys, and `{ path: 'cats', 'path': 'dogs' }` silently mounts the loser.
    const name = optionKey(key);
    // No readable name means a computed key (`{ [dynamicKey]: 'b' }`), which
    // could evaluate to `path` and take the mount with it — refused, not
    // ignored. A repeated key is refused wherever it appears, not only on
    // `path`: a duplicate anywhere is evidence the object is not the fixed
    // literal it reads as, and cost is one controller against a wrong URL.
    if (name === null || values.has(name)) return null;
    values.set(name, value);
  }

  // Deliberately NOT `containsExecutingExpression` (data-route-table.ts): that
  // guards whole-entry declarativeness for a static route table, a different
  // invariant. Here only `path` has to be provable, so a non-literal value on
  // an unrelated key — `{ path: 'a', scope: Scope.REQUEST }`, ordinary Nest —
  // stays benign and keeps its controller.
  return values;
}

/** Whether `node` is `N.name` with `N` a namespace import of `@nestjs/common`. */
function isNestNamespaceMember(node: Parser.SyntaxNode | null, name: string): boolean {
  if (node?.type !== 'member_expression') return false;
  const namespace = node.childForFieldName('object');
  const property = node.childForFieldName('property');
  if (namespace?.type !== 'identifier' || property?.type !== 'property_identifier') return false;
  const local = canonicalTypeScriptName(namespace.text);
  const bindings = decoratorImportsByTree.get(node.tree);
  if (bindings?.namespaces.get(local) !== '@nestjs/common') return false;
  return canonicalTypeScriptName(property.text) === name && bindings.ownsValue(namespace, local);
}

/** Whether a value is Nest's `VERSION_NEUTRAL`, imported from `@nestjs/common`. */
function isVersionNeutral(node: Parser.SyntaxNode): boolean {
  if (isNestNamespaceMember(node, 'VERSION_NEUTRAL')) return true;
  if (node.type !== 'identifier') return false;
  const local = canonicalTypeScriptName(node.text);
  const bindings = decoratorImportsByTree.get(node.tree);
  return bindings?.names.get(local) === 'VERSION_NEUTRAL' && bindings.ownsValue(node, local);
}

/**
 * The `version` of a `@Controller({ path, version })`, for URI versioning:
 * `undefined` when the controller declares none.
 */
function controllerVersions(decorator: Parser.SyntaxNode): NestVersions | undefined {
  const call = decorator.namedChild(0);
  const first = call
    ?.childForFieldName('arguments')
    ?.namedChildren.find((child) => isArgument(child));
  const version = first?.type === 'object' ? controllerOptions(first)?.get('version') : undefined;
  return version && literalVersions(version, isVersionNeutral);
}

/** Whether a decorator call is `@Version()` imported from `@nestjs/common`, under any alias. */
function isNestVersion(call: Parser.SyntaxNode): boolean {
  const callee = call.childForFieldName('function');
  if (isNestNamespaceMember(callee, 'Version')) return true;
  if (callee?.type !== 'identifier') return false;
  const local = canonicalTypeScriptName(callee.text);
  const bindings = decoratorImportsByTree.get(call.tree);
  return bindings?.names.get(local) === 'Version' && bindings.ownsValue(callee, local);
}

/**
 * Whether a decorator call that is not proven to be Nest's `@Version()` may
 * still be it: a `Version` the file does not import from Nest (declared in
 * it, required, or shadowing the import), or one imported from a module
 * that can re-export it.
 */
function mayBeVersion(call: Parser.SyntaxNode): boolean {
  const callee = call.childForFieldName('function');
  const imports = decoratorImportsByTree.get(call.tree);
  if (callee?.type === 'member_expression') {
    // Keep a shadowed Nest namespace or a possible local re-export conservative.
    // Other packages and ordinary objects can define unrelated Version decorators.
    const namespace = callee.childForFieldName('object');
    if (namespace?.type !== 'identifier') return false;
    const source = imports?.namespaces.get(canonicalTypeScriptName(namespace.text));
    if (source !== '@nestjs/common' && !source?.startsWith('.')) return false;
    return canonicalTypeScriptName(callee.childForFieldName('property')?.text ?? '') === 'Version';
  }
  if (callee?.type !== 'identifier') return false;
  const local = canonicalTypeScriptName(callee.text);
  return local === 'Version' || (imports?.otherVersions.has(local) ?? false);
}

/**
 * The `@Version()` of a handler: the first in source, which legacy decorators
 * apply last. `undefined` when it declares none, `null` for `@Version()`
 * without a value or with an empty string, which clears it and leaves the
 * controller's version in force. A decorator that may be Nest's without proof
 * makes the version unreadable.
 */
function methodVersions(decorators: readonly Parser.SyntaxNode[]): NestVersions | null | undefined {
  for (const decorator of decorators) {
    const call = decorator.namedChild(0);
    if (call?.type !== 'call_expression') continue;
    if (!isNestVersion(call)) {
      if (mayBeVersion(call)) return UNREADABLE_NEST_VERSIONS;
      continue;
    }
    const first = call
      .childForFieldName('arguments')
      ?.namedChildren.find((child) => isArgument(child));
    return first && plainString(first) !== '' ? literalVersions(first, isVersionNeutral) : null;
  }
  return undefined;
}

/** Whether a named child of an argument list is an argument rather than a comment. */
function isArgument(node: Parser.SyntaxNode): boolean {
  return node.type !== 'comment';
}

// `array` is the node type in all three grammars this extractor runs under —
// tree-sitter-typescript's `typescript` and `tsx`, and tree-sitter-javascript
// — probed rather than assumed, because a name that differs in one of them
// would silently restore the old drop for that grammar alone.
function arrayLiteralPaths(node: Parser.SyntaxNode): readonly string[] | null {
  const paths: string[] = [];
  for (const element of node.namedChildren) {
    if (element.type === 'comment') continue;
    const value = plainString(element);
    // One unreadable element poisons the whole array. Emitting the readable
    // ones would present a partial mapping as a complete one — the endpoint
    // behind `ROUTES.ADMIN` would be missing from a controller that otherwise
    // looks fully covered, which is the same wrong-answer-dressed-as-fact this
    // module refuses above, only harder to notice.
    if (value === null) return null;
    paths.push(value);
  }
  return paths;
}

/**
 * Decorators that immediately precede `node` among its parent's named children.
 * In tree-sitter-typescript a decorator is a SIBLING placed before the thing it
 * decorates — at `export_statement`/`program` level for a class — and
 * decorators stack.
 *
 * Walks the sibling chain rather than indexing into `parent.namedChildren`,
 * which is the same uncached-getter trap {@link collectClassRoutes} documents:
 * a class's parent is usually `program`, so reading the list marshals every
 * top-level statement in the file, once per class. That is quadratic in
 * top-level statements — measured 200ms for a file of 800 classes, against
 * 0.9ms for this form.
 */
function precedingDecorators(node: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = [];
  for (let sibling = node.previousNamedSibling; sibling; sibling = sibling.previousNamedSibling) {
    // A comment between the decorators and the thing they decorate is ordinary
    // (`@Post('x')` then a JSDoc block then the method) and must not terminate
    // the stack — doing so makes the whole decorated route invisible.
    if (sibling.type === 'comment') continue;
    if (sibling.type !== 'decorator') break;
    out.push(sibling);
  }
  return out;
}

/**
 * Leading `decorator` children of a node, stopping at the first child that is
 * neither a decorator nor a comment. Comments are skipped for the same reason
 * as in {@link precedingDecorators}: a doc block sitting between `@Controller`
 * and the class must not hide the decorator.
 */
function leadingDecorators(node: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = [];
  for (const child of node.namedChildren) {
    if (child.type === 'comment') continue;
    if (child.type !== 'decorator') break;
    out.push(child);
  }
  return out;
}

/**
 * Cap on the decorator text quoted in the dropped-controller log. Long enough
 * to identify the shape, short enough not to dump a wrapped multi-line
 * decorator into the operator's terminal.
 */
const DROPPED_CONTROLLER_LOG_LIMIT = 160;

/**
 * Every decorator attached to a class, across the two shapes the grammar
 * produces — which differ by whether the class is exported:
 *
 *   `@Controller('a') class A {}`         → decorator is a CHILD of class_declaration
 *   `@Controller('a') export class A {}`  → decorator is a child of export_statement,
 *                                            i.e. a SIBLING of the class_declaration
 *
 * Checking only one of them silently drops half of all controllers, so collect
 * from both, plus the sibling position for the class itself. There is no fourth
 * source: both grammars fold a class's decorators INTO the `export_statement`
 * production, so an `export_statement` never has one as a preceding sibling.
 */
function classDecorators(classNode: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const out = [...leadingDecorators(classNode), ...precedingDecorators(classNode)];
  const wrapper = classNode.parent;
  if (wrapper?.type === 'export_statement') out.push(...leadingDecorators(wrapper));
  return out;
}

/**
 * The mount paths of a class's `@Controller(...)`, or undefined when it has
 * none. A list, one entry per path: `@Controller(['a', 'b'])` serves every
 * handler of the class under both, so the caller emits the class's routes once
 * per entry. An empty list is a controller that knowably serves nothing, and
 * `null` one whose mount could not be read.
 */
function controllerPrefixes(
  classNode: Parser.SyntaxNode,
  filePath: string,
): readonly string[] | null | undefined {
  const controller = readController(classNode);
  // The single funnel for EVERY whole-controller drop — an unreadable
  // constant (`@Controller(ROUTES.VENUES)`), an unreadable array element,
  // and an options object whose `path` another member could override all
  // read as null. Reporting at the refusal
  // sites instead would make the rarest cause the loudest, and leave the
  // motivating one from this module's own header silent.
  //
  // `isDev` at `info`, not `debug`: the logger's base level IS `info`, so
  // an isDev-gated `debug` is gated twice and stays silent in exactly the
  // dev run it exists for. Same shape the routes phase uses.
  if (!controller) return undefined;
  const { paths } = controller;
  // An explicitly empty mount list serves no routes, and is not a drop.
  if (paths) return paths;
  if (isDev) {
    const shape = controller.decorator.text.replace(/\s+/g, ' ');
    logger.info(
      `🗺️ NestJS: dropped @Controller in ${filePath} — its prefix is not provable: ${
        shape.length > DROPPED_CONTROLLER_LOG_LIMIT
          ? `${shape.slice(0, DROPPED_CONTROLLER_LOG_LIMIT)}…`
          : shape
      }`,
    );
  }
  return null;
}

/** The `@Controller` decorator of a class and its declared mount paths, read without reporting. */
function readController(classNode: Parser.SyntaxNode):
  | {
      paths: readonly string[] | null;
      decorator: Parser.SyntaxNode;
      versions?: NestVersions;
    }
  | undefined {
  for (const decorator of classDecorators(classNode)) {
    if (decoratorName(decorator) !== 'Controller') continue;
    const versions = controllerVersions(decorator);
    return {
      paths: decoratorLiteralPaths(decorator),
      decorator,
      ...(versions === undefined ? {} : { versions }),
    };
  }
  return undefined;
}

/**
 * Extract NestJS routes from one parsed TypeScript/JavaScript file.
 *
 * A method decorator is only believed when its enclosing class carries a
 * `@Controller`. `@Get`/`@Post`/`@Delete` are common identifiers, and without
 * that requirement any unrelated library using the same decorator names would
 * mint phantom endpoints.
 */
export function extractNestRoutes(
  tree: Parser.Tree,
  filePath: string,
  lineOffset = 0,
): ExtractedDecoratorRoute[] {
  const source = tree.rootNode.text;
  const decorators = decoratorImports(tree, filePath, source);
  if (!source.includes(CONTROLLER_HINT) && !decorators?.hasController) return [];

  const out: ExtractedDecoratorRoute[] = [];

  // Built on the first controller that extends something, so a file of plain
  // controllers never pays for the lookup.
  let classIndex: ReadonlyMap<string, Parser.SyntaxNode | null> | undefined;
  const classes = () => (classIndex ??= indexClassesByName(tree.rootNode));

  const controllers: { node: Parser.SyntaxNode; prefix: string }[] = [];

  const visit = (node: Parser.SyntaxNode): void => {
    if (isControllerClass(node)) {
      const prefixes = controllerPrefixes(node, filePath);
      // `undefined` — not a controller at all. `null` — a controller whose
      // prefix could not be read, so its routes' URLs are unknowable.
      if (prefixes !== undefined) {
        // One entry per mount path: the loop below then emits the class's own
        // and inherited routes under each, in the order Nest registers them.
        for (const prefix of prefixes ?? []) controllers.push({ node, prefix });
        return; // a controller's methods are handled here; don't re-walk them
      }
    }
    for (const child of node.namedChildren) visit(child);
  };

  visit(tree.rootNode);
  const inherited = inheritedRoutesInFile(controllers, classes, filePath, lineOffset);
  for (const { node, prefix } of controllers) {
    collectClassRoutes(node, prefix, filePath, lineOffset, out);
    inherited(node, prefix, out);
  }
  return out;
}

/**
 * The class index and the imports of a file, each read once, and only when
 * asked for. `moduleScope` is the scope when the file may declare modules.
 */
function lazyFileScope(
  root: Parser.SyntaxNode,
  parsedImports: readonly ParsedImport[],
  declaresModules: boolean,
) {
  let classIndex: ReturnType<typeof indexClassesByName> | undefined;
  let classImports: ClassImports | undefined;
  const byName = () => (classIndex ??= indexClassesByName(root));
  const imports = () => (classImports ??= importedClasses(parsedImports));
  let namespaceImports: ReadonlyMap<string, string | undefined> | undefined;
  const scope: NestApplicationScope = {
    get imports() {
      return imports();
    },
    get namespaces() {
      namespaceImports ??= importedNamespaces(parsedImports);
      return namespaceImports;
    },
    classRef: (name) => classRef(name, byName(), imports()),
  };
  return { byName, imports, scope, moduleScope: declaresModules ? scope : undefined };
}

/**
 * The applications a file creates. Without lexical bindings, nothing ties a
 * `setGlobalPrefix()` call to an application, and none is recorded.
 */
function applicationFacts(
  root: Parser.SyntaxNode,
  text: string,
  scope: NestApplicationScope,
  bindings: LexicalBindings | undefined,
) {
  return bindings && text.includes(NEST_APPLICATION_HINT)
    ? extractNestApplications(root, scope, bindings)
    : [];
}

/**
 * Cheap candidate gate for classes with a base or a canonical method decorator.
 * Named imports contribute their aliases separately.
 */
const INHERITANCE_HINT = new RegExp(String.raw`\bextends\b|@(?:${METHOD_DECORATOR_PATTERN})\b`);

/**
 * What this file contributes to routes inherited ACROSS files, or `undefined`
 * when it contributes nothing.
 *
 * Three kinds of fact, all plain data:
 *   - each top-level class that declares routes or extends another class, so
 *     a controller elsewhere can inherit through it;
 *   - each controller whose chain of same-file base classes ends at an
 *     imported class — the point {@link inheritedRoutesInFile} stops at;
 *   - the module's `export … from` statements, so an import that goes through
 *     a barrel still reaches the file that declares the class.
 *
 * Nothing here decides what is inherited: `resolveNestInheritedRoutes` does,
 * once it holds the facts of every file.
 */
export function extractNestInheritanceFacts(
  tree: Parser.Tree,
  filePath: string,
  parsedImports: readonly ParsedImport[],
  lineOffset = 0,
  bindings?: LexicalBindings,
): NestInheritanceFacts | undefined {
  if (/\.d\.[cm]?ts$/i.test(filePath)) return undefined;
  const { reexports, starExports } = runtimeReexports(parsedImports);
  let localExports: ReturnType<typeof exportedClassNames> | undefined;
  const exportsOf = () => (localExports ??= exportedClassNames(tree.rootNode));

  let classes: NestClassFacts[] = [];
  let controllers: NestOpenController[] = [];
  const text = tree.rootNode.text;
  const root = tree.rootNode;
  const decorators = decoratorImports(tree, filePath, text);
  // A module file has no route and extends nothing; only its decorator names it.
  const declaresModules = NEST_MODULE_HINT.test(text);
  const file = lazyFileScope(root, parsedImports, declaresModules);
  if (INHERITANCE_HINT.test(text) || decorators?.hasMethod || declaresModules) {
    const byName = file.byName();
    const anonymous = text.includes('default') ? anonymousDefaultClass(root) : undefined;
    if (byName.size > 0 || anonymous !== undefined) {
      const imports = file.imports();
      classes = classFacts(
        exportsOf,
        byName,
        anonymous,
        filePath,
        imports,
        lineOffset,
        file.moduleScope,
      );
      if (imports.size && (text.includes(CONTROLLER_HINT) || decorators?.hasController)) {
        controllers = openControllers(root, byName, filePath, imports, lineOffset);
      }
    }
  }
  const applications = applicationFacts(root, text, file.scope, bindings);

  // Even a file without controllers can make a star export ambiguous. Preserve
  // its runtime names so a class in another leaf cannot win by omission.
  const exported = text.includes('export')
    ? valueExportNames(tree.rootNode, parsedImports, exportsOf())
    : new Set<string>();
  if (!starExports.length) removeClassAndReexportNames(exported, classes, reexports);
  if (
    classes.length +
      controllers.length +
      reexports.length +
      starExports.length +
      exported.size +
      applications.length ===
    0
  )
    return undefined;
  return {
    classes,
    controllers,
    reexports,
    starExports,
    ...(exported.size ? { explicitValueExports: [...exported] } : {}),
    ...(applications.length ? { applications } : {}),
  };
}

function removeClassAndReexportNames(
  exported: Set<string>,
  classes: readonly NestClassFacts[],
  reexports: NestInheritanceFacts['reexports'],
): void {
  for (const cls of classes) {
    for (const name of cls.exportedAs) exported.delete(name);
  }
  for (const entry of reexports) exported.delete(entry.name);
}

/** The `export … from` statements of a module that survive to run time. */
function runtimeReexports(
  parsedImports: readonly ParsedImport[],
): Pick<NestInheritanceFacts, 'reexports' | 'starExports'> {
  const reexports: NestInheritanceFacts['reexports'][number][] = [];
  const starExports: string[] = [];
  for (const parsed of parsedImports) {
    if ('typeOnly' in parsed && parsed.typeOnly) continue;
    if (parsed.kind === 'reexport') {
      reexports.push({
        name: parsed.localName,
        source: parsed.targetRaw,
        imported: parsed.importedName,
      });
    } else if (parsed.kind === 'wildcard' && parsed.exportsOnly) {
      starExports.push(parsed.targetRaw);
    }
  }
  return { reexports, starExports };
}

/** Value exports that a star export cannot replace, including aliases of local bindings. */
function valueExportNames(
  root: Parser.SyntaxNode,
  parsedImports: readonly ParsedImport[],
  localExports: ReturnType<typeof exportedClassNames>,
): Set<string> {
  const remainingAliases = new Map(localExports.aliases);
  const exported = new Set<string>();
  for (const parsed of parsedImports) {
    if (parsed.kind === 'namespace' && parsed.exportsOnly && !parsed.typeOnly)
      exported.add(parsed.localName);
    if (
      (parsed.kind === 'alias' || parsed.kind === 'named') &&
      !parsed.typeOnly &&
      !parsed.exportsOnly &&
      parsed.localName === localExports.defaultExpression
    )
      exported.add('default');
  }
  for (const statement of root.namedChildren) {
    addStatementValueExports(statement, remainingAliases, exported);
  }
  return exported;
}

/** Adds the value names one top-level statement declares and exports, with their aliases. */
function addStatementValueExports(
  statement: Parser.SyntaxNode,
  remainingAliases: Map<string, string[]>,
  exported: Set<string>,
): void {
  const isExport = statement.type === 'export_statement';
  const declaration = isExport ? statement.childForFieldName('declaration') : statement;
  const isDefault = isExport && statement.children.some((child) => child.type === 'default');
  if (!declaration) {
    const value = exportValue(statement);
    if (isDefault && value && value.type !== 'identifier') exported.add('default');
    return;
  }
  for (const binding of declaredValueNames(declaration)) {
    const name = canonicalModuleExportName(binding.text);
    if (name === null) continue;
    if (isExport) exported.add(isDefault ? 'default' : name);
    addBindingAliases(exported, name, remainingAliases);
  }
}

function addBindingAliases(
  exported: Set<string>,
  name: string,
  remainingAliases: Map<string, string[]>,
): void {
  const aliases = remainingAliases.get(name);
  if (!aliases) return;
  for (const alias of aliases) exported.add(alias);
  // Multiple var declarations can share one binding and its public names.
  remainingAliases.delete(name);
}

/** The name nodes a declaration binds to run-time values. */
function declaredValueNames(declaration: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const names: Parser.SyntaxNode[] = [];
  if (declaration.type === 'lexical_declaration' || declaration.type === 'variable_declaration') {
    for (const binding of declaration.namedChildren) {
      names.push(...patternBindingNames(binding.childForFieldName('name')));
    }
  } else if (
    CLASS_DECLARATION_TYPES.has(declaration.type) ||
    declaration.type === 'function_declaration' ||
    declaration.type === 'generator_function_declaration' ||
    declaration.type === 'enum_declaration' ||
    declaration.type === 'internal_module'
  ) {
    const name = declaration.childForFieldName('name');
    if (name) names.push(name);
  }
  return names;
}

/**
 * What ties a class to an application: the prefixes of a controller, the lists
 * of a module. `scope` is given when the file may declare modules.
 */
function mountFacts(
  node: Parser.SyntaxNode,
  scope: NestFileScope | undefined,
): Pick<NestClassFacts, 'controllerPrefixes' | 'controllerVersions' | 'module'> {
  const controller = isControllerClass(node) ? readController(node) : undefined;
  const module = scope && nestModuleFacts(classDecorators(node), scope);
  if (!controller?.paths?.length) return module ? { module } : {};
  return {
    controllerPrefixes: controller.paths,
    ...(controller.versions === undefined ? {} : { controllerVersions: controller.versions }),
    ...(module ? { module } : {}),
  };
}

/**
 * The top-level classes of a file that declare routes, extend another class,
 * or are a `@Module()`; `scope` is given when the file may declare modules.
 * `anonymous` is the class of `export default class { … }`: it has no name to
 * be indexed under, and `default` is the one name another file imports it by.
 */
function classFacts(
  exportsOf: () => ReturnType<typeof exportedClassNames>,
  byName: ReadonlyMap<string, Parser.SyntaxNode | null>,
  anonymous: Parser.SyntaxNode | undefined,
  filePath: string,
  imports: ClassImports,
  lineOffset: number,
  scope?: NestFileScope,
): NestClassFacts[] {
  const out: NestClassFacts[] = [];
  // Read on the first class that needs it: most files with classes have none
  // that extends anything or declares a route.
  const exportIdentity = (name: string | undefined, node: Parser.SyntaxNode) => {
    if (name === undefined) return { exportedAs: ['default'] };
    const local = exportsOf();
    const canonical = canonicalModuleExportName(name) ?? name;
    const aliases = local.aliases.get(canonical) ?? [];
    const snapshot =
      local.defaultExpression === canonical ? { defaultExpression: true as const } : {};
    const binding = topLevelConstClass(node);
    if (binding) {
      return {
        name,
        ...snapshot,
        constExpression: true,
        exportedAs: binding.exported ? [...new Set([canonical, ...aliases])] : aliases,
      };
    }
    return { name, ...snapshot, exportedAs: aliases };
  };

  const candidates: Iterable<readonly [string | undefined, Parser.SyntaxNode | null]> =
    anonymous === undefined ? byName : [...byName, [undefined, anonymous]];
  for (const [name, node] of candidates) {
    if (node === null) continue;
    const routes: NestDecoratorRoute[] = [];
    const handlers = new Map<ExtractedDecoratorRoute, HandlerDeclaration>();
    collectClassRoutes(node, '', filePath, lineOffset, routes, { handlers });
    const base = baseRef(node, byName, imports);
    const mount = mountFacts(node, scope);
    if (routes.length === 0 && base === undefined && mount.module === undefined) continue;

    const names = new Set<string>();
    const readable = addPrototypeNames(node, names);
    out.push({
      ...exportIdentity(name, node),
      ...(base === undefined ? {} : { base }),
      ...mount,
      names: readable ? [...names] : null,
      routes: routes.flatMap((route) => {
        const handler = handlers.get(route);
        return route.handlerName === undefined || handler === undefined
          ? []
          : [
              {
                handlerName: route.handlerName,
                handlerRange: handler.range,
                ...(handler.key === prototypePropertyKey(route.handlerName)
                  ? {}
                  : { prototypeKey: handler.key }),
                httpMethod: route.httpMethod,
                decoratorName: route.decoratorName,
                routePath: route.routePath,
                ...(route.nestVersions === undefined ? {} : { versions: route.nestVersions }),
              },
            ];
      }),
    });
  }
  return out;
}

/**
 * The controllers of a file whose chain of same-file base classes ends at an
 * import.
 */
function openControllers(
  root: Parser.SyntaxNode,
  byName: ReadonlyMap<string, Parser.SyntaxNode | null>,
  filePath: string,
  imports: ClassImports,
  lineOffset: number,
): NestOpenController[] {
  const out: NestOpenController[] = [];
  const controllers: { node: Parser.SyntaxNode; prefix: string }[] = [];
  const declared = root.descendantsOfType([...CLASS_DECLARATION_TYPES, 'class']);
  for (const node of declared) {
    if (!isControllerClass(node)) continue;
    // Most controllers extend nothing; they are settled before any decorator is read.
    if (extendedClassIdentifier(node) === null) continue;
    // One open controller per mount path: each is mounted on its own, with
    // the routes its file already emits under that path as its claims.
    for (const prefix of readController(node)?.paths ?? []) controllers.push({ node, prefix });
  }
  const inherited = inheritedRoutesInFile(controllers, () => byName, filePath, lineOffset, imports);
  for (const { node, prefix } of controllers) {
    const emitted: NestDecoratorRoute[] = [];
    const open = inherited(node, prefix, emitted);
    if (!open) continue;
    const own: NestDecoratorRoute[] = [];
    collectClassRoutes(node, prefix, filePath, lineOffset, own);
    out.push({
      prefix,
      // The name, not the node: a decorator belongs to the class node unless
      // the class is exported, so the node does not start on a fixed line.
      lineNumber: (node.childForFieldName('name') ?? node).startPosition.row + 1 + lineOffset,
      ...(open.nested ? { nested: true } : {}),
      redeclared: [...open.redeclared],
      claimed: [
        ...new Set(
          [...own, ...emitted].map((route) =>
            nestRouteClaim(
              route.httpMethod,
              normalizeExtractedRoutePath(route.routePath, route.prefix ?? null),
              route.nestVersions,
            ),
          ),
        ),
      ],
      base: open.base,
    });
  }
  return out;
}

/** The class a declaration extends, as a reference another pass can follow. */
function baseRef(
  classNode: Parser.SyntaxNode,
  byName: ReadonlyMap<string, Parser.SyntaxNode | null>,
  imports: ClassImports,
): NestBaseRef | undefined {
  const baseName = extendedClassIdentifier(classNode)?.text;
  return baseName === undefined ? undefined : classRef(baseName, byName, imports);
}

/** A class named at module level, as a reference another pass can follow. */
function classRef(
  name: string,
  byName: ReadonlyMap<string, Parser.SyntaxNode | null>,
  imports: ClassImports,
): NestBaseRef | undefined {
  const local = byName.get(name);
  if (local === undefined) return imports.get(name);
  // `null` is a name this file declares twice or only in a nested scope.
  return local === null ? undefined : { local: name };
}

/**
 * The import that binds `localName`, when exactly one does and it survives to
 * run time. `import type` is erased and a namespace import is not a class, so
 * neither can be what a class extends.
 */
type ImportedBase = { source: string; name: string };
type ClassImports = ReadonlyMap<string, ImportedBase | undefined>;

function importedClasses(parsedImports: readonly ParsedImport[]): ClassImports {
  const bindings = new Map<string, ImportedBase | undefined>();
  for (const parsed of parsedImports) {
    // interpretTsImport maps a default import to an alias whose importedName is 'default'.
    if ((parsed.kind !== 'named' && parsed.kind !== 'alias') || parsed.exportsOnly) continue;
    const base =
      bindings.has(parsed.localName) || parsed.typeOnly
        ? undefined
        : { source: parsed.targetRaw, name: parsed.importedName };
    bindings.set(parsed.localName, base);
  }
  return bindings;
}

/** Runtime namespace imports (`import * as N from 'm'`) by local name; `undefined` if bound twice. */
function importedNamespaces(
  parsedImports: readonly ParsedImport[],
): ReadonlyMap<string, string | undefined> {
  const namespaces = new Map<string, string | undefined>();
  for (const parsed of parsedImports) {
    if (parsed.kind !== 'namespace' || parsed.exportsOnly || parsed.typeOnly) continue;
    namespaces.set(
      parsed.localName,
      namespaces.has(parsed.localName) ? undefined : parsed.targetRaw,
    );
  }
  return namespaces;
}

/**
 * The names a module exports each of its classes under, read from its
 * top-level `export` statements: `export class A`, `export default class A`,
 * `export { A, A as B }` and `export default A`. Statements with a source are
 * re-exports of another module and are read from the parsed imports instead.
 */
function exportedClassNames(root: Parser.SyntaxNode) {
  let defaultExpression: string | undefined;
  const exportedAs = new Map<string, string[]>();
  const add: AddClassExport = (className, exportName) => {
    if (className === undefined || exportName === undefined) return;
    const names = exportedAs.get(className) ?? [];
    names.push(exportName);
    exportedAs.set(className, names);
  };

  for (const statement of root.namedChildren) {
    if (statement.type !== 'export_statement') continue;
    if (statement.childForFieldName('source') !== null) continue;
    const snapshot = addStatementClassExports(statement, add);
    if (snapshot !== undefined) defaultExpression = snapshot;
  }
  return { aliases: exportedAs, defaultExpression };
}

type AddClassExport = (className: string | undefined, exportName: string | undefined) => void;

function exportValue(statement: Parser.SyntaxNode): Parser.SyntaxNode | null {
  let value = statement.childForFieldName('value');
  while (value?.type === 'parenthesized_expression') {
    value = value.namedChildren.find((child) => !child.isExtra) ?? null;
  }
  return value;
}

/** Reads one local `export` statement: a declaration, a default identifier or a clause. */
function addStatementClassExports(
  statement: Parser.SyntaxNode,
  add: AddClassExport,
): string | undefined {
  const isDefault = statement.children.some((child) => child.type === 'default');

  const declaration = statement.childForFieldName('declaration');
  if (declaration !== null) {
    if (!CLASS_DECLARATION_TYPES.has(declaration.type)) return;
    const binding = declaration.childForFieldName('name');
    const name = binding && canonicalModuleExportName(binding.text);
    if (name != null) add(name, isDefault ? 'default' : name);
    return;
  }
  const value = exportValue(statement);
  if (isDefault && value?.type === 'identifier') {
    const name = canonicalModuleExportName(value.text);
    if (name !== null) add(name, 'default');
    return name ?? undefined;
  }
  addClauseClassExports(statement, add);
}

/** Reads the specifiers of `export { A, A as B }`. */
function addClauseClassExports(statement: Parser.SyntaxNode, add: AddClassExport): void {
  for (const clause of statement.namedChildren) {
    if (clause.type !== 'export_clause') continue;
    for (const specifier of localExportSpecifiers(statement, clause)) {
      const name = canonicalModuleExportName(specifier.publicName.text);
      if (!specifier.typeOnly && name !== null) add(specifier.name, name);
    }
  }
}

/**
 * Modifiers that take a `method_definition` out of Nest's handler set.
 *
 * Nest's `RequestMapping` writes the handler onto the class PROTOTYPE's
 * `descriptor.value`, and `RouterExplorer` scans prototype instance methods for
 * that metadata. A `static` method lives on the constructor and is never
 * scanned; an accessor's descriptor carries `get`/`set` and no `value` to
 * register. A verb decorator on any of the three therefore mounts NOTHING, so a
 * route minted from one is a URL the app does not serve — the invented fact
 * this module refuses everywhere else.
 */
const NON_HANDLER_MODIFIERS: ReadonlySet<string> = new Set(['static', 'get', 'set']);

/** Longest entry above — the cheap gate that keeps `.trim()` off a method body. */
const LONGEST_NON_HANDLER_MODIFIER = 6;

/**
 * The `static`, `get` or `set` keyword that keeps Nest from registering this
 * `method_definition` as a request handler, or `undefined` for a real handler.
 *
 * Reads `children`, NOT `namedChildren`, and that is the whole difficulty:
 * `static`, `get` and `set` are ANONYMOUS tokens in all three grammars this
 * extractor runs under, so they never appear among named children. A static
 * method, a getter, a setter and a plain method expose the IDENTICAL
 * `namedChildren` (`property_identifier`, `formal_parameters`,
 * `statement_block`) — probed, not assumed — so the module's usual
 * `namedChildren` idiom cannot see the modifier at all and every one of the
 * three reads as an ordinary handler.
 *
 * Matches on child TEXT, not node type, and skips the `name` field — the same
 * two rules `hasKeyword` in `field-extractors/configs/helpers.ts` applies, and
 * that the TS/JS captures and method extractor already use for this question.
 * The text rule is load-bearing: `static` reaches the tree as an anonymous
 * token in some grammar versions and a keyword node in others, so a
 * `child.type === 'static'` test silently stops firing on a grammar bump — here
 * that would readmit exactly the phantom routes this function removes, with the
 * suite still green. Skipping `name` is what keeps a method literally called
 * `get()` or `static()` from reading as a modifier.
 *
 * Open-coded rather than calling `hasKeyword` three times, which was measured
 * at 13.96us per method against 4.30us here: that helper takes ONE keyword, so
 * three keywords is three full passes, and it calls `.text.trim()` on every
 * child including `statement_block` — the whole method body. `.some()` does not
 * rescue it, since a real handler matches nothing and pays all three. The
 * length guard keeps `.trim()` off a multi-KB body; no modifier exceeds it.
 *
 * The scan is bounded by one method's own children (a handful), so it is not
 * the uncached-getter trap {@link collectClassRoutes} documents — that one bites
 * when a PARENT's child list is re-marshalled once per member.
 */
function nonHandlerModifier(member: Parser.SyntaxNode): string | undefined {
  const nameId = member.childForFieldName('name')?.id;
  for (const child of member.children) {
    if (child.id === nameId || child.endIndex - child.startIndex > LONGEST_NON_HANDLER_MODIFIER)
      continue;
    const keyword = child.text.trim();
    if (NON_HANDLER_MODIFIERS.has(keyword)) return keyword;
  }
  return undefined;
}

/**
 * Add the names `classNode` puts on its PROTOTYPE — its methods and accessors
 * — and report whether all of them could be read. A static member lives on the
 * constructor, a field on the instance and a `#private` method in a namespace
 * of its own, so none of those is a prototype property a handler name can
 * meet. A computed key is one, under a name this file does not state: the
 * answer is then `false`, because what that member hides is unknown.
 */
function addPrototypeNames(classNode: Parser.SyntaxNode, names: Set<string>): boolean {
  const body = classNode.childForFieldName('body');
  if (!body) return true;
  for (const member of body.namedChildren) {
    if (member.type !== 'method_definition') continue;
    if (nonHandlerModifier(member) === 'static') continue;
    const nameNode = member.childForFieldName('name');
    if (nameNode === null || nameNode.type === 'private_property_identifier') continue;
    const name = prototypeName(nameNode);
    if (name === null) return false;
    names.add(name);
  }
  return true;
}

/**
 * The class a declaration extends, when the clause is a bare identifier.
 * `extends ns.Base` and `extends Mixin(Base)` return `null`: neither names a
 * class this file declares.
 */
function extendedClassIdentifier(classNode: Parser.SyntaxNode): Parser.SyntaxNode | null {
  for (const child of classNode.namedChildren) {
    if (child.type !== 'class_heritage') continue;
    // tree-sitter-typescript wraps the expression in an `extends_clause`;
    // tree-sitter-javascript puts it directly under `class_heritage`.
    const first = child.namedChild(0);
    const target = first?.type === 'extends_clause' ? first.namedChild(0) : first;
    return target?.type === 'identifier' ? target : null;
  }
  return null;
}

/**
 * The class of `export default class { … }`, when the file has one. It is a
 * class declaration without a name, and tree-sitter gives it the `class` node
 * of a class expression, in the statement's `value` field — a node type
 * {@link CLASS_DECLARATION_TYPES} leaves out, so {@link indexClassesByName}
 * never meets it. `export default class Base { … }` is a `class_declaration`
 * node and is indexed by name like any other.
 *
 * `export default abstract class { … }` stays out of reach: tree-sitter-typescript
 * has no rule for an abstract class without a name and yields an error node.
 */
function anonymousDefaultClass(root: Parser.SyntaxNode): Parser.SyntaxNode | undefined {
  for (const statement of root.namedChildren) {
    if (statement.type !== 'export_statement') continue;
    const value = statement.childForFieldName('value');
    if (value?.type === 'class') return value;
  }
  return undefined;
}

/** Whether `node` is that class: a `class` node, the value of an export statement. */
function isAnonymousDefaultClass(node: Parser.SyntaxNode): boolean {
  return (
    node.type === 'class' &&
    node.parent?.type === 'export_statement' &&
    node.parent.childForFieldName('value')?.startIndex === node.startIndex
  );
}

/** SWC legacy decorators can register this shape; tsc experimentalDecorators rejects it (TS1206). */
function topLevelConstClass(
  node: Parser.SyntaxNode,
): { name: string; exported: boolean } | undefined {
  if (node.type !== 'class') return undefined;
  const binding = node.parent;
  if (binding?.type !== 'variable_declarator' || binding.childForFieldName('value')?.id !== node.id)
    return undefined;
  const declaration = binding.parent;
  const statement = declaration?.parent;
  if (
    declaration?.type !== 'lexical_declaration' ||
    declaration.firstChild?.type !== 'const' ||
    (statement?.type !== 'program' &&
      !(statement?.type === 'export_statement' && statement.parent?.type === 'program'))
  )
    return undefined;
  const name = binding.childForFieldName('name');
  return name?.type === 'identifier'
    ? { name: name.text, exported: statement.type === 'export_statement' }
    : undefined;
}

function isControllerClass(node: Parser.SyntaxNode): boolean {
  return (
    CLASS_DECLARATION_TYPES.has(node.type) ||
    isAnonymousDefaultClass(node) ||
    topLevelConstClass(node) !== undefined
  );
}

function isTopLevelClass(node: Parser.SyntaxNode): boolean {
  const parent = node.parent;
  return (
    parent?.type === 'program' ||
    (parent?.type === 'export_statement' && parent.parent?.type === 'program') ||
    topLevelConstClass(node) !== undefined
  );
}

/**
 * The file's top-level classes by name. A name maps to `null` when a class of
 * that name is declared more than once, or only inside a function or
 * namespace: which declaration an `extends` clause reaches then depends on
 * scope, and following the wrong one would publish routes of an unrelated
 * class.
 */
function indexClassesByName(root: Parser.SyntaxNode): Map<string, Parser.SyntaxNode | null> {
  const byName = new Map<string, Parser.SyntaxNode | null>();
  for (const node of root.descendantsOfType([...CLASS_DECLARATION_TYPES, 'class'])) {
    const name =
      node.type === 'class' ? topLevelConstClass(node)?.name : node.childForFieldName('name')?.text;
    if (name === undefined) continue;
    byName.set(name, byName.has(name) || !isTopLevelClass(node) ? null : node);
  }
  return byName;
}

/**
 * Emit the routes `controller` inherits from the base classes declared in the
 * same file, under the controller's own prefix.
 *
 * Mirrors `MetadataScanner.getAllMethodNames`: Nest walks the prototype chain
 * from the controller up and keeps the FIRST declaration of each name, then
 * reads the route metadata off that one declaration. So a handler redeclared
 * lower in the chain replaces the base one — with the new route when it is
 * decorated, with no route at all when it is not — and an accessor of the same
 * name hides it as well. `redeclared` carries those names up the chain, and
 * the walk ends at the first class whose names cannot all be read.
 *
 * Returns where the chain LEAVES the file, when it does: the name it extends
 * next, which no class of this file declares, and the names redeclared so far.
 * Another file has to supply that class; this one cannot say more.
 */
function inheritedRoutesInFile(
  controllers: readonly { node: Parser.SyntaxNode }[],
  classes: () => ReadonlyMap<string, Parser.SyntaxNode | null>,
  filePath: string,
  lineOffset: number,
  imports?: ClassImports,
) {
  type Layer = {
    node: Parser.SyntaxNode;
    routes: MethodRoutes[];
    parent: Chain;
  };
  type External = { base: ImportedBase; nested: boolean };
  type Chain = Layer | External | undefined;

  const chains = new Map<number, Chain>();
  const ownRoutes = new Map<number, Layer['routes']>();
  const prototypes = new Map<number, Set<string> | null>();

  function namesOf(node: Parser.SyntaxNode) {
    let names = prototypes.get(node.id);
    if (names === undefined) {
      const found = new Set<string>();
      names = addPrototypeNames(node, found) ? found : null;
      prototypes.set(node.id, names);
    }
    return names;
  }

  function routesOf(node: Parser.SyntaxNode) {
    const cached = ownRoutes.get(node.id);
    if (cached) return cached;
    const routes: MethodRoutes[] = [];
    collectClassRoutes(node, '', filePath, lineOffset, [], { methods: routes });
    ownRoutes.set(node.id, routes);
    return routes;
  }

  function directBase(node: Parser.SyntaxNode): Parser.SyntaxNode | External | undefined {
    const target = extendedClassIdentifier(node);
    if (!target || !namesOf(node)) return undefined;
    const name = target.text;
    const nested = !isTopLevelClass(node);
    if (nested && !isModuleValueBinding(target, filePath, standaloneOwnership)) return undefined;
    const base = classes().get(name);
    if (base === undefined) {
      const imported = imports?.get(name);
      return imported && { base: imported, nested };
    }
    if (!base || (nested && topLevelConstClass(base) !== undefined)) return undefined;
    return base;
  }

  function withLayer(node: Parser.SyntaxNode, parent: Chain): Chain {
    // Facts only need local routes for a chain that really reaches an import.
    if (imports && !parent) return undefined;
    const routes = routesOf(node);
    return routes.length || (parent && namesOf(node)?.size) ? { node, routes, parent } : parent;
  }

  // Build each shared suffix once, from its oldest base back to the requesting
  // class. Empty suffixes collapse, so a chain of route-free classes costs
  // one visit per class. Keep names in their own layers until a controller
  // actually needs them. Copying the name set at every level is quadratic.
  function parentOf(controller: Parser.SyntaxNode): Chain {
    if (chains.has(controller.id)) return chains.get(controller.id);
    let node = controller;
    const path: Parser.SyntaxNode[] = [];
    const seen = new Set<number>();
    let parent: Chain;
    let cycle = false;
    for (;;) {
      if (chains.has(node.id)) {
        parent = chains.get(node.id);
        break;
      }
      path.push(node);
      seen.add(node.id);
      const base = directBase(node);
      if (!base) break;
      if ('base' in base) {
        parent = base;
        break;
      }
      if (seen.has(base.id)) {
        cycle = true;
        break;
      }
      node = base;
    }
    // A cycle has no context-independent end: retain the routes encountered
    // before the repeated class, without memoizing that truncated path.
    for (const child of path.reverse()) {
      if (child.id !== node.id) parent = withLayer(node, parent);
      if (!cycle) chains.set(child.id, parent);
      node = child;
    }
    return parent;
  }

  type Visible = { routes: Layer['routes']; external?: External; names: Set<string> };
  const shared = new Map<number, Visible>();

  function addVisible(visible: Visible, routes: Layer['routes'], names?: ReadonlySet<string>) {
    for (const method of routes) {
      if (!visible.names.has(method.key)) visible.routes.push(method);
    }
    if (names) for (const name of names) visible.names.add(name);
  }

  function visibleFrom(first: Layer): Visible {
    const prior = shared.get(first.node.id);
    if (prior) return prior;
    const visible: Visible = { routes: [], names: new Set() };
    let parent: Chain = first;
    while (parent && 'node' in parent) {
      const saved = shared.get(parent.node.id);
      if (saved) {
        addVisible(visible, saved.routes, saved.external && saved.names);
        parent = saved.external;
      } else {
        addVisible(visible, parent.routes, parent.parent && namesOf(parent.node));
        parent = parent.parent;
      }
    }
    if (parent && 'base' in parent) visible.external = parent;
    else visible.names.clear();
    if (chains.has(first.node.id)) shared.set(first.node.id, visible);
    return visible;
  }

  // Compute the branch points requested by these controllers before emitting
  // in source order. A controller referencing a deep base can appear before
  // the controllers referencing its ancestors. Cache shared suffixes from
  // base to derived, without making a flattened copy at every ancestor.
  const roots = new Map(controllers.map(({ node }) => [node.id, parentOf(node)]));
  const ordered = new Map<number, Layer>();
  const reused = new Set<number>();
  for (const root of roots.values()) {
    const path: Layer[] = [];
    let layer = root;
    while (layer && 'node' in layer && chains.has(layer.node.id)) {
      if (ordered.has(layer.node.id)) {
        reused.add(layer.node.id);
        break;
      }
      path.push(layer);
      layer = layer.parent;
    }
    for (const item of path.reverse()) ordered.set(item.node.id, item);
  }
  for (const [id, layer] of ordered) {
    if (reused.has(id)) visibleFrom(layer);
  }

  return (controller: Parser.SyntaxNode, prefix: string, out: ExtractedDecoratorRoute[]) => {
    const parent = roots.get(controller.id);
    if (!parent) return undefined;
    const names = namesOf(controller);
    if ('base' in parent) return { ...parent, redeclared: names };
    const visible = visibleFrom(parent);
    for (const method of visible.routes) {
      if (names.has(method.key)) continue;
      for (const route of method.routes) out.push({ ...route, prefix: prefix || null });
    }
    if (visible.external)
      return { ...visible.external, redeclared: new Set([...names, ...visible.names]) };
    return undefined;
  };
}

/**
 * The range of a method as the symbol table and the graph record it: the whole
 * `method_definition`, which starts below the decorators in TypeScript and at
 * the first one in JavaScript. Lines are 1-based and columns 0-based.
 */
function methodRange(member: Parser.SyntaxNode, lineOffset: number): Range {
  return {
    startLine: member.startPosition.row + 1 + lineOffset,
    startCol: member.startPosition.column,
    endLine: member.endPosition.row + 1 + lineOffset,
    endCol: member.endPosition.column,
  };
}

interface MethodRoutes {
  key: string;
  routes: ExtractedDecoratorRoute[];
}

interface PrototypeMethod {
  member?: Parser.SyntaxNode;
  mapping?: MethodMapping;
  /** The method's `@Version()`. */
  versions?: NestVersions;
}

/** A handler of the class body, with what its decorators declare. */
interface DecoratedMethod {
  member: Parser.SyntaxNode;
  mapping: MethodMapping;
  versions?: NestVersions;
}

interface MethodMapping {
  decorator: Parser.SyntaxNode;
  decoratorName: string;
  httpMethod: string;
}

function prototypeName(name: Parser.SyntaxNode): string | null {
  if (name.type === 'property_identifier' || name.type === 'identifier')
    return prototypePropertyKey(name.text);
  return literalMethodName(name) ?? null;
}

function methodMapping(decorators: Parser.SyntaxNode[]): MethodMapping | undefined {
  // Legacy decorators run bottom to top. The first request mapping in source
  // writes Nest's final method and path, even when its path cannot be read.
  for (const decorator of decorators) {
    if (decorator.namedChild(0)?.type !== 'call_expression') continue;
    const name = decoratorName(decorator);
    if (name === null) continue;
    const httpMethod = NEST_METHOD_DECORATORS.get(name);
    if (httpMethod !== undefined) return { decorator, decoratorName: name, httpMethod };
  }
}

/** Legacy request decorators attach metadata to the final prototype descriptor. */
function recordPrototypeMethod(
  methods: Map<string | number, PrototypeMethod>,
  member: Parser.SyntaxNode,
  pending: Parser.SyntaxNode[],
) {
  const modifier = nonHandlerModifier(member);
  if (modifier === 'static') return;
  const name = member.childForFieldName('name');
  const key = (name && prototypeName(name)) ?? member.id;
  const previous = methods.get(key);
  const decorators = modifier === undefined ? [...pending, ...leadingDecorators(member)] : [];
  const mapping = modifier === undefined ? methodMapping(decorators) : undefined;
  const versions = modifier === undefined ? methodVersions(decorators) : undefined;
  // TypeScript's legacy __decorate applies the earlier decorator to the final
  // prototype descriptor. Nest therefore serves the later method's body under
  // the earlier path, unless a later request decorator replaces that metadata.
  // A version is metadata of that same descriptor, and is carried the same
  // way; a later `@Version()` without a value clears it.
  const carried = versions === undefined ? previous?.versions : (versions ?? undefined);
  methods.set(key, {
    member: modifier === undefined ? member : undefined,
    mapping: mapping ?? previous?.mapping,
    ...(carried === undefined ? {} : { versions: carried }),
  });
}

function* decoratedMethods(body: Parser.SyntaxNode): Generator<DecoratedMethod> {
  // ONE forward pass over the body, accumulating the decorator run and flushing
  // it at each method. Calling `precedingDecorators` per method instead is
  // quadratic in methods-per-controller for a reason that is invisible in the
  // source: `namedChildren` is an UNCACHED getter in node-tree-sitter, so every
  // call re-marshals the entire class body into fresh JS objects before the
  // `findIndex`. Measured here, 800 methods cost 362ms (450us/method, up from
  // 42us/method at 50); a single pass is flat. `spring.ts` never had this
  // because a Java annotation is a child of the declaration it annotates.
  const pending: Parser.SyntaxNode[] = [];
  const methods = new Map<string | number, PrototypeMethod>();

  for (const member of body.namedChildren) {
    if (member.type === 'decorator') {
      pending.push(member);
      continue;
    }
    // Same reason as in `precedingDecorators`: a JSDoc block between a
    // decorator stack and its method must not hide the route (a real
    // controller shape, pinned by the suite). Known limitation of that skip: a
    // decorator ORPHANED by a commented-out handler is then absorbed onto the
    // NEXT method, minting a phantom route with the wrong handler. There is no
    // AST fix — an orphan followed by a comment is indistinguishable from a
    // stack whose method happens to be documented — and losing every
    // documented route is the worse trade, so it is made deliberately.
    if (member.type === 'comment') continue;

    // tree-sitter-javascript makes a method decorator a CHILD of the
    // `method_definition`, not a preceding sibling as in tree-sitter-typescript
    // — and this extractor is registered on the JavaScript provider too, which
    // already advertises `framework: 'nestjs'`. Reading only siblings meant
    // every `.js` Nest controller emitted nothing. On TypeScript the first
    // named child is the method name, so `leadingDecorators` contributes
    // nothing there and no route is collected twice.
    if (member.type === 'method_definition') recordPrototypeMethod(methods, member, pending);
    // Anything that is not a decorator or a comment ends the run — including
    // the method that just consumed it, so a decorated FIELD's stack is never
    // absorbed onto the method after it.
    pending.length = 0;
  }
  for (const { member, mapping, versions } of prototypeOrder(methods)) {
    if (member && mapping)
      yield { member, mapping, ...(versions === undefined ? {} : { versions }) };
  }
}

/** Nest scans Object.getOwnPropertyNames on each prototype, with array indices first. */
function* prototypeOrder(methods: ReadonlyMap<string | number, PrototypeMethod>) {
  const maxArrayIndex = 2 ** 32 - 2;
  const indices: Record<string, PrototypeMethod> = Object.create(null);
  const others: PrototypeMethod[] = [];
  for (const [key, method] of methods) {
    // Unknown computed keys use numeric tree-sitter IDs internally. Only a
    // known string name can be an ECMAScript array index.
    if (typeof key === 'string' && /^(?:0|[1-9]\d*)$/.test(key) && Number(key) <= maxArrayIndex)
      indices[key] = method;
    else others.push(method);
  }
  yield* Object.values(indices);
  yield* others;
}

interface HandlerDeclaration {
  key: string;
  range: Range;
}

type InheritedMethods = {
  methods?: MethodRoutes[];
  handlers?: Map<ExtractedDecoratorRoute, HandlerDeclaration>;
};

interface ClassRouteContext {
  filePath: string;
  prefix: string | null;
  lineOffset: number;
}

function collectClassRoutes(
  classNode: Parser.SyntaxNode,
  prefix: string,
  filePath: string,
  lineOffset: number,
  out: ExtractedDecoratorRoute[],
  inherited?: InheritedMethods,
): void {
  const body = classNode.childForFieldName('body');
  if (!body) return;
  const context = { filePath, prefix: prefix || null, lineOffset };
  for (const method of decoratedMethods(body)) {
    collectMethodRoutes(method, context, out, inherited);
  }
}

function collectMethodRoutes(
  { member, mapping, versions }: DecoratedMethod,
  { filePath, prefix, lineOffset }: ClassRouteContext,
  out: ExtractedDecoratorRoute[],
  inherited?: InheritedMethods,
): void {
  const name = member.childForFieldName('name');
  const literal = name && literalMethodName(name);
  const key = inherited && name ? (literal ?? prototypeName(name)) : null;
  if (inherited && key === null) return;
  // Literal methods are indexed by their value. Identifier symbols retain their spelling.
  const handlerName = literal ?? name?.text;
  const firstRoute = out.length;
  let range: Range | undefined;
  const rangeOf = () => (range ??= methodRange(member, lineOffset));
  for (const path of decoratorLiteralPaths(mapping.decorator) ?? []) {
    const route: NestDecoratorRoute = {
      httpMethod: mapping.httpMethod,
      decoratorName: mapping.decoratorName,
      // A pathless method mounts the controller root.
      routePath: path || '/',
      filePath,
      lineNumber: member.startPosition.row + 1 + lineOffset,
      prefix,
      ...(handlerName === undefined ? {} : { handlerName }),
      // The decorated declaration's position: another class in the file can
      // declare a method of the same name, which a name lookup cannot tell apart.
      handlerRange: rangeOf(),
      ...(versions === undefined ? {} : { nestVersions: versions }),
    };
    out.push(route);
    if (inherited?.handlers && key !== null)
      inherited.handlers.set(route, { key, range: rangeOf() });
  }
  if (inherited?.methods && firstRoute < out.length) {
    inherited.methods.push({ key: key, routes: out.slice(firstRoute) });
  }
}
