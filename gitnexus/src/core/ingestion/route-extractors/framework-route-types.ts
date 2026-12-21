import type { ExtractedDecoratorRoute } from '../workers/parse-worker.js';

/**
 * A fold outside portable Express syntax can still prove a Hono path. `rejected-literal` marks
 * paths written as string literals of which at least one is rejected by Express 5 (`hono` holds
 * them as written). `throws` marks a path read before the declaration that holds it has run: the
 * registration throws under every framework, so nothing chained after it runs.
 */
export type FrameworkPaths =
  | string[]
  | {
      hono: string[];
      express: 'unknown' | 'unverified' | 'optional-parameter' | 'rejected-literal' | 'throws';
    };

/** Provider-private facts. Only JSON values cross the worker/cache boundary. */
export type FrameworkExpression =
  | { kind: 'unknown' }
  /**
   * A function value. `fn` identifies it and `params` holds each parameter's
   * binding id (null for a destructured or rest parameter), so a registration
   * on a parameter can be resolved from the function's call sites.
   */
  | { kind: 'handler'; fn?: string; params?: (string | null)[] }
  | { kind: 'array'; elements: FrameworkExpression[] }
  | { kind: 'binding'; id: string }
  | { kind: 'import'; source: string; name: string }
  | { kind: 'member'; object: FrameworkExpression; name: string }
  /**
   * A module-scope `const` whose value the provider folds to a route path,
   * classified exactly as a registration reading the same constant in its own file would be. It
   * only ever reaches a registration in another file through an import (#4111 follow-up).
   */
  | { kind: 'path'; paths: FrameworkPaths }
  | {
      kind: 'call';
      id: string;
      callee: FrameworkExpression;
      construct: boolean;
      argumentCount: number;
      paths: FrameworkPaths | null;
      /**
       * The path argument of a `use` or verb call whose path is not folded in this file, so a
       * chain can be judged by a constant another file declares.
       */
      pathArgument?: FrameworkExpression;
      /** Set with `pathArgument` when the call is in a function body. */
      deferred?: true;
    };

export interface FrameworkCallFact {
  receiver: FrameworkExpression;
  method: string;
  arguments: FrameworkExpression[];
  paths: FrameworkPaths | null;
  /** The call sits in a function, so it may run while its module graph is still loading. */
  deferred?: true;
  /** The path argument's name has another spelling in this file that may shadow it (`\u0055`). */
  pathAmbiguous?: true;
  lineNumber: number;
  /** Source position of a method also captured as a possible HTTP client request. */
  methodSite?: string;
  /** Calls in the same block can be ordered, including multiple calls on one line. */
  position?: { block: number; offset: number };
  handlerName?: string;
}

/** A call to a plain or imported function: the sites a parameter is forwarded from. */
export interface FrameworkInvocationFact {
  callee: FrameworkExpression;
  arguments: FrameworkExpression[];
  /** The paths each argument can hold (a literal, or constants the provider folds), for a path
   * forwarded as a parameter. */
  paths: (FrameworkPaths | null)[];
}

export interface FrameworkRouteFacts {
  filePath: string;
  bindings: { id: string; value: FrameworkExpression }[];
  exports: { name: string; value: FrameworkExpression }[];
  starExports: string[];
  invalidBindings: string[];
  /** Property writes invalidate the value behind aliases, including imports. */
  mutations: FrameworkExpression[];
  calls: FrameworkCallFact[];
  invocations: FrameworkInvocationFact[];
  /**
   * Every module the file loads at runtime: static imports (side-effect ones included), re-exports,
   * `require('…')` and `import('…')` with a literal specifier. Absent (facts from an older
   * extractor) means the file's dependencies are unknown.
   */
  moduleSources?: string[];
  /** The file can load a module the specifiers above do not name (`require(x)`, `eval`, …). */
  dynamicLoads?: true;
  /** The file publishes through CommonJS (`module.exports`, `exports.x`), whose values importers can rewrite. */
  commonJsExports?: true;
  /**
   * Imported values (and `require`/`import()` results) that leave a plain read: passed to a call,
   * aliased, spread or exported as a value. A module namespace that escapes this way may be rewritten
   * by code the resolver cannot see (transpiled CommonJS namespaces are writable).
   */
  escapes?: FrameworkExpression[];
  /** Bindings declared by a module-scope `const`: the only declarations a path flows through. */
  constants?: string[];
}

/**
 * How the provider classifies a module the resolver cannot see: whether an unresolved specifier
 * may name a file of the repository, and whether a file without facts runs code when loaded.
 * Without it, every unresolved specifier and every such file is treated as unknown.
 */
export interface FrameworkModuleClassifier {
  mayBeLocal: (importer: string, specifier: string) => boolean;
  runsCode: (filePath: string) => boolean;
}

export interface FrameworkAllocation {
  id: string;
  kind: 'app' | 'router' | 'hono';
  optionalParameters?: true;
}

/** Source registration identity survives mount expansion for provider adapters. */
export interface FrameworkRoute extends ExtractedDecoratorRoute {
  frameworkCall?: FrameworkCallFact;
  /** A saved builder and a direct call can register on the same router. */
  frameworkReceiverId?: string;
  /** Registrations on one route builder share the position where the builder was created. */
  headOrder?: { stack: string; offset: number };
}

export interface FrameworkRegistration {
  receiverId: string;
  framework: 'express' | 'hono';
  route: FrameworkRoute;
}

export interface FrameworkMount {
  parentId: string;
  childId: string;
  /** null records an incoming mount whose path cannot be established. */
  prefixes: string[] | null;
}

/** Resolved provenance, ready for mount composition before emission. */
export interface ResolvedFrameworkRoutes {
  allocations: FrameworkAllocation[];
  registrations: FrameworkRegistration[];
  mounts: FrameworkMount[];
}

/** Existing ScopeResolver configuration remains the authority for module targets. */
export type FrameworkImportResolver = (
  fromFile: string,
  moduleSpecifier: string,
) => readonly string[];
