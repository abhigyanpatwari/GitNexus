/**
 * Dependency checks must run on a clean checkout, without a GitNexus index.
 * Resolve relative TypeScript imports in the CLI's NodeNext package. All edges
 * count for layer boundaries. Only loads that order initialization form cycles.
 *
 * This is a syntax check. It assumes createRequire(import.meta.url), treats
 * calls through its aliases file-wide, and recognizes direct construction of
 * local classes. It doesn't follow promise values or general call chains.
 * An import() in a top-level await operand counts as static.
 * Package aliases, workers and child-process entry points are outside the graph.
 *
 * ESLint reuses the same import sites, resolution and layer traversal. It can
 * relink saved imports against an unsaved file without parsing the tree again.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { generate } from '@babel/generator';
import type { ParseError } from '@babel/parser';
import * as t from '@babel/types';
import { findImportCycles, IMPORT_CYCLE_WORK_LIMIT } from '../../src/core/graph/import-cycles.js';
import { compareCodeUnits } from '../../src/lib/utils.js';
import {
  collectDescendants,
  nodeEnd,
  nodeStart,
  nodeText,
  parseTypeScript,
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
  /** Node to evaluate and underline. A call may have no argument. */
  specifier: t.Node | undefined;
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
  const directories = [''];
  for (const prefix of directories) {
    for (const entry of readdirSync(path.join(root, prefix), { withFileTypes: true })) {
      const file = prefix + entry.name;
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') directories.push(file + '/');
      } else if (SOURCE_FILE.test(entry.name)) {
        files.push(file);
      }
    }
  }
  const listed = new Set(files);
  return files.filter((file) => !isShadowedDeclaration(file, listed)).sort(compareCodeUnits);
}

const isCall = (node: t.Node | null | undefined) =>
  t.isCallExpression(node) || t.isOptionalCallExpression(node);

const isNodeModule = (name?: string) => name === 'module' || name === 'node:module';

function loadsNodeModule(node: t.Node | null | undefined): boolean {
  if (t.isTSExternalModuleReference(node)) return isNodeModule(node.expression.value);
  if (t.isAwaitExpression(node) && t.isImportExpression(node.argument)) {
    return isNodeModule(staticStringValue(node.argument.source));
  }
  return (
    isCall(node) &&
    t.isIdentifier(node.callee, { name: 'require' }) &&
    isNodeModule(staticStringValue(node.arguments[0]))
  );
}

type ModuleBinding = 'module' | 'createRequire';

function nodeModuleImport(key: t.Node, computed = false): ModuleBinding | undefined {
  const name = !computed && t.isIdentifier(key) ? key.name : staticStringValue(key);
  if (name === 'createRequire') return name;
  if (name === 'Module' || name === 'default') return 'module';
}

/** Only follow a member such as `m.createRequire` when `m` is the Node module. */
function moduleReference(
  node: t.Node | null | undefined,
  bindings: ReadonlyMap<string, ModuleBinding>,
): ModuleBinding | undefined {
  // Only the outermost member can be createRequire. Every receiver must be a module.
  let selected: ModuleBinding | undefined;
  while (node) {
    if (t.isTSAsExpression(node) || t.isTSNonNullExpression(node) || t.isTSTypeAssertion(node)) {
      node = node.expression;
      continue;
    }
    if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) break;
    const member = nodeModuleImport(node.property, node.computed);
    if (!member || (selected && member !== 'module')) return;
    selected ??= member;
    node = node.object;
  }
  if (loadsNodeModule(node)) return selected ?? 'module';
  if (!t.isIdentifier(node)) return;
  const base = bindings.get(node.name);
  if (!selected) return base;
  return base === 'module' ? selected : undefined;
}

function recordModuleImport(node: t.ImportDeclaration, bindings: Map<string, ModuleBinding>) {
  if (!isNodeModule(node.source.value) || node.importKind === 'type') return;
  for (const specifier of node.specifiers) {
    if (t.isImportSpecifier(specifier, { importKind: 'type' })) continue;
    const binding = t.isImportSpecifier(specifier)
      ? nodeModuleImport(specifier.imported)
      : 'module';
    if (binding) bindings.set(specifier.local.name, binding);
  }
}

function recordModuleVariable(node: t.VariableDeclarator, bindings: Map<string, ModuleBinding>) {
  const { id, init } = node;
  const binding = moduleReference(init, bindings);
  if (t.isIdentifier(id)) {
    if (binding) bindings.set(id.name, binding);
    return;
  }
  if (!t.isObjectPattern(id) || binding !== 'module') return;
  for (const prop of id.properties) {
    if (!t.isObjectProperty(prop) || !t.isIdentifier(prop.value)) continue;
    const member = nodeModuleImport(prop.key, prop.computed);
    if (member) bindings.set(prop.value.name, member);
  }
}

/** Resolve the factory and its receiver before looking for calls, even above the import. */
function nodeModuleBindings(nodes: readonly AstNode[]) {
  // Keep the conventional bare names unless an explicit declaration overrides them.
  const bindings = new Map<string, ModuleBinding>([
    ['createRequire', 'createRequire'],
    ['module', 'module'],
  ]);
  for (const node of nodes) {
    if (!t.isProgram(node.parent)) continue;
    for (const name of Object.keys(t.getOuterBindingIdentifiers(node))) bindings.delete(name);
    if (t.isImportDeclaration(node)) recordModuleImport(node, bindings);
    if (
      t.isTSImportEqualsDeclaration(node) &&
      node.importKind !== 'type' &&
      loadsNodeModule(node.moduleReference)
    ) {
      bindings.set(node.id.name, 'module');
    }
  }
  for (const node of nodes) {
    if (t.isVariableDeclarator(node)) recordModuleVariable(node, bindings);
  }
  return bindings;
}

function isCreateRequireCall(
  node: t.Node | null | undefined,
  bindings: ReadonlyMap<string, ModuleBinding>,
): boolean {
  return isCall(node) && moduleReference(node.callee, bindings) === 'createRequire';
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

/**
 * Collect bindings before classifying imports so declaration order does not
 * matter. With verbatimModuleSyntax off, tsc erases imports used only as types.
 * A possible value use anywhere in the file keeps the edge, even if shadowed.
 */
function fileBindings(ast: t.File, nodes: readonly AstNode[]) {
  const requires = new Set(['require']);
  const modules = nodeModuleBindings(nodes);
  const types = new Set<string>();
  const values = new Set<string>();
  for (const node of nodes) {
    if (
      t.isVariableDeclarator(node) &&
      t.isIdentifier(node.id) &&
      isCreateRequireCall(node.init, modules)
    ) {
      requires.add(node.id.name);
    }
    if (!t.isIdentifier(node) && !t.isJSXIdentifier(node)) continue;
    const parent = node.parent;
    if (!parent || !t.isReferenced(node, parent, parent.parent)) continue;
    if (isTypeReference(parent)) types.add(node.name);
    else values.add(node.name);
  }
  for (const name of values) types.delete(name);
  return { requires, modules, types, constructed: constructionCheck(ast, nodes) };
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

function declarationScope(node: AstNode) {
  const hoisted = t.isVariableDeclaration(node.parent, { kind: 'var' });
  // A loop can run the same class initializer multiple times. Each direct
  // construction still runs its fields unless a different value was assigned.
  const value = t.isVariableDeclarator(node) && t.isIdentifier(node.id) ? node.init : node;
  for (let child = node; child.parent; child = child.parent) {
    const scope = child.parent;
    // Parameter defaults cannot see bindings declared in the function body.
    if (t.isFunction(scope)) return { scope: scope.body, value };
    if (t.isProgram(scope) || t.isFunctionParent(scope)) return { scope, value };
    if (!hoisted && scope.parent && t.isScope(scope, scope.parent)) return { scope, value };
  }
}

/** Reuse the flat walk. Babel's scope traversal overflows on deep expressions.
 * A non-class binding shadows an outer class just as another class would.
 */
function localClassLookup(nodes: readonly AstNode[]) {
  type Bindings = Map<string, { owner: t.Class; writes: Map<t.Node, number> } | null>;
  const scopes = new Map<t.Node, Bindings>();
  function bind(
    scope: t.Node,
    ids: Record<string, t.Identifier>,
    value: t.Node | null | undefined,
  ) {
    const bindings: Bindings = scopes.get(scope) ?? new Map();
    for (const name of Object.keys(ids)) {
      const owner = t.isClass(value) && !bindings.has(name) ? value : null;
      bindings.set(name, owner && { owner, writes: new Map() });
    }
    scopes.set(scope, bindings);
  }
  for (const node of nodes) {
    if (t.isFunction(node) || t.isCatchClause(node) || t.isClassExpression(node)) {
      bind(node, t.getBindingIdentifiers(node), node);
      // A var declaration in the body can redeclare a parameter.
      if (t.isFunction(node)) scopes.set(node.body, new Map(scopes.get(node)));
    }
    if (
      t.isVariableDeclarator(node) ||
      t.isClassDeclaration(node) ||
      t.isFunctionDeclaration(node)
    ) {
      const slot = declarationScope(node);
      if (slot) bind(slot.scope, t.getOuterBindingIdentifiers(node), slot.value);
    }
  }
  return (site: AstNode, name: string) => {
    for (let child = site; child.parent; child = child.parent) {
      const parent = child.parent;
      if ((t.isMethod(parent) && parent.key === child) || t.isDecorator(child)) continue;
      if (t.isSwitchStatement(parent) && parent.discriminant === child) continue;
      const bindings = scopes.get(parent);
      if (bindings?.has(name)) return bindings.get(name);
    }
  };
}

/** Assignment takes effect after its operands. A loop writes the iteration
 * variable after evaluating the iterable, before entering the body.
 */
function writePosition(node: AstNode) {
  if (t.isForXStatement(node)) return nodeEnd(node.right);
  if (t.isAssignmentExpression(node)) {
    // A class binding is truthy and non-null until it has been replaced.
    if (node.operator === '||=' || node.operator === '??=') return;
    return nodeEnd(node);
  }
  if (t.isUpdateExpression(node)) return nodeEnd(node);
}

/** A conditional write only rules out constructions on that same branch. */
function writeRegion(node: AstNode): t.Node {
  if (t.isForXStatement(node)) return node.body;
  while (node.parent && !maySkip(node.parent, node)) node = node.parent;
  return node;
}

function hasPriorWrite(site: AstNode, writes: ReadonlyMap<t.Node, number>) {
  if (!writes.size) return false;
  for (let node: AstNode | undefined = site; node; node = node.parent) {
    if ((writes.get(node) ?? Infinity) <= nodeStart(site)) return true;
  }
  return false;
}

/** Resolve direct `new A()` sites by binding, so a shadowed name can't activate another class. */
function initializedClasses(
  ast: t.File & { errors?: ParseError[] },
  nodes: readonly AstNode[],
  immediate: ReadonlyMap<AstNode, string>,
) {
  const classes = new Set<t.Class>();
  // A recovered duplicate declaration has no unambiguous binding.
  if (!immediate.size || ast.errors?.some((error) => error.reasonCode === 'VarRedeclaration'))
    return classes;
  const lookup = localClassLookup(nodes);
  // A later write or one inside a deferred callback cannot undo an earlier load.
  // Keep the write on the binding, since a named class can also refer to itself.
  for (const node of nodes) {
    const at = writePosition(node);
    if (at === undefined) continue;
    const region = writeRegion(node);
    for (const name of Object.keys(t.getAssignmentIdentifiers(node))) {
      const writes = lookup(node, name)?.writes;
      if (writes && at < (writes.get(region) ?? Infinity) && loadKind(node) === 'static') {
        writes.set(region, at);
      }
    }
  }
  for (const [site, name] of immediate) {
    const binding = lookup(site, name);
    if (binding && !hasPriorWrite(site, binding.writes)) classes.add(binding.owner);
  }
  return classes;
}

/** Classify construction sites before checking loads, so loadKind never re-enters itself. */
function constructionCheck(ast: t.File, nodes: readonly AstNode[]): ReadonlySet<t.Class> {
  if (!nodes.some((node) => t.isClass(node))) return new Set();
  const immediate = new Map<AstNode, string>();
  for (const node of nodes) {
    if (t.isNewExpression(node) && t.isIdentifier(node.callee) && loadKind(node) === 'static') {
      immediate.set(node, node.callee.name);
    }
  }
  return initializedClasses(ast, nodes, immediate);
}

function constructedImmediately(member: AstNode, constructed?: ReadonlySet<t.Class>): boolean {
  const owner = member.parent?.parent;
  if (!t.isClass(owner)) return false;
  if (t.isNewExpression(owner.parent) && owner.parent.callee === owner) return true;
  return constructed?.has(owner) ?? false;
}

/** Decorators and computed keys run at definition time, instance fields at construction. */
function runsLater(parent: AstNode, child: AstNode, constructed?: ReadonlySet<t.Class>): boolean {
  if (
    t.isClassProperty(parent) ||
    t.isClassPrivateProperty(parent) ||
    t.isClassAccessorProperty(parent)
  ) {
    return !parent.static && parent.value === child && !constructedImmediately(parent, constructed);
  }
  if (!t.isFunction(parent) || t.isDecorator(child)) return false;
  if ('key' in parent && parent.key === child) return false;
  if (t.isClassMethod(parent, { kind: 'constructor' }))
    return !constructedImmediately(parent, constructed);
  const call = parent.parent;
  return parent.generator || !isCall(call) || call.callee !== parent;
}

const within = (outer: t.Node, inner: t.Node) =>
  nodeStart(outer) <= nodeStart(inner) && nodeEnd(inner) <= nodeEnd(outer);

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

/** An earlier statement or comma operand must run on every path to the load. */
function precedesLoad(suspension: AstNode, load: AstNode): boolean {
  for (let child = suspension; child.parent; child = child.parent) {
    const parent = child.parent;
    if (t.isFunction(parent) || maySkip(parent, child)) return false;
    if (t.isBlockStatement(parent))
      return within(parent, load) && nodeEnd(child) <= nodeStart(load);
    if (t.isSequenceExpression(parent) && within(parent, load)) {
      return nodeEnd(child) <= nodeStart(load);
    }
  }
  return false;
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
    return (forAwait && within(node.body, load)) || precedesLoad(node, load);
  });
}

/** Synchronous require and construction need no await. */
function loadKind(node: AstNode, constructed?: ReadonlySet<t.Class>): ImportKind {
  let awaited = false;
  // After an await in an async IIFE, the rest runs once module initialization has moved on.
  let suspended = false;
  for (let child = node; child.parent; child = child.parent) {
    const parent = child.parent;
    if (runsLater(parent, child, constructed)) return 'deferred';
    // An await around the IIFE's call makes the module wait for all of it.
    if (t.isAwaitExpression(parent)) [awaited, suspended] = [true, false];
    // An await in an async IIFE suspends that function. The module must await its call.
    if (t.isFunction(parent) && parent.body === child) {
      awaited = false;
      if (parent.async && suspendsBefore(parent, node)) suspended = true;
    }
  }
  if (suspended) return 'deferred';
  return t.isImportExpression(node) && !awaited ? 'deferred' : 'static';
}

function rawImportOf(
  node: AstNode,
  { types, requires, modules, constructed }: ReturnType<typeof fileBindings>,
): RawImport | undefined {
  switch (node.type) {
    case 'ImportDeclaration':
    case 'ExportNamedDeclaration':
    case 'ExportAllDeclaration':
      if (!node.source) return;
      return {
        specifier: node.source,
        kind: isTypeOnly(node, types) ? 'type-only' : 'static',
      };
    case 'TSImportType':
      return { specifier: node.source, kind: 'type-only' };
    case 'TSImportEqualsDeclaration':
      if (!t.isTSExternalModuleReference(node.moduleReference)) return;
      return {
        specifier: node.moduleReference.expression,
        kind: node.importKind === 'type' ? 'type-only' : 'static',
        commonJs: true,
      };
    case 'ImportExpression':
      return { specifier: node.source, kind: loadKind(node, constructed), commonJs: false };
    case 'CallExpression':
    case 'OptionalCallExpression': {
      const { callee } = node;
      const loads = t.isIdentifier(callee)
        ? requires.has(callee.name)
        : isCreateRequireCall(callee, modules);
      if (!loads) return;
      return {
        specifier: node.arguments[0],
        kind: loadKind(node, constructed),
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

/** An explicit extension rules out CommonJS directory fallback even if no file matches. */
function explicitTargets(written: string) {
  if (EXPLICIT_TARGET.test(written)) return [written];
  const extension = path.posix.extname(written);
  const suffixes = TS_SUFFIXES_BY_JS_EXTENSION[extension];
  if (!suffixes) return;
  const base = written.slice(0, -extension.length);
  return suffixes.map((suffix) => base + suffix);
}

function resolveWritten(
  root: string,
  written: string,
  sourceFiles: ReadonlySet<string>,
  commonJs: boolean,
): string | undefined {
  const firstMatch = (files: readonly string[]) =>
    files.find(
      (file) =>
        sourceFiles.has(file) || (file.endsWith('.json') && existsSync(path.join(root, file))),
    );
  const targets = explicitTargets(written);
  if (targets) return firstMatch(targets);
  if (!commonJs) return undefined;
  const asFile = (base: string) =>
    COMMONJS_FILE_SUFFIXES.map((suffix) => base + suffix).find((file) => sourceFiles.has(file)) ??
    (existsSync(path.join(root, `${base}.json`)) ? `${base}.json` : undefined);
  const asIndex = (base: string) => asFile(path.posix.join(base, 'index'));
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
      const found = firstMatch(explicitTargets(entry) ?? []) ?? asFile(entry) ?? asIndex(entry);
      if (found) return found;
    }
  }
  return asIndex(written);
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

/** Normalize small expressions. A computed table key distinguishes identical loaders. */
function computedSite(node: AstNode, text: string): string {
  // Babel's printer recurses. Bound its input with the iterative walk and
  // retain the exact expression for larger calls and keys.
  const print = (part: t.Node) =>
    collectDescendants(part).length > 128
      ? nodeText(text, part)
      : generate(part, { comments: false, concise: true }).code;
  const call = print(node);
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (t.isObjectProperty(parent) && parent.computed) return `[${print(parent.key)}] ${call}`;
  }
  return call;
}

/** A relative specifier or computed call, in source order. No AST is retained. */
export interface ImportSite {
  specifier: string;
  kind: ImportKind;
  commonJs?: boolean;
  start: number;
  end: number;
  /** Only syntax that can be redirected without changing the imported bindings. */
  imported?: string[];
  forwarded?: string[];
  bareImport?: { start: number; end: number };
}

function namedBindings(node: AstNode, barrel: boolean, text: string) {
  if (t.isImportDeclaration(node)) {
    // Even an empty `with {}` clause must stay attached to its import.
    const tail = text.slice(nodeEnd(node.source), nodeEnd(node)).trim();
    if (tail && tail !== ';') return;
    const imported = node.specifiers.map((s) =>
      t.isImportSpecifier(s) && t.isIdentifier(s.imported) ? s.imported.name : '',
    );
    if (imported.length && imported.every(Boolean)) return { imported };
    const start = nodeStart(node);
    if (text.slice(start, nodeStart(node.source)).trim() === 'import') {
      return { bareImport: { start, end: nodeEnd(node) } };
    }
  }
  if (barrel && t.isExportNamedDeclaration(node)) {
    const forwarded = node.specifiers.flatMap((s) =>
      t.isExportSpecifier(s) &&
      s.exportKind !== 'type' &&
      t.isIdentifier(s.local) &&
      t.isIdentifier(s.exported, { name: s.local.name })
        ? [s.local.name]
        : [],
    );
    return { forwarded };
  }
}

/** Keep a conservative fact for structural fixes while the AST is available.
 * The planner checks relative dependencies separately on the linked graph.
 */
function declarationOnly(statement: t.Statement): boolean {
  if (t.isImportDeclaration(statement)) return true;
  if (t.isExportNamedDeclaration(statement) && statement.source) return true;
  const decl = t.isExportNamedDeclaration(statement) ? statement.declaration : statement;
  if (!t.isVariableDeclaration(decl)) {
    return (
      t.isFunctionDeclaration(decl) ||
      t.isTSInterfaceDeclaration(decl) ||
      t.isTSTypeAliasDeclaration(decl)
    );
  }
  return (
    decl.kind === 'const' &&
    decl.declarations.every(
      ({ id, init }) =>
        t.isIdentifier(id) &&
        (t.isArrowFunctionExpression(init) ||
          t.isNumericLiteral(init) ||
          t.isStringLiteral(init) ||
          t.isBooleanLiteral(init) ||
          t.isNullLiteral(init)),
    )
  );
}

function isNamedBarrel(program: t.Program) {
  return (
    !program.directives.length &&
    program.body.every(
      (s) =>
        t.isExportNamedDeclaration(s) && s.source?.value.startsWith('.') && !s.attributes?.length,
    )
  );
}

function initialization(file: string, program: t.Program, packages: string[]) {
  // Only Node builtins have a known synchronous loader outside the graph.
  const builtins = packages
    .filter((name) => isBuiltin(name))
    .map((name) => name.replace(/^node:/, ''));
  const declarationsOnly =
    builtins.length === packages.length &&
    !isCommonJsFile(file) &&
    !DECLARATION_FILE.test(file) &&
    !program.directives.length &&
    program.body.every((statement) => declarationOnly(statement));
  return { builtins, declarationsOnly };
}

export function parseImportSites(
  file: string,
  text: string,
  describeComputed: typeof computedSite = computedSite,
) {
  const sites: ImportSite[] = [];
  const packages: string[] = [];
  // Without an explicit ESM mode, Babel can parse `await (expr)` as a call to an identifier.
  const mode = isCommonJsFile(file) ? 'unambiguous' : 'module';
  const { ast } = parseTypeScript(file, text, mode);
  const nodes = collectDescendants(ast);
  const barrel = isNamedBarrel(ast.program);
  const declarationFile = DECLARATION_FILE.test(file);
  const bindings = fileBindings(ast, nodes);
  for (const node of nodes) {
    const raw = rawImportOf(node, bindings);
    if (!raw) continue;
    const specifier = staticStringValue(raw.specifier);
    if (specifier !== undefined && !specifier.startsWith('.')) {
      if (raw.kind === 'static') packages.push(specifier);
      continue;
    }
    const location = specifier === undefined || !raw.specifier ? node : raw.specifier;
    sites.push({
      specifier: specifier ?? describeComputed(node, text),
      kind: declarationFile ? 'type-only' : raw.kind,
      commonJs: raw.commonJs,
      start: nodeStart(location),
      end: nodeEnd(location),
      ...(mode === 'module' && raw.kind === 'static' && namedBindings(node, barrel, text)),
    });
  }
  return { sites, ...initialization(file, ast.program, packages) };
}

/** Keep every report location even when several imports produce one graph edge. */
export function linkImports(
  root: string,
  file: string,
  { sites, declarationsOnly, builtins }: ReturnType<typeof parseImportSites>,
  sourceFiles: ReadonlySet<string>,
) {
  const edges = new Map<string, SourceImport>();
  const unresolvedSpecifiers: string[] = [];
  let dependsOnDisk = false;
  const linked = sites.map((site) => {
    const { specifier, kind, commonJs = isCommonJsFile(file) } = site;
    // Only JSON and CommonJS resolution can consult files outside sourceFiles.
    dependsOnDisk ||= commonJs || specifier.includes('.json');
    const target = specifier.startsWith('.')
      ? resolveRelative(root, file, specifier, sourceFiles, commonJs)
      : undefined;
    if (target) edges.set(`${target}\0${kind}`, { source: file, target, kind });
    else unresolvedSpecifiers.push(specifier);
    return { ...site, target };
  });
  return {
    edges: [...edges.values()],
    unresolvedSpecifiers,
    sites: linked,
    dependsOnDisk,
    declarationsOnly,
    builtins,
  };
}

export function importsOfFile(
  root: string,
  file: string,
  text: string,
  sourceFiles: ReadonlySet<string>,
  describeComputed: typeof computedSite = computedMarker,
) {
  return linkImports(root, file, parseImportSites(file, text, describeComputed), sourceFiles);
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
  return analyzeLayers(edges, lower, upper).violations;
}

type Parents = ReadonlyMap<string, string | undefined>;

function repeatedFile(before: Parents, file: string, after: Parents, exit: string) {
  const prefix = new Set<string>();
  for (let at: string | undefined = file; at; at = before.get(at)) prefix.add(at);
  for (let at: string | undefined = exit; at; at = after.get(at)) {
    if (prefix.has(at)) return at;
  }
}

/** ESLint also needs the paths to a violation to flag the import that connects them. */
export function analyzeLayers(
  edges: readonly SourceImport[],
  lower: string,
  upper: readonly string[],
) {
  const outgoing = new Map<string, string[]>();
  for (const { source, target } of edges) {
    const targets = outgoing.get(source);
    if (targets) targets.push(target);
    else outgoing.set(source, [target]);
  }
  // Keep the first path to each file. Map iteration also visits newly added files.
  function reachable(from: readonly string[], skip = new Set<string>()) {
    const reached = new Map<string, string | undefined>();
    for (const file of from) if (!skip.has(file)) reached.set(file, undefined);
    for (const file of reached.keys()) {
      for (const next of outgoing.get(file) ?? []) {
        if (!skip.has(next) && !reached.has(next) && !upper.includes(layerOf(next))) {
          reached.set(next, file);
        }
      }
    }
    return reached;
  }
  const lowerFiles = [...outgoing.keys()].filter((file) => layerOf(file) === lower);
  const fromLower = reachable(lowerFiles);
  const violations = edges
    .filter((e) => fromLower.has(e.source) && upper.includes(layerOf(e.target)))
    .sort((a, b) => compareCodeUnits(a.source, b.source) || compareCodeUnits(a.target, b.target));

  /** A simple path through file -> start needs disjoint routes on either side.
   * If the two routes share a file, at least one must avoid it. Try both choices.
   */
  function connects(file: string, start: string, exit: string, firstRoute: Parents) {
    const pending = [{ before: new Set<string>(), after: new Set([file]) }];
    let budget = IMPORT_CYCLE_WORK_LIMIT;
    for (let skip = pending.pop(); skip; skip = pending.pop()) {
      const before = skip.before.size ? reachable(lowerFiles, skip.before) : fromLower;
      const after = skip.after.size > 1 ? reachable([start], skip.after) : firstRoute;
      if (!before.has(file) || !after.has(exit)) continue;
      const repeated = repeatedFile(before, file, after, exit);
      if (!repeated) return true;
      // Bound the extra editor locations on tangled graphs. The actual
      // boundary edge is always reported independently of this search.
      budget -= 2 * edges.length;
      if (budget < 0) return false;
      pending.push({ before: new Set(skip.before).add(repeated), after: skip.after });
      if (repeated !== start && repeated !== exit) {
        pending.push({ before: skip.before, after: new Set(skip.after).add(repeated) });
      }
    }
    return false;
  }

  function hopsToViolations(file: string, candidates: readonly SourceImport[]) {
    const hops: [string, SourceImport][] = [];
    if (!candidates.length || !fromLower.has(file)) return hops;
    for (const start of new Set(outgoing.get(file))) {
      const layer = layerOf(start);
      if (layer === lower || upper.includes(layer)) continue;
      const reached = reachable([start], new Set([file]));
      for (const edge of candidates) {
        if (reached.has(edge.source) && connects(file, start, edge.source, reached)) {
          hops.push([start, edge]);
        }
      }
    }
    return hops;
  }
  return { violations, hopsToViolations };
}
