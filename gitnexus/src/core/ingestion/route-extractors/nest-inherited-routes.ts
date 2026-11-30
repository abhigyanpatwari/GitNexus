/**
 * NestJS routes a controller inherits from a base class in ANOTHER file.
 *
 * `nest.ts` reads one file at a time. It emits a controller's own routes and
 * those of the base classes declared beside it, and stops where the `extends`
 * chain leaves the file. The shared `CrudController` that a dozen controllers
 * extend lives in a file of its own, so that stop is the common case, and each
 * of those controllers reaches the graph with only the routes it adds.
 *
 * What a file can say on its own is recorded as {@link NestInheritanceFacts}:
 * its classes, and each controller left open at an imported base. This module
 * joins them once every file has been read, following the chain the way Nest
 * does at runtime (`MetadataScanner.getAllMethodNames`): from the controller
 * up, keeping the first declaration of each handler name.
 *
 * An import is followed only when it resolves to ONE file and that file
 * exports ONE class under the imported name, directly or through `export …
 * from` barrels. Anything else — a package outside the repository, a namespace
 * import, two candidates — ends the chain: the routes above it stay missing,
 * which is recoverable, where routes taken from the wrong class are not.
 *
 * An inherited route belongs to the CONTROLLER's file, not to the file that
 * declares the handler. An incremental write replaces the rows of the files
 * that changed and of the files that import them; the controller imports its
 * base class, so its rows are rewritten when either file changes. Rows hung on
 * the base file would outlive a controller that stops extending it. The handler
 * is still the base method: `handlerFilePath` tells the name lookup which file
 * declares it, and `handlerRange` which declaration of that file it is, since
 * another class there may use the same method name.
 */

import type { Range } from 'gitnexus-shared';
import type { ExtractedDecoratorRoute } from '../workers/parse-worker.js';
import { normalizeExtractedRoutePath } from './route-path.js';

/** The class a declaration extends: one of the same file, or an imported one. */
export type NestBaseRef =
  | { readonly local: string }
  | { readonly source: string; readonly name: string };

/** A route a class declares on an instance method, before any controller prefix. */
export interface NestInheritableRoute {
  readonly handlerName: string;
  /** Range of the handler's declaration, the one the symbol table records for the method. */
  readonly handlerRange: Range;
  readonly httpMethod: string;
  readonly decoratorName: string;
  readonly routePath: string;
}

/** A top-level class that declares routes or extends another class. */
export interface NestClassFacts {
  /** Absent for `export default class { … }`, which only its export reaches. */
  readonly name?: string;
  /** Names the module exports it under; `default` for a default export. */
  readonly exportedAs: readonly string[];
  /** A directly exported immutable class expression; its name is a lexical binding. */
  readonly constExpression?: boolean;
  readonly base?: NestBaseRef;
  /**
   * Method and accessor names on its prototype, which hide a base handler of
   * the same name. `null` when a computed key makes the list unknowable.
   */
  readonly names: readonly string[] | null;
  readonly routes: readonly NestInheritableRoute[];
}

/** A controller whose chain of same-file base classes ends at an import. */
export interface NestOpenController {
  readonly prefix: string;
  /** The unresolved extends reference is nested and could shadow an exported const. */
  readonly nested?: boolean;
  /** Line of the class name, 1-based. */
  readonly lineNumber: number;
  /** Names declared by the controller and the same-file classes already walked. */
  readonly redeclared: readonly string[];
  /** `METHOD /url` of the routes its own file already emits for it. */
  readonly claimed: readonly string[];
  readonly base: { readonly source: string; readonly name: string };
}

/** What one file contributes. Plain data: it crosses the worker and cache boundary. */
export interface NestInheritanceFacts {
  readonly classes: readonly NestClassFacts[];
  readonly controllers: readonly NestOpenController[];
  /** `export { imported as name } from 'source'`. */
  readonly reexports: readonly {
    readonly name: string;
    readonly source: string;
    readonly imported: string;
  }[];
  /** Sources of `export * from 'source'`. */
  readonly starExports: readonly string[];
  /** Local runtime exports that take precedence over this file's star exports. */
  readonly explicitValueExports?: readonly string[];
}

interface ResolvedClass {
  readonly filePath: string;
  readonly facts: NestClassFacts;
}

/** What following an import or a re-export reads. */
interface ExportLookup {
  readonly byFile: ReadonlyMap<string, NestInheritanceFacts>;
  /** The one file a module specifier resolves to, when it resolves to exactly one. */
  readonly targetOf: (fromFile: string, source: string) => string | undefined;
  /** Many controllers import the same base through the same barrel. */
  readonly resolved: Map<string, ResolvedClass | undefined>;
}

type InheritedRoute = ExtractedDecoratorRoute & { readonly url: string };

/**
 * The class `filePath` exports under `name`. `undefined` when it exports
 * none; `null` when the name is ambiguous or explicitly bound to an
 * unrecognized value.
 */
function exportedClass(
  lookup: ExportLookup,
  filePath: string,
  name: string,
  seen: Set<string>,
): ResolvedClass | null | undefined {
  const key = `${filePath}\0${name}`;
  // Barrels can re-export each other; each is asked for a name once.
  if (seen.has(key)) return undefined;
  seen.add(key);
  const facts = lookup.byFile.get(filePath);
  if (!facts) return undefined;

  const declared = facts.classes.filter((cls) => cls.exportedAs.includes(name));
  if (declared.length > 1) return null;
  if (declared.length === 1) return { filePath, facts: declared[0] };

  const named = facts.reexports.filter((reexport) => reexport.name === name);
  if (named.length > 1) return null;
  if (named.length === 1) {
    const target = lookup.targetOf(filePath, named[0].source);
    return target === undefined
      ? undefined
      : exportedClass(lookup, target, named[0].imported, seen);
  }

  if (facts.explicitValueExports?.includes(name)) return null;
  // `export *` forwards every name except `default`.
  if (name === 'default') return undefined;
  return starExportedClass(lookup, filePath, facts.starExports, name, seen);
}

/** The one class the `export *` statements of `filePath` forward under `name`. */
function starExportedClass(
  lookup: ExportLookup,
  filePath: string,
  starExports: readonly string[],
  name: string,
  seen: Set<string>,
): ResolvedClass | null | undefined {
  let found: ResolvedClass | undefined;
  for (const source of starExports) {
    const target = lookup.targetOf(filePath, source);
    if (target === undefined) continue;
    const hit = exportedClass(lookup, target, name, seen);
    if (hit === null) return null;
    if (hit === undefined) continue;
    if (found !== undefined && found.facts !== hit.facts) return null;
    found = hit;
  }
  return found;
}

/** The class a base reference of `filePath` leads to. */
function followBase(
  lookup: ExportLookup,
  filePath: string,
  ref: NestBaseRef | undefined,
): ResolvedClass | undefined {
  if (ref === undefined) return undefined;
  if ('local' in ref) {
    const facts = lookup.byFile.get(filePath)?.classes.find((cls) => cls.name === ref.local);
    return facts ? { filePath, facts } : undefined;
  }
  const target = lookup.targetOf(filePath, ref.source);
  if (target === undefined) return undefined;
  const key = `${target}\0${ref.name}`;
  if (!lookup.resolved.has(key)) {
    lookup.resolved.set(key, exportedClass(lookup, target, ref.name, new Set()) ?? undefined);
  }
  return lookup.resolved.get(key);
}

/** Adds the routes one controller inherits, walking its base classes from the nearest up. */
function addInheritedRoutes(
  lookup: ExportLookup,
  filePath: string,
  controller: NestOpenController,
  routes: Map<string, InheritedRoute>,
): void {
  const prefix = controller.prefix === '' ? null : controller.prefix;
  const redeclared = new Set(controller.redeclared);
  // Nest registers a controller's handlers from the controller up, and the
  // first handler registered for a verb and URL is the one that answers.
  const claimed = new Set(controller.claimed);
  const walked = new Set<NestClassFacts>();

  let base = followBase(lookup, filePath, controller.base);
  while (base !== undefined && !walked.has(base.facts)) {
    if (walked.size === 0 && controller.nested && base.facts.constExpression) break;
    walked.add(base.facts);
    const inherited = base.facts.routes.filter((route) => !redeclared.has(route.handlerName));
    for (const route of inherited) {
      const url = normalizeExtractedRoutePath(route.routePath, prefix);
      const claim = `${route.httpMethod} ${url}`;
      if (claimed.has(claim)) continue;
      claimed.add(claim);
      routes.set(`${filePath}\0${controller.lineNumber}\0${claim}`, {
        filePath,
        routePath: route.routePath,
        httpMethod: route.httpMethod,
        decoratorName: route.decoratorName,
        lineNumber: controller.lineNumber,
        prefix,
        handlerName: route.handlerName,
        handlerFilePath: base.filePath,
        handlerRange: route.handlerRange,
        url,
      });
    }
    if (base.facts.names === null) break;
    for (const name of base.facts.names) redeclared.add(name);
    base = followBase(lookup, base.filePath, base.facts.base);
  }
}

export function resolveNestInheritedRoutes(
  files: readonly { readonly filePath: string; readonly facts: NestInheritanceFacts }[],
  resolveImportTargets: (fromFile: string, moduleSpecifier: string) => readonly string[],
): ExtractedDecoratorRoute[] {
  const lookup: ExportLookup = {
    byFile: new Map(files.map((file) => [file.filePath, file.facts])),
    targetOf: (fromFile, source) => {
      const targets = resolveImportTargets(fromFile, source);
      return targets.length === 1 ? targets[0] : undefined;
    },
    resolved: new Map(),
  };

  const routes = new Map<string, InheritedRoute>();
  for (const { filePath, facts } of files) {
    for (const controller of facts.controllers) {
      addInheritedRoutes(lookup, filePath, controller, routes);
    }
  }

  // Fact order follows worker scheduling; the output must not.
  return [...routes.values()]
    .sort(
      (left, right) =>
        left.filePath.localeCompare(right.filePath) ||
        left.lineNumber - right.lineNumber ||
        left.url.localeCompare(right.url) ||
        left.httpMethod.localeCompare(right.httpMethod),
    )
    .map(({ url: _url, ...route }) => route);
}
