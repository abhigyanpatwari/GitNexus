/**
 * File-level import graph of `gitnexus/src`, read straight from source.
 *
 * The indexed graph behind `readInitializationImports` needs a prior
 * `analyze` run, so it cannot gate CI. This scans the sources with the same
 * parse-only Babel helper the other boundary tests use, and classifies each
 * edge the way `edge-reasons.ts` does: `type-only` edges are erased at
 * compile time and `deferred` ones (`import()` not inside a top-level `await`) run after module
 * initialization, so only `static` edges can force initialization order.
 *
 * A computed `require(x)` is reported as unresolved, like a computed `import()`.
 * A `createRequire(...)` result is followed like `require`, assuming its base is
 * the file itself (`import.meta.url`), as every use in `src` is today.
 *
 * shortcut: not modelled are non-relative aliases (`paths`,
 * `#imports`), and workers or child processes started from
 * `new URL('./x.js', import.meta.url)`. None of these reach a relative file
 * today, and the `new URL` launches in `core` start files in `core` or
 * scripts outside `src`; extend here if that changes.
 * An `import()` counts as `static` when it sits anywhere inside a top-level
 * `await` operand, without following the promise: `const p = import('./x');
 * await p;`, `for await` over one and one inside a `new Promise` executor stay
 * `deferred`, and `await f(import('./x'))` is `static` even if `f` ignores it.
 * An async function called on the spot counts as load time, so an `await
 * import()` inside one is `static` though nothing waits for it. Follow the
 * promise and the call if a real cycle hides behind either.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as t from '@babel/types';
import { findImportCycles } from '../../src/core/graph/import-cycles.js';
import { forEachChild, parseTypeScript, staticStringValue } from '../parse-typescript-source.js';

export type ImportKind = 'static' | 'deferred' | 'type-only';

export interface SourceImport {
  /** Importing file, relative to the scanned root, posix separators. */
  source: string;
  /** Imported file, same form. */
  target: string;
  kind: ImportKind;
}

/** Stands in for an `import()` whose target is computed at run time. */
export const COMPUTED_IMPORT = '<computed import()>';
/** Stands in for a `require()` whose target is computed at run time. */
export const COMPUTED_REQUIRE = '<computed require()>';

interface RawImport {
  specifier: string;
  kind: ImportKind;
  /**
   * Resolution rules when they do not follow the file's mode: CommonJS for
   * `import x = require()` and `require()`, ESM for `import()`.
   */
  commonJs?: boolean;
}

export const SOURCE_FILE = /\.([mc]?ts|tsx)$/;
/** Declaration files emit nothing, so every import in one is `type-only`. */
const DECLARATION_FILE = /\.d\.[mc]?ts$/;
/** A specifier TypeScript takes as written: an explicit TS path or a JSON asset. */
const EXPLICIT_TARGET = /\.([mc]?ts|tsx|json)$/;
/**
 * What TypeScript (NodeNext, ESM) tries for each JS extension, in its order.
 * Any other specifier, extensionless included, does not resolve in ESM.
 */
const TS_SUFFIXES_BY_JS_EXTENSION: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx', '.d.ts'],
  '.jsx': ['.tsx', '.d.ts'],
  '.mjs': ['.mts', '.d.mts'],
  '.cjs': ['.cts', '.d.cts'],
};
/** What CommonJS resolution also tries for a path with no JS extension, in its order. */
const COMMONJS_SUFFIXES = ['.ts', '.tsx', '.d.ts', '/index.ts', '/index.tsx', '/index.d.ts'];
/** A file whose imports TypeScript resolves by CommonJS rules (the package is `type: module`). */
const isCommonJsFile = (file: string): boolean => file.endsWith('.cts');

/** A declaration file tsc skips because its implementation sits beside it in `listed`. */
export const isShadowedDeclaration = (file: string, listed: ReadonlySet<string>): boolean =>
  DECLARATION_FILE.test(file) &&
  [file.replace(/\.d\.([mc]?)ts$/, '.$1ts'), file.replace(/\.d\.ts$/, '.tsx')].some(
    (twin) => twin !== file && listed.has(twin),
  );

export function listSourceFiles(root: string, dir = root): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') files.push(...listSourceFiles(root, full));
    } else if (SOURCE_FILE.test(entry.name)) {
      files.push(path.relative(root, full).split(path.sep).join('/'));
    }
  }
  const listed = new Set(files);
  return files.filter((file) => !isShadowedDeclaration(file, listed)).sort();
}

/** `import type {…}`, or a braced list whose every specifier is `type`. */
function isTypeOnly(
  declarationKind: string | null | undefined,
  specifiers: readonly t.Node[],
  isTypeSpecifier: (specifier: t.Node) => boolean,
): boolean {
  if (declarationKind === 'type') return true;
  return specifiers.length > 0 && specifiers.every(isTypeSpecifier);
}

/** `createRequire(…)` or `module.createRequire(…)`. */
const isCreateRequireCall = (node: t.Node | null | undefined): boolean =>
  t.isCallExpression(node) &&
  (t.isIdentifier(node.callee, { name: 'createRequire' }) ||
    (t.isMemberExpression(node.callee) &&
      !node.callee.computed &&
      t.isIdentifier(node.callee.property, { name: 'createRequire' })));

/**
 * Names bound to a `createRequire(…)` result anywhere in the file.
 * shortcut: one set per file, ignoring shadowing; scope it if a name is reused.
 */
function requireAliases(node: t.Node, out = new Set<string>()): Set<string> {
  forEachChild(node, (child) => {
    if (
      t.isVariableDeclarator(child) &&
      t.isIdentifier(child.id) &&
      isCreateRequireCall(child.init)
    ) {
      out.add(child.id.name);
    }
    requireAliases(child, out);
  });
  return out;
}

/**
 * `inFunction`: the node runs only when an enclosing function is called.
 * `awaited`: the node sits inside an `await` operand, e.g. `await Promise.all([import(…)])`.
 * `requires`: names that load like `require` (see `requireAliases`).
 */
function rawImportOf(
  node: t.Node,
  inFunction: boolean,
  awaited: boolean,
  requires: ReadonlySet<string>,
): RawImport | undefined {
  if (t.isImportDeclaration(node)) {
    const typeOnly = isTypeOnly(
      node.importKind,
      node.specifiers,
      (s) => t.isImportSpecifier(s) && s.importKind === 'type',
    );
    return { specifier: node.source.value, kind: typeOnly ? 'type-only' : 'static' };
  }
  if ((t.isExportNamedDeclaration(node) || t.isExportAllDeclaration(node)) && node.source) {
    const specifiers = t.isExportNamedDeclaration(node) ? node.specifiers : [];
    const typeOnly = isTypeOnly(
      node.exportKind,
      specifiers,
      (s) => t.isExportSpecifier(s) && s.exportKind === 'type',
    );
    return { specifier: node.source.value, kind: typeOnly ? 'type-only' : 'static' };
  }
  if (t.isTSImportEqualsDeclaration(node) && t.isTSExternalModuleReference(node.moduleReference)) {
    const kind = node.importKind === 'type' ? 'type-only' : 'static';
    return { specifier: node.moduleReference.expression.value, kind, commonJs: true };
  }
  if (t.isTSImportType(node)) return { specifier: node.source.value, kind: 'type-only' };
  if (t.isImportExpression(node)) {
    const specifier = staticStringValue(node.source) ?? COMPUTED_IMPORT;
    // A top-level `await import()` holds this module's initialization until the target finishes.
    const atLoad = !inFunction && awaited;
    return { specifier, kind: atLoad ? 'static' : 'deferred', commonJs: false };
  }
  // `require('./x')` loads its target as it runs: at the top level that orders
  // initialization like a static import; inside a function it runs later, like `import()`.
  if (
    t.isCallExpression(node) &&
    ((t.isIdentifier(node.callee) &&
      (node.callee.name === 'require' || requires.has(node.callee.name))) ||
      isCreateRequireCall(node.callee))
  ) {
    const specifier =
      (node.arguments[0] && staticStringValue(node.arguments[0])) ?? COMPUTED_REQUIRE;
    return { specifier, kind: inFunction ? 'deferred' : 'static', commonJs: true };
  }
  return undefined;
}

export function resolveRelative(
  root: string,
  from: string,
  specifier: string,
  sourceFiles: ReadonlySet<string>,
  commonJs = isCommonJsFile(from),
): string | undefined {
  const written = path.posix.join(path.posix.dirname(from), specifier);
  if (EXPLICIT_TARGET.test(written)) {
    const found =
      sourceFiles.has(written) ||
      (written.endsWith('.json') && existsSync(path.join(root, written)));
    return found ? written : undefined;
  }
  const extension = path.posix.extname(written);
  const suffixes = TS_SUFFIXES_BY_JS_EXTENSION[extension];
  const candidates = suffixes
    ? suffixes.map((suffix) => written.slice(0, -extension.length) + suffix)
    : commonJs
      ? COMMONJS_SUFFIXES.map((suffix) => written + suffix)
      : [];
  const found = candidates.find((candidate) => sourceFiles.has(candidate));
  // CommonJS (with resolveJsonModule) then tries JSON, which is not a listed source file.
  if (found || suffixes || !commonJs) return found;
  return existsSync(path.join(root, `${written}.json`)) ? `${written}.json` : undefined;
}

export interface SourceImportScan {
  /** Every scanned file, declaration files included. */
  files: string[];
  edges: SourceImport[];
  /** Relative or computed specifiers that resolve to no file: `importer: specifier`. */
  unresolved: string[];
}

/**
 * Every import in a parsed file, in source order, with whether it sits inside
 * a function that runs later. An immediately called function runs at load
 * time, so it does not count. An instance field's value runs when the class is
 * constructed, so it counts like a function body.
 * `outside`: whether `node` itself sits in such a function, for a method's computed key.
 */
function collectRawImports(
  node: t.Node,
  requires: ReadonlySet<string>,
  inFunction = false,
  out: RawImport[] = [],
  awaited = false,
  outside = inFunction,
): RawImport[] {
  forEachChild(node, (child) => {
    // Babel puts a method's key inside the method, but a computed key runs where the method is defined.
    const computedKey =
      t.isFunction(node) && 'computed' in node && node.computed && node.key === child;
    const instanceField =
      (t.isClassProperty(node) ||
        t.isClassPrivateProperty(node) ||
        t.isClassAccessorProperty(node)) &&
      !node.static &&
      node.value === child;
    const here = computedKey ? outside : inFunction || instanceField;
    const raw = rawImportOf(child, here, awaited, requires);
    if (raw) out.push(raw);
    const calledOnTheSpot =
      (t.isCallExpression(node) || t.isOptionalCallExpression(node)) && node.callee === child;
    const runsLater = t.isFunction(child) && !calledOnTheSpot;
    collectRawImports(
      child,
      requires,
      here || runsLater,
      out,
      awaited || t.isAwaitExpression(child),
      here,
    );
  });
  return out;
}

/**
 * One file's imports, read from `text`: its edges, and the specifiers it
 * cannot resolve. Throws Babel's SyntaxError when `text` does not parse.
 */
export function importsOfFile(
  root: string,
  file: string,
  text: string,
  sourceFiles: ReadonlySet<string>,
): { edges: SourceImport[]; unresolvedSpecifiers: string[] } {
  const edges = new Map<string, SourceImport>();
  const unresolvedSpecifiers: string[] = [];
  const { ast } = parseTypeScript(file, text);
  for (const raw of collectRawImports(ast, requireAliases(ast))) {
    // A computed target could be relative, so it cannot be vouched for either.
    if (raw.specifier === COMPUTED_IMPORT || raw.specifier === COMPUTED_REQUIRE) {
      unresolvedSpecifiers.push(raw.specifier);
      continue;
    }
    if (!raw.specifier.startsWith('.')) continue;
    const target = resolveRelative(root, file, raw.specifier, sourceFiles, raw.commonJs);
    if (!target) {
      unresolvedSpecifiers.push(raw.specifier);
      continue;
    }
    const kind = DECLARATION_FILE.test(file) ? 'type-only' : raw.kind;
    edges.set(`${target}\0${kind}`, { source: file, target, kind });
  }
  return { edges: [...edges.values()], unresolvedSpecifiers };
}

/** One baseline line for an import the scan cannot follow: `importer: specifier`. */
export const describeUnresolved = (file: string, specifier: string): string =>
  `${file}: ${specifier}`;

/** Every relative import under `root`, one edge per (file, target, kind). */
export function scanSourceImports(root: string): SourceImportScan {
  const files = listSourceFiles(root);
  const sourceFiles = new Set(files);
  const edges: SourceImport[] = [];
  const unresolved: string[] = [];
  for (const file of files) {
    const found = importsOfFile(
      root,
      file,
      readFileSync(path.join(root, file), 'utf8'),
      sourceFiles,
    );
    edges.push(...found.edges);
    unresolved.push(...found.unresolvedSpecifiers.map((s) => describeUnresolved(file, s)));
  }
  return { files, edges, unresolved };
}

/** One baseline line for an edge: `importer -> imported (kind)`. */
export const describeEdge = (e: SourceImport): string => `${e.source} -> ${e.target} (${e.kind})`;

/** One baseline line for a cycle: `a > b > … > a`. */
export const describeCycle = (files: readonly string[]): string => files.join(' > ');

/**
 * Cycles over `static` edges only, each as its files with the first repeated
 * last. Throws when the search hits its bound, since a partial list cannot
 * vouch for new cycles.
 */
export function findInitializationCycles(edges: readonly SourceImport[]): string[][] {
  const report = findImportCycles(
    edges.filter((e) => e.kind === 'static').map(({ source, target }) => ({ source, target })),
  );
  if (report.enumeration !== 'complete') {
    throw new Error(`cycle search was ${report.enumeration}; it cannot vouch for new cycles`);
  }
  return report.cycles.map((cycle) => [...cycle]);
}

/** A file's layer: its top folder under the scanned root. */
export const layerOf = (file: string): string => file.split('/')[0];

/**
 * Edges that make `lower` depend on any of `upper`, directly or through other
 * layers. An edge counts when its importer is `lower` or is reachable from
 * `lower`, and its target sits in `upper`. Reporting the last hop keeps each
 * violation a single, individually baselinable edge.
 */
export function findLayerViolations(
  edges: readonly SourceImport[],
  lower: string,
  upper: readonly string[],
): SourceImport[] {
  const outgoing = new Map<string, string[]>();
  for (const { source, target } of edges) {
    outgoing.set(source, [...(outgoing.get(source) ?? []), target]);
  }
  const reached = new Set(edges.map((e) => e.source).filter((file) => layerOf(file) === lower));
  const queue = [...reached];
  for (const file of queue) {
    for (const next of outgoing.get(file) ?? []) {
      if (reached.has(next) || upper.includes(layerOf(next))) continue;
      reached.add(next);
      queue.push(next);
    }
  }
  return edges
    .filter((e) => reached.has(e.source) && upper.includes(layerOf(e.target)))
    .sort((a, b) => `${a.source}>${a.target}`.localeCompare(`${b.source}>${b.target}`));
}
