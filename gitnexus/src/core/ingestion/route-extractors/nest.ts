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
 * (`@Controller(['a', 'b'])`) is DECLINED rather than cross-multiplied over the
 * class's methods, again matching `spring.ts`: there an array-form class prefix
 * only ever suppresses the class, with the cross-product tracked in #2280.
 *
 * A controller also serves the handlers it INHERITS. Nest's `PathsExplorer`
 * reads method names off the whole prototype chain (`MetadataScanner
 * .getAllMethodNames`), so `class UsersController extends CrudController`
 * mounts every `@Get`/`@Post` of `CrudController` under the `users` prefix
 * even when the subclass body is empty. Those routes are emitted here for a
 * base class declared in the SAME file; see {@link collectInheritedRoutes}.
 * Where the chain leaves the file, {@link extractNestInheritanceFacts} records
 * what this file knows and `nest-inherited-routes.ts` joins the files.
 *
 * Known limitation: the URLs produced here are CONTROLLER-RELATIVE. A global
 * prefix (`app.setGlobalPrefix('api')`) and URI versioning are applied by the
 * bootstrap file, not by any decorator this file can see, so neither is
 * reflected — a route served at `/api/v1/venues/search` is stored as
 * `/venues/search`. The module's "drop rather than guess" floor is unavailable
 * for it: the evidence lives in a different file, so honouring it would mean
 * dropping every Nest route in every repo. `spring.ts` has the same hole for
 * `server.servlet.context-path`; `ExtractedDecoratorRoute.prefix` is the
 * channel a cross-file follow-up would use, the way FastAPI resolves its mount.
 */

import type Parser from 'tree-sitter';
import type { ParsedImport, Range } from 'gitnexus-shared';
import { canonicalModuleExportName } from '../utils/ecmascript-literals.js';
import { localExportSpecifiers } from '../ts-js-export-marker.js';
import { patternBindingNames } from './lexical-bindings.js';
import type { ExtractedDecoratorRoute } from '../workers/parse-worker.js';
import { plainString, propertyName } from './data-route-table.js';
import type {
  NestBaseRef,
  NestClassFacts,
  NestInheritanceFacts,
  NestOpenController,
} from './nest-inherited-routes.js';
import { normalizeExtractedRoutePath } from './route-path.js';
import { isDev } from '../utils/env.js';
import { logger } from '../../logger.js';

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

/**
 * Cheap parse-free gate. Every JS/TS file in every repo reaches this hook, so
 * skip the walk unless the file could plausibly declare a controller. A file
 * without the substring cannot produce a route here, because a `@Controller`
 * decorator is REQUIRED before any method decorator is believed (see below).
 */
const CONTROLLER_HINT = '@Controller';

/** The decorator's name — `Controller` for `@Controller('x')`, `Get` for `@Get()`. */
function decoratorName(decorator: Parser.SyntaxNode): string | null {
  const inner = decorator.namedChild(0);
  if (!inner) return null;
  // `@Get()` is a call_expression; a bare `@Injectable` is a plain identifier.
  if (inner.type === 'identifier') return inner.text;
  if (inner.type === 'call_expression') {
    const fn = inner.childForFieldName('function');
    return fn?.type === 'identifier' ? fn.text : null;
  }
  return null;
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
  const first = call.childForFieldName('arguments')?.namedChild(0);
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
  // `@Controller({ path: 'cats', version: '1' })` is the documented form for
  // URI/header versioning, and its path is a plain literal sitting right there.
  // Worth reading rather than dropping, because the asymmetry is severe: an
  // unreadable METHOD path costs one route, an unreadable PREFIX costs every
  // route on the class.
  if (node.type === 'object') {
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
      // Compared through `propertyName`, the same judge used to READ the key —
      // so `{ path: … }` and `{ 'path': … }` are one key and collide as
      // duplicates. Comparing raw key text instead makes them two distinct
      // keys, and `{ path: 'cats', 'path': 'dogs' }` silently mounts the loser.
      const name = propertyName(key);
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
    const path = values.get('path');
    // A missing `path` keeps the existing drop and must never read as `''`:
    // `@Controller({ version: '1' })` mounts at a prefix this decorator does
    // not state, and `''` would publish every one of its methods at the root.
    return path === undefined ? null : literalPaths(path);
  }

  // `array` is the node type in all three grammars this extractor runs under —
  // tree-sitter-typescript's `typescript` and `tsx`, and tree-sitter-javascript
  // — probed rather than assumed, because a name that differs in one of them
  // would silently restore the old drop for that grammar alone.
  if (node.type === 'array') {
    const paths: string[] = [];
    for (const element of node.namedChildren) {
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

  const value = plainString(node);
  return value === null ? null : [value];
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
 * The `@Controller(...)` prefix for a class, or undefined when it has none.
 * One string, not a list: a class-level array (`@Controller(['a', 'b'])`) is
 * DECLINED here, exactly as `spring.ts` declines an array-form
 * `@RequestMapping` — it detects the shape only to suppress the class, leaving
 * the prefix × method cross-product to #2280. Collapsing to `null` is that
 * suppression, and this parity is deliberate, not an oversight: the two
 * extractors solve the same shape and should not disagree about which half of
 * it is supported.
 */
function controllerPrefix(
  classNode: Parser.SyntaxNode,
  filePath: string,
): string | null | undefined {
  const controller = readController(classNode);
  // The single funnel for EVERY whole-controller drop — an unreadable
  // constant (`@Controller(ROUTES.VENUES)`), a multi-path array, an
  // unreadable array element, and an options object whose `path` another
  // member could override all read as null. Reporting at the refusal
  // sites instead would make the rarest cause the loudest, and leave the
  // motivating one from this module's own header silent.
  //
  // `isDev` at `info`, not `debug`: the logger's base level IS `info`, so
  // an isDev-gated `debug` is gated twice and stays silent in exactly the
  // dev run it exists for. Same shape the routes phase uses.
  if (controller?.prefix === null && isDev) {
    const shape = controller.decorator.text.replace(/\s+/g, ' ');
    logger.info(
      `🗺️ NestJS: dropped @Controller in ${filePath} — its prefix is not provable: ${
        shape.length > DROPPED_CONTROLLER_LOG_LIMIT
          ? `${shape.slice(0, DROPPED_CONTROLLER_LOG_LIMIT)}…`
          : shape
      }`,
    );
  }
  return controller?.prefix;
}

/** The `@Controller` decorator of a class and the prefix it states, read without reporting. */
function readController(
  classNode: Parser.SyntaxNode,
): { prefix: string | null; decorator: Parser.SyntaxNode } | undefined {
  for (const decorator of classDecorators(classNode)) {
    if (decoratorName(decorator) !== 'Controller') continue;
    const paths = decoratorLiteralPaths(decorator);
    // `@Controller([])` lands here too and needs no answer of its own: a
    // controller mounted at no path serves no route, so "emit nothing for this
    // class" is what both readings of it come to.
    return { prefix: paths?.length === 1 ? paths[0] : null, decorator };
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
  if (!tree.rootNode.text.includes(CONTROLLER_HINT)) return [];

  const out: ExtractedDecoratorRoute[] = [];

  // Built on the first controller that extends something, so a file of plain
  // controllers never pays for the lookup.
  let classIndex: ReadonlyMap<string, Parser.SyntaxNode | null> | undefined;
  const classes = () => (classIndex ??= indexClassesByName(tree.rootNode));

  const visit = (node: Parser.SyntaxNode): void => {
    if (isControllerClass(node)) {
      const prefix = controllerPrefix(node, filePath);
      // `undefined` — not a controller at all. `null` — a controller whose
      // prefix could not be read, so its routes' URLs are unknowable.
      if (prefix !== undefined) {
        if (prefix !== null) {
          collectClassRoutes(node, prefix, filePath, lineOffset, out);
          collectInheritedRoutes(node, prefix, filePath, lineOffset, out, classes);
        }
        return; // a controller's methods are handled here; don't re-walk them
      }
    }
    for (const child of node.namedChildren) visit(child);
  };

  visit(tree.rootNode);
  return out;
}

/**
 * Parse-free gate for {@link extractNestInheritanceFacts}, which every JS/TS
 * file reaches. A class matters there only when it extends something or
 * declares a route, so a file with neither word is skipped before any walk.
 */
const INHERITANCE_HINT = new RegExp(
  String.raw`\bextends\b|@(?:${[...NEST_METHOD_DECORATORS.keys()].join('|')})\b`,
);

/** A base class's own names hide nothing from itself; only computed keys drop out. */
const NOTHING_REDECLARED: ReadonlySet<string> = new Set();

/**
 * What this file contributes to routes inherited ACROSS files, or `undefined`
 * when it contributes nothing.
 *
 * Three kinds of fact, all plain data:
 *   - each top-level class that declares routes or extends another class, so
 *     a controller elsewhere can inherit through it;
 *   - each controller whose chain of same-file base classes ends at an
 *     imported class — the point {@link collectInheritedRoutes} stops at;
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
): NestInheritanceFacts | undefined {
  const { reexports, starExports } = runtimeReexports(parsedImports);

  let classes: NestClassFacts[] = [];
  let controllers: NestOpenController[] = [];
  const text = tree.rootNode.text;
  if (INHERITANCE_HINT.test(text)) {
    const root = tree.rootNode;
    const byName = indexClassesByName(root);
    const anonymous = text.includes('default') ? anonymousDefaultClass(root) : undefined;
    if (byName.size > 0 || anonymous !== undefined) {
      classes = classFacts(root, byName, anonymous, filePath, parsedImports, lineOffset);
    }
    if ((byName.size > 0 || anonymous !== undefined) && text.includes(CONTROLLER_HINT)) {
      controllers = openControllers(root, byName, filePath, parsedImports, lineOffset);
    }
  }

  if (classes.length + controllers.length + reexports.length + starExports.length === 0)
    return undefined;

  const explicitValueExports = starExports.length
    ? barrelValueExports(tree.rootNode, parsedImports)
    : [];
  return {
    classes,
    controllers,
    reexports,
    starExports,
    ...(explicitValueExports.length ? { explicitValueExports } : {}),
  };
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
function barrelValueExports(
  root: Parser.SyntaxNode,
  parsedImports: readonly ParsedImport[],
): string[] {
  const aliases = exportedClassNames(root);
  const exported = new Set<string>();
  for (const parsed of parsedImports) {
    if (parsed.kind === 'namespace' && parsed.exportsOnly && !parsed.typeOnly)
      exported.add(parsed.localName);
  }
  for (const statement of root.namedChildren) {
    addStatementValueExports(statement, aliases, exported);
  }
  return [...exported];
}

/** Adds the value names one top-level statement declares and exports, with their aliases. */
function addStatementValueExports(
  statement: Parser.SyntaxNode,
  aliases: ReadonlyMap<string, string[]>,
  exported: Set<string>,
): void {
  const isExport = statement.type === 'export_statement';
  const declaration = isExport ? statement.childForFieldName('declaration') : statement;
  if (!declaration) return;
  const namedExport = isExport && !statement.children.some((child) => child.type === 'default');
  for (const binding of declaredValueNames(declaration)) {
    const name = canonicalModuleExportName(binding.text);
    if (name === null) continue;
    if (namedExport) exported.add(name);
    for (const alias of aliases.get(name) ?? []) exported.add(alias);
  }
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
 * The top-level classes of a file that declare routes or extend another class.
 * `anonymous` is the class of `export default class { … }`: it has no name to
 * be indexed under, and `default` is the one name another file imports it by.
 */
function classFacts(
  root: Parser.SyntaxNode,
  byName: ReadonlyMap<string, Parser.SyntaxNode | null>,
  anonymous: Parser.SyntaxNode | undefined,
  filePath: string,
  parsedImports: readonly ParsedImport[],
  lineOffset: number,
): NestClassFacts[] {
  const out: NestClassFacts[] = [];
  // Read on the first class that needs it: most files with classes have none
  // that extends anything or declares a route.
  let exportedAs: ReadonlyMap<string, string[]> | undefined;
  const exportIdentity = (name: string | undefined, node: Parser.SyntaxNode) => {
    if (name === undefined) return { exportedAs: ['default'] };
    exportedAs ??= exportedClassNames(root);
    const aliases = exportedAs.get(name) ?? [];
    if (exportedConstClassName(node) !== undefined) {
      return { name, constExpression: true, exportedAs: [...new Set([name, ...aliases])] };
    }
    return { name, exportedAs: aliases };
  };

  const candidates: Iterable<readonly [string | undefined, Parser.SyntaxNode | null]> =
    anonymous === undefined ? byName : [...byName, [undefined, anonymous]];
  for (const [name, node] of candidates) {
    if (node === null) continue;
    const routes: ExtractedDecoratorRoute[] = [];
    const handlerRanges = new Map<ExtractedDecoratorRoute, Range>();
    collectClassRoutes(node, '', filePath, lineOffset, routes, NOTHING_REDECLARED, handlerRanges);
    const base = baseRef(node, byName, parsedImports);
    if (routes.length === 0 && base === undefined) continue;

    const names = new Set<string>();
    const readable = addPrototypeNames(node, names);
    out.push({
      ...exportIdentity(name, node),
      ...(base === undefined ? {} : { base }),
      names: readable ? [...names] : null,
      routes: routes.flatMap((route) => {
        const handlerRange = handlerRanges.get(route);
        return route.handlerName === undefined || handlerRange === undefined
          ? []
          : [
              {
                handlerName: route.handlerName,
                handlerRange,
                httpMethod: route.httpMethod,
                decoratorName: route.decoratorName,
                routePath: route.routePath,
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
  parsedImports: readonly ParsedImport[],
  lineOffset: number,
): NestOpenController[] {
  const out: NestOpenController[] = [];
  const declared = root.descendantsOfType([...CLASS_DECLARATION_TYPES, 'class']);
  for (const node of declared) {
    if (!isControllerClass(node)) continue;
    // Most controllers extend nothing; they are settled before any decorator is read.
    if (extendedClassName(node) === null) continue;
    const prefix = readController(node)?.prefix;
    if (typeof prefix !== 'string') continue;
    // The same two calls `extractNestRoutes` makes, into a scratch list: what
    // the file already emits for this controller, and where its chain leaves.
    const emitted: ExtractedDecoratorRoute[] = [];
    collectClassRoutes(node, prefix, filePath, lineOffset, emitted);
    const open = collectInheritedRoutes(node, prefix, filePath, lineOffset, emitted, () => byName);
    const base = open && importedClass(parsedImports, open.baseName);
    if (!open || !base) continue;
    out.push({
      prefix,
      // The name, not the node: a decorator belongs to the class node unless
      // the class is exported, so the node does not start on a fixed line.
      lineNumber: (node.childForFieldName('name') ?? node).startPosition.row + 1 + lineOffset,
      ...(open.nested ? { nested: true } : {}),
      redeclared: [...open.redeclared],
      claimed: [
        ...new Set(
          emitted.map(
            (route) =>
              `${route.httpMethod} ${normalizeExtractedRoutePath(route.routePath, route.prefix ?? null)}`,
          ),
        ),
      ],
      base,
    });
  }
  return out;
}

/** The class a declaration extends, as a reference another pass can follow. */
function baseRef(
  classNode: Parser.SyntaxNode,
  byName: ReadonlyMap<string, Parser.SyntaxNode | null>,
  parsedImports: readonly ParsedImport[],
): NestBaseRef | undefined {
  const baseName = extendedClassName(classNode);
  if (baseName === null) return undefined;
  const local = byName.get(baseName);
  if (local === undefined) return importedClass(parsedImports, baseName);
  // `null` is a name this file declares twice or only in a nested scope.
  return local === null ? undefined : { local: baseName };
}

/**
 * The import that binds `localName`, when exactly one does and it survives to
 * run time. `import type` is erased and a namespace import is not a class, so
 * neither can be what a class extends.
 */
function importedClass(
  parsedImports: readonly ParsedImport[],
  localName: string,
): { source: string; name: string } | undefined {
  let found: { source: string; name: string } | undefined;
  for (const parsed of parsedImports) {
    if (parsed.kind !== 'named' && parsed.kind !== 'alias') continue;
    if (parsed.localName !== localName || parsed.exportsOnly) continue;
    if (found !== undefined) return undefined;
    if ('typeOnly' in parsed && parsed.typeOnly) return undefined;
    found = { source: parsed.targetRaw, name: parsed.importedName };
  }
  return found;
}

/**
 * The names a module exports each of its classes under, read from its
 * top-level `export` statements: `export class A`, `export default class A`,
 * `export { A, A as B }` and `export default A`. Statements with a source are
 * re-exports of another module and are read from the parsed imports instead.
 */
function exportedClassNames(root: Parser.SyntaxNode): Map<string, string[]> {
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
    addStatementClassExports(statement, add);
  }
  return exportedAs;
}

type AddClassExport = (className: string | undefined, exportName: string | undefined) => void;

/** Reads one local `export` statement: a declaration, a default identifier or a clause. */
function addStatementClassExports(statement: Parser.SyntaxNode, add: AddClassExport): void {
  const isDefault = statement.children.some((child) => child.type === 'default');

  const declaration = statement.childForFieldName('declaration');
  if (declaration !== null) {
    if (!CLASS_DECLARATION_TYPES.has(declaration.type)) return;
    const name = declaration.childForFieldName('name')?.text;
    add(name, isDefault ? 'default' : name);
    return;
  }
  const value = statement.childForFieldName('value');
  if (isDefault && value?.type === 'identifier') {
    add(value.text, 'default');
    return;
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
  const nameNode = member.childForFieldName('name');
  for (const child of member.children) {
    if (child === nameNode) continue;
    const text = child.text;
    if (text.length > LONGEST_NON_HANDLER_MODIFIER) continue;
    const keyword = text.trim();
    if (NON_HANDLER_MODIFIERS.has(keyword)) return keyword;
  }
  return undefined;
}

/** Whether Nest could register this `method_definition` as a request handler. */
function isRequestHandler(member: Parser.SyntaxNode): boolean {
  return nonHandlerModifier(member) === undefined;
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
    const name = propertyName(nameNode);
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
function extendedClassName(classNode: Parser.SyntaxNode): string | null {
  for (const child of classNode.namedChildren) {
    if (child.type !== 'class_heritage') continue;
    // tree-sitter-typescript wraps the expression in an `extends_clause`;
    // tree-sitter-javascript puts it directly under `class_heritage`.
    const first = child.namedChild(0);
    const target = first?.type === 'extends_clause' ? first.namedChild(0) : first;
    return target?.type === 'identifier' ? target.text : null;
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
function exportedConstClassName(node: Parser.SyntaxNode): string | undefined {
  if (node.type !== 'class') return undefined;
  const binding = node.parent;
  if (binding?.type !== 'variable_declarator' || binding.childForFieldName('value')?.id !== node.id)
    return undefined;
  const declaration = binding.parent;
  const statement = declaration?.parent;
  if (
    declaration?.type !== 'lexical_declaration' ||
    declaration.firstChild?.type !== 'const' ||
    statement?.type !== 'export_statement' ||
    statement.parent?.type !== 'program'
  )
    return undefined;
  const name = binding.childForFieldName('name');
  return name?.type === 'identifier' ? name.text : undefined;
}

function isControllerClass(node: Parser.SyntaxNode): boolean {
  return (
    CLASS_DECLARATION_TYPES.has(node.type) ||
    isAnonymousDefaultClass(node) ||
    exportedConstClassName(node) !== undefined
  );
}

function isTopLevelClass(node: Parser.SyntaxNode): boolean {
  const parent = node.parent;
  return (
    parent?.type === 'program' ||
    (parent?.type === 'export_statement' && parent.parent?.type === 'program') ||
    exportedConstClassName(node) !== undefined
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
      node.type === 'class' ? exportedConstClassName(node) : node.childForFieldName('name')?.text;
    if (name === undefined || (node.type === 'class' && readController(node) === undefined))
      continue;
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
function collectInheritedRoutes(
  controller: Parser.SyntaxNode,
  prefix: string,
  filePath: string,
  lineOffset: number,
  out: ExtractedDecoratorRoute[],
  classes: () => ReadonlyMap<string, Parser.SyntaxNode | null>,
): { baseName: string; redeclared: ReadonlySet<string>; nested: boolean } | undefined {
  const redeclared = new Set<string>();
  // A chain that loops (`A extends B`, `B extends A`) cannot run, but the
  // indexer still has to finish on it. Classes are told apart by position.
  const walked = new Set<number>([controller.startIndex]);

  let current = controller;
  for (;;) {
    const baseName = extendedClassName(current);
    if (baseName === null) return undefined;
    const base = classes().get(baseName);
    if (base === null || (base !== undefined && walked.has(base.startIndex))) return undefined;
    // Without lexical resolution, a nested class may extend a shadowing local binding.
    if (base && exportedConstClassName(base) !== undefined && !isTopLevelClass(current))
      return undefined;

    if (!addPrototypeNames(current, redeclared)) return undefined;
    if (base === undefined) return { baseName, redeclared, nested: !isTopLevelClass(current) };
    walked.add(base.startIndex);
    collectClassRoutes(base, prefix, filePath, lineOffset, out, redeclared);
    current = base;
  }
}

/**
 * Whether a base-class member is out of reach for the controller: a class
 * lower in the chain declares the same name, or the member's own name is a
 * computed key, which cannot be compared with those declarations at all.
 */
function isRedeclared(member: Parser.SyntaxNode, redeclared?: ReadonlySet<string>): boolean {
  if (redeclared === undefined) return false;
  const nameNode = member.childForFieldName('name');
  const name = nameNode === null ? null : propertyName(nameNode);
  return name === null || redeclared.has(name);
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

function collectClassRoutes(
  classNode: Parser.SyntaxNode,
  prefix: string,
  filePath: string,
  lineOffset: number,
  out: ExtractedDecoratorRoute[],
  /** Handler names a subclass already declares; set only for a base class. */
  redeclared?: ReadonlySet<string>,
  /** Filled with the range of each route's handler, for the caller that asks. */
  handlerRanges?: Map<ExtractedDecoratorRoute, Range>,
): void {
  const body = classNode.childForFieldName('body');
  if (!body) return;
  const isConstExpression = exportedConstClassName(classNode) !== undefined;
  const expressionHandlerRange = (member: Parser.SyntaxNode) =>
    isConstExpression ? { handlerRange: methodRange(member, lineOffset) } : {};

  // ONE forward pass over the body, accumulating the decorator run and flushing
  // it at each method. Calling `precedingDecorators` per method instead is
  // quadratic in methods-per-controller for a reason that is invisible in the
  // source: `namedChildren` is an UNCACHED getter in node-tree-sitter, so every
  // call re-marshals the entire class body into fresh JS objects before the
  // `findIndex`. Measured here, 800 methods cost 362ms (450us/method, up from
  // 42us/method at 50); a single pass is flat. `spring.ts` never had this
  // because a Java annotation is a child of the declaration it annotates.
  const pending: Parser.SyntaxNode[] = [];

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
    //
    // A static member, a getter and a setter are decorated exactly like a
    // handler and registered as none, so they contribute no decorators (see
    // `isRequestHandler`). They still fall THROUGH to the `pending.length = 0`
    // below rather than `continue` past it: skipping the clear would hand their
    // decorator run to the next method, trading a phantom route for a
    // misattributed one — the strictly worse of the two, since it corrupts a
    // route that is otherwise correct.
    const decorators =
      member.type === 'method_definition' &&
      isRequestHandler(member) &&
      !isRedeclared(member, redeclared)
        ? [...pending, ...leadingDecorators(member)]
        : [];
    for (const decorator of decorators) {
      const name = decoratorName(decorator);
      if (name === null) continue;
      const httpMethod = NEST_METHOD_DECORATORS.get(name);
      if (httpMethod === undefined) continue;

      const routePaths = decoratorLiteralPaths(decorator);
      if (routePaths === null) continue; // unreadable → skip

      const handlerName = member.childForFieldName('name')?.text;

      // One route per path. `@Get(['a', 'b'])` mounts the handler at both, and
      // everything else about the two is identical — same verb, same handler,
      // same line — so the loop is the whole of the multi-path support. An
      // empty array falls out as zero iterations without a special case.
      for (const routePath of routePaths) {
        const route: ExtractedDecoratorRoute = {
          filePath,
          // A pathless `@Get()` is the controller's index route and carries no
          // segment of its own. Emit '/' rather than '': `claim()` in
          // call-processor short-circuits on a falsy routePath, so an empty
          // string would still produce the Route node but silently lose its
          // handler symbol — the route would exist with nothing attached to it.
          // Both spellings normalize to the same URL against the prefix.
          routePath: routePath === '' ? '/' : routePath,
          httpMethod,
          decoratorName: name,
          lineNumber: member.startPosition.row + 1 + lineOffset,
          prefix: prefix === '' ? null : prefix,
          ...(handlerName === undefined ? {} : { handlerName }),
          ...expressionHandlerRange(member),
        };
        out.push(route);
        handlerRanges?.set(route, methodRange(member, lineOffset));
      }
    }

    // Anything that is not a decorator or a comment ends the run — including
    // the method that just consumed it, so a decorated FIELD's stack is never
    // absorbed onto the method after it.
    pending.length = 0;
  }
}
