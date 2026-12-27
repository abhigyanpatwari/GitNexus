/**
 * Dependency checks must run on a clean checkout, without a GitNexus index.
 * Resolve relative TypeScript imports in the CLI's NodeNext package. All edges
 * count for layer boundaries. Only loads that order initialization form cycles.
 *
 * This is a syntax check. It assumes createRequire(import.meta.url), treats
 * calls through its aliases file-wide, and follows neither promise values nor
 * call chains. An import() in a top-level await operand counts as static.
 * Package aliases, workers and child-process entry points are outside the graph.
 *
 * eslint-rules/import-graph.ts loads this file and the baseline, so lint and
 * Vitest share one scanner. eslint-rules/import-rule-report.ts places reports
 * and must classify load timing the same way.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { generate } from '@babel/generator';
import * as t from '@babel/types';
import { findImportCycles } from '../../src/core/graph/import-cycles.js';
import { compareCodeUnits } from '../../src/lib/utils.js';
import {
  collectDescendants,
  parseTypeScript,
  staticMemberName,
  staticStringValue,
  type AstNode,
} from '../parse-typescript-source.js';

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
  /** Undefined for a computed target. */
  specifier: string | undefined;
  kind: ImportKind;
  /** Override the file's mode for require() and import(). */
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
/** What CommonJS resolution tries for a path with no JS extension: files, then a directory. */
const COMMONJS_FILE_SUFFIXES = ['.ts', '.tsx', '.d.ts'];
const COMMONJS_INDEX_SUFFIXES = ['/index.ts', '/index.tsx', '/index.d.ts'];
/** A file whose imports TypeScript resolves by CommonJS rules (the package is `type: module`). */
const isCommonJsFile = (file: string): boolean => file.endsWith('.cts');

/** A declaration file tsc skips because its implementation sits beside it in `listed`. */
export const isShadowedDeclaration = (file: string, listed: ReadonlySet<string>): boolean =>
  DECLARATION_FILE.test(file) &&
  [file.replace(/\.d\.([mc]?)ts$/, '.$1ts'), file.replace(/\.d\.ts$/, '.tsx')].some(
    (twin) => twin !== file && listed.has(twin),
  );

export function listSourceFiles(root: string): string[] {
  const files: string[] = [];
  function visit(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') visit(full);
      } else if (SOURCE_FILE.test(entry.name)) {
        files.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  }
  visit(root);
  const listed = new Set(files);
  return files.filter((file) => !isShadowedDeclaration(file, listed)).sort(compareCodeUnits);
}

const isCall = (node: t.Node | null | undefined) =>
  t.isCallExpression(node) || t.isOptionalCallExpression(node);

function isCreateRequireCall(
  node: t.Node | null | undefined,
  createRequireNames: ReadonlySet<string>,
): boolean {
  if (!isCall(node)) return false;
  const { callee } = node;
  if (t.isIdentifier(callee)) return createRequireNames.has(callee.name);
  return (
    (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
    (callee.computed ? staticStringValue(callee.property) : staticMemberName(callee)) ===
      'createRequire'
  );
}

function isTypeReference(parent: AstNode): boolean {
  // In ns.Foo it is the enclosing construct that determines whether ns is a value.
  let context = parent;
  while (t.isTSQualifiedName(context) && context.parent) context = context.parent;
  if (!t.isExportSpecifier(context)) return t.isTSType(context);
  return (
    context.exportKind === 'type' ||
    t.isExportNamedDeclaration(context.parent, { exportKind: 'type' })
  );
}

/** `import { createRequire as makeRequire } from 'node:module'` names it makeRequire. */
function createRequireAliases(nodes: readonly AstNode[]): Set<string> {
  const names = new Set(['createRequire']);
  for (const node of nodes) {
    if (!t.isImportDeclaration(node) || !['module', 'node:module'].includes(node.source.value)) {
      continue;
    }
    for (const s of node.specifiers) {
      if (!t.isImportSpecifier(s)) continue;
      const imported = t.isIdentifier(s.imported) ? s.imported.name : s.imported.value;
      if (imported === 'createRequire') names.add(s.local.name);
    }
  }
  return names;
}

function recordReference(node: AstNode, types: Set<string>, values: Set<string>): void {
  if (!t.isIdentifier(node) && !t.isJSXIdentifier(node)) return;
  const parent = node.parent;
  if (!parent || !t.isReferenced(node, parent, parent.parent)) return;
  if (isTypeReference(parent)) types.add(node.name);
  else values.add(node.name);
}

/**
 * Collect bindings before classifying imports so declaration order does not
 * matter. With verbatimModuleSyntax off, tsc erases imports used only as types.
 * A possible value use anywhere in the file keeps the edge, even if shadowed.
 */
function fileBindings(nodes: readonly AstNode[]) {
  const requires = new Set(['require']);
  const createRequireNames = createRequireAliases(nodes);
  const types = new Set<string>();
  const values = new Set<string>();
  for (const node of nodes) {
    if (
      t.isVariableDeclarator(node) &&
      t.isIdentifier(node.id) &&
      isCreateRequireCall(node.init, createRequireNames)
    ) {
      requires.add(node.id.name);
    }
    recordReference(node, types, values);
  }
  for (const name of values) types.delete(name);
  return { requires, createRequireNames, types };
}

function isTypeOnly(
  node: t.ImportDeclaration | t.ExportNamedDeclaration | t.ExportAllDeclaration,
  types: ReadonlySet<string>,
): boolean {
  if (node.type === 'ImportDeclaration') {
    if (node.importKind === 'type') return true;
    return (
      node.specifiers.length > 0 &&
      node.specifiers.every(
        (s) => t.isImportSpecifier(s, { importKind: 'type' }) || types.has(s.local.name),
      )
    );
  }
  if (node.exportKind === 'type') return true;
  return (
    node.type === 'ExportNamedDeclaration' &&
    node.specifiers.length > 0 &&
    node.specifiers.every((s) => t.isExportSpecifier(s, { exportKind: 'type' }))
  );
}

/** Decorators and computed keys run at definition time, instance fields at construction. */
function runsLater(parent: AstNode, child: AstNode): boolean {
  if (
    t.isClassProperty(parent) ||
    t.isClassPrivateProperty(parent) ||
    t.isClassAccessorProperty(parent)
  ) {
    return !parent.static && parent.value === child;
  }
  if (!t.isFunction(parent) || t.isDecorator(child)) return false;
  if ('key' in parent && parent.key === child) return false;
  const call = parent.parent;
  return parent.generator || !isCall(call) || call.callee !== parent;
}

const within = (outer: t.Node, inner: t.Node) =>
  outer.start! <= inner.start! && inner.end! <= outer.end!;

/** Whether `parent` can run without running `child`. */
function maySkip(parent: AstNode, child: AstNode): boolean {
  if (t.isIfStatement(parent) || t.isConditionalExpression(parent)) return parent.test !== child;
  if (t.isLogicalExpression(parent)) return parent.left !== child;
  if (t.isAssignmentPattern(parent)) return parent.right === child;
  if (t.isAssignmentExpression(parent)) {
    return parent.right === child && ['||=', '&&=', '??='].includes(parent.operator);
  }
  return (
    t.isLoop(parent) ||
    t.isSwitchStatement(parent) ||
    t.isTryStatement(parent) ||
    t.isOptionalCallExpression(parent) ||
    t.isOptionalMemberExpression(parent)
  );
}

/** Whether every path through `fn` itself (not a nested function) to `load` first suspends it. */
function suspendsBefore(fn: t.Function, load: AstNode): boolean {
  return collectDescendants(fn.body).some((node: AstNode) => {
    const forAwait = t.isForOfStatement(node) && node.await;
    if (!forAwait && !t.isAwaitExpression(node)) return false;
    let owner = node.parent;
    while (owner && !t.isFunction(owner)) owner = owner.parent;
    if (owner !== fn) return false;
    // `for await` suspends before its first iteration, even over an empty iterable.
    if (forAwait && within(node.body, load)) return true;
    // Else the await must run whenever its statement does, and that statement come
    // before the load in a block that holds it.
    let statement: AstNode = node;
    while (statement.parent && !t.isBlockStatement(statement.parent)) {
      if (t.isFunction(statement.parent)) return false;
      if (maySkip(statement.parent, statement)) return false;
      statement = statement.parent;
    }
    const block = statement.parent;
    return !!block && within(block, load) && statement.end! <= load.start!;
  });
}

/** Only inspect execution context for actual loads. Synchronous require needs no await. */
function loadKind(node: AstNode): ImportKind {
  let awaited = false;
  // After an await in an async IIFE, the rest runs once module initialization has moved on.
  let suspended = false;
  for (let child = node; child.parent; child = child.parent) {
    const parent = child.parent;
    if (runsLater(parent, child)) return 'deferred';
    // An await around the IIFE's call makes the module wait for all of it.
    if (t.isAwaitExpression(parent)) [awaited, suspended] = [true, false];
    // An await in an async IIFE suspends that function. The module must await its call.
    if (t.isFunction(parent) && parent.body === child) {
      awaited = false;
      if (parent.async && suspendsBefore(parent, node)) suspended = true;
    }
  }
  if (suspended) return 'deferred';
  return isCall(node) || awaited ? 'static' : 'deferred';
}

function rawImportOf(
  node: AstNode,
  { types, requires, createRequireNames }: ReturnType<typeof fileBindings>,
): RawImport | undefined {
  switch (node.type) {
    case 'ImportDeclaration':
    case 'ExportNamedDeclaration':
    case 'ExportAllDeclaration':
      if (!node.source) return;
      return {
        specifier: node.source.value,
        kind: isTypeOnly(node, types) ? 'type-only' : 'static',
      };
    case 'TSImportType':
      return { specifier: node.source.value, kind: 'type-only' };
    case 'TSImportEqualsDeclaration':
      if (!t.isTSExternalModuleReference(node.moduleReference)) return;
      return {
        specifier: node.moduleReference.expression.value,
        kind: node.importKind === 'type' ? 'type-only' : 'static',
        commonJs: true,
      };
    case 'ImportExpression':
      return { specifier: staticStringValue(node.source), kind: loadKind(node), commonJs: false };
    case 'CallExpression':
    case 'OptionalCallExpression': {
      const { callee } = node;
      const loads = t.isIdentifier(callee)
        ? requires.has(callee.name)
        : isCreateRequireCall(callee, createRequireNames);
      if (!loads) return;
      return {
        specifier: staticStringValue(node.arguments[0]),
        kind: loadKind(node),
        commonJs: true,
      };
    }
  }
}

export function resolveRelative(
  root: string,
  from: string,
  specifier: string,
  sourceFiles: ReadonlySet<string>,
  commonJs = isCommonJsFile(from),
): string | undefined {
  const written = path.posix.join(path.posix.dirname(from), specifier);
  return resolveWritten(root, written, sourceFiles, commonJs);
}

function resolveWritten(
  root: string,
  written: string,
  sourceFiles: ReadonlySet<string>,
  commonJs: boolean,
): string | undefined {
  if (EXPLICIT_TARGET.test(written)) {
    const found =
      sourceFiles.has(written) ||
      (written.endsWith('.json') && existsSync(path.join(root, written)));
    return found ? written : undefined;
  }
  const extension = path.posix.extname(written);
  const suffixes = TS_SUFFIXES_BY_JS_EXTENSION[extension];
  if (suffixes) {
    const base = written.slice(0, -extension.length);
    return suffixes.map((suffix) => base + suffix).find((file) => sourceFiles.has(file));
  }
  if (!commonJs) return undefined;
  const firstSourceWith = (base: string, endings: readonly string[]) =>
    endings.map((ending) => base + ending).find((file) => sourceFiles.has(file));
  const asFile = (base: string) =>
    firstSourceWith(base, COMMONJS_FILE_SUFFIXES) ??
    (existsSync(path.join(root, `${base}.json`)) ? `${base}.json` : undefined);
  const file = asFile(written);
  if (file) return file;
  // Node tries the package.json `main` as a file, then as a directory, then this directory's index.
  const manifest = path.join(root, written, 'package.json');
  if (existsSync(manifest)) {
    let main: unknown;
    try {
      main = JSON.parse(readFileSync(manifest, 'utf8')).main;
    } catch {
      return undefined; // Node throws on a broken package.json, so report the load unresolved.
    }
    if (typeof main === 'string') {
      const entry = path.posix.join(written, main);
      // `false`: an extended `main` (./entry.js) maps to its source; a bare one falls to asFile.
      const found =
        resolveWritten(root, entry, sourceFiles, false) ??
        asFile(entry) ??
        firstSourceWith(entry, COMMONJS_INDEX_SUFFIXES);
      if (found) return found;
    }
  }
  return firstSourceWith(written, COMMONJS_INDEX_SUFFIXES);
}

export interface SourceImportScan {
  /** Every scanned file, declaration files included. */
  files: string[];
  edges: SourceImport[];
  /** Relative or computed specifiers that resolve to no file: `importer: specifier`. */
  unresolved: string[];
}

const computedMarker = (call: AstNode) =>
  t.isImportExpression(call) ? COMPUTED_IMPORT : COMPUTED_REQUIRE;

/** Ignore whitespace and comments. A computed table key distinguishes identical loaders. */
export function computedSite(node: AstNode): string {
  const print = (part: t.Node) => generate(part, { comments: false, concise: true }).code;
  const call = print(node);
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (t.isObjectProperty(parent) && parent.computed) return `[${print(parent.key)}] ${call}`;
  }
  return call;
}

/** A load's key in `kinds`: its source offsets, which Babel and ESTree parsers agree on. */
export const loadKey = (start: number, end: number): string => `${start}:${end}`;

/** The editor matches computed loads by kind. The full scan records their exact sites. */
export function importsOfFile(
  root: string,
  file: string,
  text: string,
  sourceFiles: ReadonlySet<string>,
  describeComputed: (node: AstNode) => string = computedMarker,
): {
  edges: SourceImport[];
  unresolvedSpecifiers: string[];
  kinds: Map<string, ImportKind>;
  computed: Map<string, string>;
} {
  const edges = new Map<string, SourceImport>();
  const unresolvedSpecifiers: string[] = [];
  // Each load's kind, keyed by its source offsets (see `loadKey`).
  const kinds = new Map<string, ImportKind>();
  // Each computed load's `describeComputed`, keyed the same way.
  const computed = new Map<string, string>();
  // Without an explicit ESM mode, Babel can parse `await (expr)` as a call to an identifier.
  const mode = isCommonJsFile(file) ? 'unambiguous' : 'module';
  const nodes = collectDescendants(parseTypeScript(file, text, mode).ast);
  const bindings = fileBindings(nodes);
  for (const node of nodes) {
    const raw = rawImportOf(node, bindings);
    if (!raw) continue;
    const kind = DECLARATION_FILE.test(file) ? 'type-only' : raw.kind;
    const key = loadKey(node.start!, node.end!);
    kinds.set(key, kind);
    if (raw.specifier === undefined) {
      const code = describeComputed(node);
      computed.set(key, code);
      unresolvedSpecifiers.push(code);
      continue;
    }
    if (!raw.specifier.startsWith('.')) continue;
    const target = resolveRelative(root, file, raw.specifier, sourceFiles, raw.commonJs);
    if (!target) {
      unresolvedSpecifiers.push(raw.specifier);
      continue;
    }
    edges.set(`${target}\0${kind}`, { source: file, target, kind });
  }
  return { edges: [...edges.values()], unresolvedSpecifiers, kinds, computed };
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
    const text = readFileSync(path.join(root, file), 'utf8');
    const found = importsOfFile(root, file, text, sourceFiles, computedSite);
    edges.push(...found.edges);
    unresolved.push(...found.unresolvedSpecifiers.map((s) => describeUnresolved(file, s)));
  }
  return { files, edges, unresolved };
}

/** One baseline line for an edge: `importer -> imported (kind)`. */
export const describeEdge = (e: SourceImport): string => `${e.source} -> ${e.target} (${e.kind})`;

/** Name a shared directory once so long cycles stay readable in baseline diffs. */
export function describeCycle(files: readonly string[]): string {
  const dir = path.posix.dirname(files[0]);
  if (dir !== '.' && files.every((file) => path.posix.dirname(file) === dir)) {
    return `${dir}: ${files.map((file) => path.posix.basename(file)).join(' > ')}`;
  }
  return files.join(' > ');
}

/**
 * Cycles over `static` edges only, each as its files with the first repeated
 * last. Throws when the search hits its bound, since a partial list cannot
 * vouch for new cycles.
 */
export function findInitializationCycles(edges: readonly SourceImport[]): string[][] {
  const report = findImportCycles(edges.filter((e) => e.kind === 'static'));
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
  const reached = new Set<string>();
  for (const { source, target } of edges) {
    const targets = outgoing.get(source);
    if (targets) targets.push(target);
    else outgoing.set(source, [target]);
    if (layerOf(source) === lower) reached.add(source);
  }
  // Set iteration visits newly added files once, even when a path loops back.
  for (const file of reached) {
    for (const next of outgoing.get(file) ?? []) {
      if (!upper.includes(layerOf(next))) reached.add(next);
    }
  }
  return edges
    .filter((e) => reached.has(e.source) && upper.includes(layerOf(e.target)))
    .sort((a, b) => compareCodeUnits(a.source, b.source) || compareCodeUnits(a.target, b.target));
}
