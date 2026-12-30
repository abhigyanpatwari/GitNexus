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
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { generate } from '@babel/generator';
import type { ParseError } from '@babel/parser';
import * as t from '@babel/types';
import { minimatch } from 'minimatch';
import { findImportCycles, IMPORT_CYCLE_WORK_LIMIT } from '../../src/core/graph/import-cycles.js';
import { compareCodeUnits } from '../../src/lib/utils.js';
import {
  collectDescendants,
  forEachChild,
  identifierNames,
  nodeEnd,
  nodeStart,
  nodeText,
  parseTypeScript,
  staticStringValue,
  type AstNode,
} from '../parse-typescript-source.js';

export const LOWER_LAYER = 'core';
export const UPPER_LAYERS: readonly string[] = ['cli', 'mcp', 'server'];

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
const isCommonJsFile = (file: string): boolean => file.endsWith('.cts') || file.endsWith('.cjs');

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

/** These TypeScript wrappers disappear before the expression is evaluated. */
function erasedWrapper(node: t.Node | null | undefined) {
  return (
    t.isTSAsExpression(node) ||
    t.isTSNonNullExpression(node) ||
    t.isTSTypeAssertion(node) ||
    t.isTSSatisfiesExpression(node) ||
    t.isTSInstantiationExpression(node)
  );
}

function unwrap(node: t.Node | null | undefined) {
  while (erasedWrapper(node)) node = node.expression;
  return node;
}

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
  node = unwrap(node);
  while (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const member = nodeModuleImport(node.property, node.computed);
    if (!member || (selected && member !== 'module')) return;
    selected ??= member;
    node = unwrap(node.object);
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

// For a rewrite we need proof of an emitted reference. A computed key in
// an interface or a value under a declare statement is insufficient.
function emittedUse(parent: AstNode) {
  if (!t.isExpression(parent) && !t.isReturnStatement(parent) && !t.isVariableDeclarator(parent))
    return false;
  for (let node: AstNode | undefined = parent; node; node = node.parent) {
    if (t.isTypeScript(node) || ('declare' in node && node.declare)) return false;
  }
  return true;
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

// One bit per binding makes snapshots immutable and lets equal paths share results.
type ClassBinding = { owner: t.Class; bit: bigint };

// TypeScript parameter properties wrap the actual binding and its optional default.
function parameterBinding(param: t.Function['params'][number]) {
  return t.isTSParameterProperty(param) ? param.parameter : param;
}

/** Reuse the flat walk. Babel's scope traversal overflows on deep expressions.
 * A non-class binding shadows an outer class just as another class would.
 */
function localClassLookup(nodes: readonly AstNode[]) {
  type Bindings = Map<string, ClassBinding | null>;
  const scopes = new Map<t.Node, Bindings>();
  // Only names used by new or extends can affect construction.
  const receivers = identifierNames(nodes, (node) => {
    if (t.isNewExpression(node)) return unwrap(node.callee);
    if (t.isClass(node)) return unwrap(node.superClass);
  });
  let bit = 1n;
  function bind(
    scope: t.Node,
    ids: Record<string, t.Identifier>,
    value: t.Node | null | undefined,
  ) {
    const bindings: Bindings = scopes.get(scope) ?? new Map();
    const owner = unwrap(value);
    for (const name of Object.keys(ids)) {
      if (!receivers.has(name)) continue;
      if (t.isClass(owner) && !bindings.has(name)) {
        bindings.set(name, { owner, bit });
        bit <<= 1n;
      } else bindings.set(name, null);
    }
    scopes.set(scope, bindings);
  }
  for (const node of nodes) {
    if (t.isFunction(node) || t.isCatchClause(node) || t.isClassExpression(node)) {
      // Babel's binding lookup skips the TSParameterProperty wrapper.
      const declaration = t.isClassMethod(node, { kind: 'constructor' })
        ? { ...node, params: node.params.map(parameterBinding) }
        : node;
      bind(node, t.getBindingIdentifiers(declaration), node);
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

function instanceField(
  node: t.Node,
): node is t.ClassProperty | t.ClassPrivateProperty | t.ClassAccessorProperty {
  return (
    (t.isClassProperty(node) ||
      t.isClassPrivateProperty(node) ||
      t.isClassAccessorProperty(node)) &&
    !node.static
  );
}

function immediatelyCalled(fn: AstNode) {
  let callee = fn;
  while (erasedWrapper(callee.parent)) callee = callee.parent;
  return isCall(callee.parent) && callee.parent.callee === callee ? callee.parent : undefined;
}

const firstSpread = (args: readonly t.Node[]) => args.findIndex((arg) => t.isSpreadElement(arg));

/** A default runs only for undefined. Leave unknown arguments and spread positions open. */
function defaultUse(args: readonly t.Node[], index: number, spread = firstSpread(args)) {
  if (spread >= 0 && index >= spread) return 'maybe';
  const value = unwrap(args[index]);
  if (!value || t.isUnaryExpression(value, { operator: 'void' })) return 'always';
  if (
    t.isLiteral(value) ||
    t.isUnaryExpression(value) ||
    t.isBinaryExpression(value) ||
    t.isObjectExpression(value) ||
    t.isArrayExpression(value) ||
    t.isFunction(value) ||
    t.isClassExpression(value) ||
    t.isNewExpression(value)
  )
    return 'never';
  return 'maybe';
}

/** Decorators and computed keys run at definition time, instance fields at construction. */
function runsLater(parent: AstNode, child: AstNode, active?: ReadonlySet<t.Node>): boolean {
  if (instanceField(parent)) return Object.is(parent.value, child) && !active?.has(parent);
  if (active && t.isAssignmentPattern(parent) && parent.right === child) {
    const fn = parent.parent;
    if (t.isTSParameterProperty(fn) || t.isClassMethod(fn, { kind: 'constructor' }))
      return !active.has(parent);
    if (!t.isFunction(fn)) return false;
    const call = immediatelyCalled(fn);
    return !!call && defaultUse(call.arguments, fn.params.indexOf(parent)) === 'never';
  }
  if (!t.isFunction(parent) || t.isDecorator(child)) return false;
  if (t.isMethod(parent) && parent.key === child) return false;
  if (t.isClassMethod(parent, { kind: 'constructor' })) return !active?.has(parent);
  return parent.generator || !immediatelyCalled(parent);
}

type Construction = { construct: t.Class; args: readonly t.Node[] };
type Snapshot = { restore: bigint };
type BindingStep =
  | { write: AstNode }
  | Snapshot
  | { jump: Snapshot }
  | { resume: Snapshot; outer: bigint }
  | { record: Map<string, bigint>; key: string };
type Step = AstNode | Construction | { required: AstNode } | { fields: t.Class } | BindingStep;

function enclosingScope<T extends t.Node>(node: AstNode, matches: (parent: t.Node) => parent is T) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (matches(parent)) return parent;
  }
}

function enclosingClass(node: AstNode) {
  return enclosingScope(node, t.isClass);
}

function scheduleNodes(pending: Step[], nodes: readonly AstNode[]) {
  for (let i = nodes.length - 1; i >= 0; i--) pending.push(nodes[i]);
}

function scheduleCall(
  fn: t.Function,
  args: readonly t.Node[],
  pending: Step[],
  active?: Set<t.Node>,
) {
  pending.push(fn.body);
  const spread = firstSpread(args);
  for (let i = fn.params.length - 1; i >= 0; i--) {
    const param = parameterBinding(fn.params[i]);
    if (!t.isAssignmentPattern(param)) {
      pending.push(param);
      continue;
    }
    // Bind the pattern even when the argument is omitted. The stack runs
    // the outer default first, then computed keys and nested defaults.
    pending.push(param.left);
    const use = defaultUse(args, i, spread);
    if (use === 'never') continue;
    active?.add(param);
    pending.push(use === 'always' ? { required: param.right } : param.right);
  }
}

function scheduleSuper(
  owner: t.Class,
  base: t.Class | undefined,
  args: readonly t.Node[],
  pending: Step[],
) {
  pending.push({ fields: owner });
  if (base) pending.push({ construct: base, args });
}

/** Base fields run before constructor parameters, derived fields after super(). */
function scheduleInstance(
  { construct: owner, args }: Construction,
  base: t.Class | undefined,
  active: Set<t.Node>,
  pending: Step[],
) {
  const ctor = owner.body.body.find((member) => t.isClassMethod(member, { kind: 'constructor' }));
  if (ctor) {
    active.add(ctor);
    scheduleCall(ctor, args, pending, active);
    if (owner.superClass) return;
  }
  scheduleSuper(owner, base, args, pending);
}

function scheduleFields(owner: t.Class, active: Set<t.Node>, pending: Step[]) {
  const members = owner.body.body;
  for (let i = members.length - 1; i >= 0; i--) {
    const field = members[i];
    if (!instanceField(field) || !field.value) continue;
    active.add(field);
    pending.push(field.value);
  }
}

function scheduleChildren(node: AstNode, pending: Step[]) {
  // The body of an immediately invoked function follows all its arguments.
  if (isCall(node)) {
    const fn = unwrap(node.callee);
    if (t.isFunction(fn)) {
      if (!fn.generator) scheduleCall(fn, node.arguments, pending);
      scheduleNodes(pending, node.arguments);
      return;
    }
  }
  const children: AstNode[] = [];
  forEachChild(node, (child) => {
    if (!runsLater(node, child)) children.push(child);
  });
  scheduleNodes(pending, children);
}

function writesBinding(node: AstNode) {
  // A class binding is truthy and non-null until it has been replaced.
  return (
    t.isUpdateExpression(node) ||
    (t.isAssignmentExpression(node) && node.operator !== '||=' && node.operator !== '??=')
  );
}

function loopBody(node: t.Node) {
  while (t.isLabeledStatement(node)) node = node.body;
  return t.isLoop(node) ? node.body : undefined;
}

/** A break resumes after its target. A continue still evaluates the loop test. */
function jumpTarget(node: AstNode): t.Node | undefined {
  if (t.isReturnStatement(node)) return enclosingScope(node, t.isFunction)?.body;
  if (!t.isBreakStatement(node) && !t.isContinueStatement(node)) return;
  const exits = t.isBreakStatement(node);
  const label = node.label?.name;
  for (let parent = node.parent; parent; parent = parent.parent) {
    const matches = label
      ? t.isLabeledStatement(parent) && parent.label.name === label
      : t.isLoop(parent) || (exits && t.isSwitchStatement(parent));
    if (matches) return exits ? parent : loopBody(parent);
  }
}

/** An await yields after its operand, a for-await after evaluating its iterable. */
function suspensionPoint(node: AstNode) {
  if (t.isAwaitExpression(node)) return node;
  if (t.isForOfStatement(node) && node.await) return node.right;
}

/** A caller that awaits the result stays on the same path. */
function suspensionExit(node: AstNode) {
  for (let fn = enclosingScope(node, t.isFunction); fn; fn = enclosingScope(fn, t.isFunction)) {
    let call: AstNode | undefined = immediatelyCalled(fn);
    if (!call) return;
    while (erasedWrapper(call.parent)) call = call.parent;
    if (!t.isAwaitExpression(call.parent)) return fn.body;
  }
}

// Intersect writes when paths meet. An unreachable path leaves every bit unchanged.
const NO_PATH = -1n;

function jumpSteps(nodes: readonly AstNode[]) {
  const arrivals = new Map<t.Node, Snapshot>();
  const jumps = new Map<t.Node, Snapshot>();
  for (const node of nodes) {
    const pause = suspensionPoint(node);
    const target = pause ? suspensionExit(node) : jumpTarget(node);
    if (!target) continue;
    const path = arrivals.get(target) ?? { restore: NO_PATH };
    arrivals.set(target, path);
    jumps.set(pause ?? node, path);
  }
  return (node: AstNode, pending: Step[]) => {
    const path = arrivals.get(node);
    if (path) {
      // A constructor may reach this same loop again before the outer visit finishes.
      pending.push({ resume: path, outer: path.restore });
      path.restore = NO_PATH;
    }
    const jump = jumps.get(node);
    if (jump) pending.push({ jump });
  };
}

/** A write on a branch only invalidates a binding on that branch. Two names
 * for one class expression still have different binding identities. */
function classBindings(nodes: readonly AstNode[]) {
  const lookup = localClassLookup(nodes);
  let written = 0n;
  const calls = new Map<bigint, Map<string, bigint>>();
  // Branching constructors can represent exponentially many assignment sets.
  // Bound snapshots by the size of the input. Further writes are uncertain,
  // so keep the original class as a possible receiver.
  let remaining = nodes.length;
  function expand({ construct, args }: Construction, pending: Step[]) {
    // Constructor defaults depend on the arguments. An implicit super call
    // forwards the original arguments to a different class.
    const key = `${nodeStart(construct)}:${args.length ? nodeStart(args[0]) : ''}`;
    const results = calls.get(written) ?? new Map<string, bigint>();
    const previous = results.get(key);
    if (previous !== undefined) {
      written = previous;
      return false;
    }
    // Mark in progress to stop mutual construction. Cache the writes when
    // the body finishes so another branch can replay them without rewalking it.
    calls.set(written, results);
    results.set(key, written);
    pending.push({ record: results, key });
    return true;
  }
  function assign(node: AstNode) {
    for (const name of Object.keys(t.getAssignmentIdentifiers(node))) {
      const binding = lookup(node, name);
      if (binding && !(written & binding.bit) && remaining > 0) {
        remaining--;
        written |= binding.bit;
      }
    }
  }
  function resolve(expr: AstNode) {
    const value = unwrap(expr);
    if (t.isClass(value)) return value;
    if (!t.isIdentifier(value)) return;
    const binding = lookup(expr, value.name);
    return binding && !(written & binding.bit) ? binding.owner : undefined;
  }
  function applyBinding(step: BindingStep) {
    if ('write' in step) assign(step.write);
    else if ('restore' in step) written = step.restore;
    else if ('jump' in step) {
      step.jump.restore &= written;
      written = NO_PATH;
    } else if ('resume' in step) {
      written &= step.resume.restore;
      step.resume.restore = step.outer;
    } else step.record.set(step.key, written);
  }
  return { assign, resolve, snapshot: () => written, applyBinding, expand };
}

/** Follow direct construction in evaluation order with an explicit worklist. */
function constructionCheck(ast: t.File & { errors?: ParseError[] }, nodes: readonly AstNode[]) {
  const active = new Set<t.Node>();
  if (!nodes.some((n) => t.isClass(n)) || !nodes.some((n) => t.isNewExpression(n))) return active;
  if (ast.errors?.some((error) => error.reasonCode === 'VarRedeclaration')) return active;
  const { assign, resolve, snapshot, applyBinding, expand } = classBindings(nodes);
  const scheduleJump = jumpSteps(nodes);
  const bases = new Map<t.Class, t.Class>();
  const pending: Step[] = [ast];
  function scheduleEffect(node: AstNode) {
    if (t.isClass(node) && node.superClass) {
      // extends captures the current value, even if the name changes later.
      const base = resolve(node.superClass);
      if (base) bases.set(node, base);
    } else if (t.isNewExpression(node) && loadKind(node, active) === 'static') {
      // Read the constructor now, but run it only after the arguments.
      const owner = resolve(node.callee);
      if (owner) pending.push({ construct: owner, args: node.arguments });
    } else if (t.isCallExpression(node) && t.isSuper(node.callee)) {
      const owner = enclosingClass(node);
      if (owner) scheduleSuper(owner, bases.get(owner), node.arguments, pending);
    } else if (writesBinding(node) && loadKind(node, active) === 'static') {
      pending.push({ write: node });
    }
  }
  function visit(node: AstNode, required = false) {
    const { parent } = node;
    if (!required && parent && maySkip(parent, node)) pending.push({ restore: snapshot() });
    if (t.isForXStatement(parent) && parent.body === node) assign(parent);
    scheduleJump(node, pending);
    scheduleEffect(node);
    scheduleChildren(node, pending);
  }
  for (let step = pending.pop(); step; step = pending.pop()) {
    if ('construct' in step) {
      if (expand(step, pending)) scheduleInstance(step, bases.get(step.construct), active, pending);
    } else if ('fields' in step) scheduleFields(step.fields, active, pending);
    else if ('required' in step) visit(step.required, true);
    else if ('type' in step) visit(step);
    else applyBinding(step);
  }
  return active;
}

const within = (outer: t.Node, inner: t.Node) =>
  nodeStart(outer) <= nodeStart(inner) && nodeEnd(inner) <= nodeEnd(outer);

/** Whether `parent` can run without running `child`. */
function maySkip(parent: AstNode, child: AstNode): boolean {
  if (t.isIfStatement(parent) || t.isConditionalExpression(parent)) return parent.test !== child;
  if (t.isSwitchStatement(parent)) return parent.discriminant !== child;
  if (t.isForStatement(parent)) return parent.body === child || Object.is(parent.update, child);
  if (t.isForXStatement(parent)) return parent.right !== child;
  // A do-while always enters its body. Both forms reach the test on fallthrough.
  if (t.isWhileStatement(parent)) return parent.body === child;
  if (t.isLogicalExpression(parent)) return parent.left !== child;
  if (t.isAssignmentPattern(parent)) return parent.right === child;
  if (t.isAssignmentExpression(parent)) {
    return parent.right === child && ['||=', '&&=', '??='].includes(parent.operator);
  }
  return (
    t.isTryStatement(parent) ||
    t.isOptionalCallExpression(parent) ||
    t.isOptionalMemberExpression(parent)
  );
}

/** Only count earlier operands that must execute on the way to this load.
 * A call or construction itself follows its arguments, including for an IIFE
 * whose body appears before the arguments in the source.
 */
function precedesLoad(suspension: AstNode, load: AstNode): boolean {
  for (let child = suspension; child.parent; child = child.parent) {
    const parent = child.parent;
    // Earlier arguments of an optional call are required if a later argument runs.
    if (t.isOptionalCallExpression(parent) && within(parent, load))
      return beforeOperand(parent, child, load);
    if (t.isFunction(parent) || maySkip(parent, child) || t.isLabeledStatement(parent))
      return false;
    if (!within(parent, load)) continue;
    return beforeOperand(parent, child, load);
  }
  return false;
}

function beforeOperand(parent: AstNode, child: AstNode, load: AstNode) {
  if (parent === load) return true;
  if (isCall(parent) && t.isFunction(unwrap(parent.callee)) && within(parent.callee, load))
    return true;
  // Destructuring defaults follow evaluation of the source on the right.
  if (t.isVariableDeclarator(parent)) return Object.is(parent.init, child);
  if (t.isAssignmentExpression(parent) && t.isPattern(parent.left)) return parent.right === child;
  return nodeEnd(child) <= nodeStart(load);
}

/** Whether every path through `fn` itself (not a nested function) to `load` first suspends it. */
function suspendsBefore(fn: t.Function, load: AstNode): boolean {
  let skippedUntil = 0;
  return collectDescendants(fn.body).some((node: AstNode) => {
    const target = jumpTarget(node);
    if (target && !within(target, load)) skippedUntil = Math.max(skippedUntil, nodeEnd(target));
    if (!suspensionPoint(node)) return false;
    if (nodeStart(node) < skippedUntil) return false;
    if (enclosingScope(node, t.isFunction) !== fn) return false;
    // `for await` suspends before its first iteration, even over an empty iterable.
    return (t.isForOfStatement(node) && within(node.body, load)) || precedesLoad(node, load);
  });
}

/** Synchronous require and construction need no await. */
function loadKind(node: AstNode, constructed?: ReadonlySet<t.Node>): ImportKind {
  let awaited = false;
  // After an await in an async IIFE, the rest runs once module initialization has moved on.
  let suspended = false;
  for (let child = node; child.parent; child = child.parent) {
    const parent = child.parent;
    if (runsLater(parent, child, constructed)) return 'deferred';
    if (t.isAwaitExpression(parent)) awaited = true;
    // Every enclosing invocation must await a suspended inner function.
    if (!t.isFunction(parent) || parent.body !== child) continue;
    if (suspended && !awaited) return 'deferred';
    awaited = false;
    suspended ||= parent.async && suspendsBefore(parent, node);
  }
  return !awaited && (suspended || t.isImportExpression(node)) ? 'deferred' : 'static';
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
  let written = path.posix.join(path.posix.dirname(from), specifier);
  // Helpers beside dist/ load emitted files. Resolve those against their source
  // owners even on a clean checkout or when an old build is present.
  if (written.startsWith('../dist/')) written = written.slice('../dist/'.length);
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

/** Check the package files list while linting. The pack integration test also
 * checks npm's final selection, including nested ignore files. */
function listedForPackaging(root: string, name: string): boolean {
  const manifest = path.join(root, '../package.json');
  if (!existsSync(manifest)) return true;
  const { files } = JSON.parse(readFileSync(manifest, 'utf8'));
  if (files === undefined) return true;
  return (
    Array.isArray(files) &&
    files.some(
      (pattern) =>
        typeof pattern === 'string' &&
        (name.startsWith(pattern + '/') || minimatch(name, pattern, { nonegate: true })),
    )
  );
}

/** A .cjs path inside src/ must still resolve to a scanned TypeScript module. */
function resolvePackageAsset(root: string, written: string): string | undefined {
  const file = path.resolve(root, written);
  // The normalized path must leave the source tree by exactly one level.
  const relative = path.relative(root, file).split(path.sep).join('/');
  if (!relative.startsWith('../') || relative.startsWith('../../')) return;
  try {
    if (statSync(file).isFile() && listedForPackaging(root, relative.slice(3))) return relative;
  } catch {
    return undefined;
  }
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
  if (path.posix.extname(written) === '.cjs') {
    const asset = resolvePackageAsset(root, written);
    if (asset) return asset;
  }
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

type StartupBuiltin = { name: string; start: number };

// Only direct ESM imports can guarantee a replacement load. A require
// may be conditional and TypeScript erases unused imports and `import {}`.
function startupBuiltins(program: t.Program, text: string, nodes: readonly AstNode[]) {
  const imports = new Map<string, StartupBuiltin>();
  const loads = new Set<StartupBuiltin>();
  for (const node of program.body) {
    if (!t.isImportDeclaration(node) || node.importKind === 'type' || !isBuiltin(node.source.value))
      continue;
    const load = { name: node.source.value.replace(/^node:/, ''), start: nodeStart(node) };
    if (namedBindings(node, false, text)?.bareImport) loads.add(load);
    for (const s of node.specifiers) {
      if (!t.isImportSpecifier(s, { importKind: 'type' })) imports.set(s.local.name, load);
    }
  }
  if (imports.size) {
    for (const load of emittedImports(imports, nodes)) loads.add(load);
  }
  return [...loads];
}

function emittedImports(imports: Map<string, StartupBuiltin>, nodes: readonly AstNode[]) {
  const used = new Set<string>();
  for (const node of nodes) {
    if (!t.isIdentifier(node) || !imports.has(node.name)) continue;
    const parent = node.parent;
    if (!parent || t.isImportDeclaration(parent.parent)) continue;
    // Even one shadowing declaration makes a proof by name unreliable.
    if (t.isBinding(node, parent, parent.parent)) imports.delete(node.name);
    else if (t.isReferenced(node, parent, parent.parent) && emittedUse(parent)) used.add(node.name);
  }
  return [...imports].filter(([local]) => used.has(local)).map(([, load]) => load);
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
  return {
    sites,
    startupBuiltins: startupBuiltins(ast.program, text, nodes),
    ...initialization(file, ast.program, packages),
  };
}

/** Keep every report location even when several imports produce one graph edge. */
export function linkImports(
  root: string,
  file: string,
  { sites, declarationsOnly, builtins, startupBuiltins }: ReturnType<typeof parseImportSites>,
  sourceFiles: ReadonlySet<string>,
) {
  const edges = new Map<string, SourceImport>();
  const unresolvedSpecifiers: string[] = [];
  let dependsOnDisk = false;
  const linked = sites.map((site) => {
    const { specifier, kind, commonJs = isCommonJsFile(file) } = site;
    // ES imports of JSON and packaged helpers also depend on files outside sourceFiles.
    dependsOnDisk ||= commonJs || specifier.includes('.json') || specifier.endsWith('.cjs');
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
    startupBuiltins,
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

/** Visit source files and only the package helpers they reach. Set iteration
 * visits newly added helpers once, even when their imports form a cycle. */
export function* walkImports<T extends { edges: readonly SourceImport[] }>(
  sourceFiles: Iterable<string>,
  read: (file: string) => T | undefined,
  onlyKind?: ImportKind,
) {
  const pending = new Set(sourceFiles);
  for (const file of pending) {
    const entry = read(file);
    if (!entry) throw new Error(`Missing imports for ${file}`);
    yield [file, entry] as const;
    for (const { target, kind } of entry.edges) {
      if (onlyKind && kind !== onlyKind) continue;
      if (target.endsWith('.cjs')) pending.add(target);
    }
  }
}

/** Every relative import under `root`, one edge per (file, target, kind). */
export function scanSourceImports(root: string): SourceImportScan {
  const sourceFiles = new Set(listSourceFiles(root));
  const entries = walkImports(sourceFiles, (file) => {
    const text = readFileSync(path.join(root, file), 'utf8');
    return importsOfFile(root, file, text, sourceFiles, computedSite);
  });
  const edges: SourceImport[] = [];
  const files: string[] = [];
  const unresolved: string[] = [];
  for (const [file, found] of entries) {
    files.push(file);
    edges.push(...found.edges);
    unresolved.push(...found.unresolvedSpecifiers.map((s) => `${file}: ${s}`));
  }
  return { files, edges, unresolved };
}

/** Render an edge as `importer -> imported (kind)`. */
export const describeEdge = (e: SourceImport): string => `${e.source} -> ${e.target} (${e.kind})`;

/** Name a shared directory once so long cycles stay readable. */
export function describeCycle(files: readonly string[]): string {
  const dir = path.posix.dirname(files[0]);
  if (dir !== '.' && files.every((file) => path.posix.dirname(file) === dir)) {
    return `${dir}: ${files.map((file) => path.posix.basename(file)).join(' > ')}`;
  }
  return files.join(' > ');
}

/**
 * Cycles over `static` edges only, each as its files with the first repeated
 * last. Return the failure separately so editors can still check layers.
 */
export function searchInitializationCycles(edges: readonly SourceImport[]): {
  cycles: string[][];
  error?: Error;
} {
  const report = findImportCycles(edges.filter((e) => e.kind === 'static'));
  if (report.enumeration !== 'complete') {
    const error = new Error(
      `cycle search was ${report.enumeration} (limit of ${report.limit} ${report.reason}). Cannot rule out new cycles.`,
    );
    return { cycles: [], error };
  }
  return { cycles: report.cycles.map((cycle) => [...cycle]) };
}

/** Architecture checks must fail if the complete cycle set is unavailable. */
export function findInitializationCycles(edges: readonly SourceImport[]): string[][] {
  const { cycles, error } = searchInitializationCycles(edges);
  if (error) throw error;
  return cycles;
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
