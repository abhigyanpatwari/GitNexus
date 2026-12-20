/** Binding-aware HTTP evidence collected from the provider's existing AST. */
import type Parser from 'tree-sitter';
import {
  isPlatformRequest,
  forwardedOptions,
  optionValue,
  requestLiteral,
  requestUrl,
  resolveOption,
} from './request-options.js';
import { appMethodAt, miniProgramFacts, type MiniProgramFacts } from './mini-program.js';
import { isBuiltin } from 'node:module';
import { buildScopeTree, lookupLexicalName, type ParsedFile } from 'gitnexus-shared';
import type {
  CalleeTarget,
  FetchWrapperCall,
  FetchWrapperFacts,
  FetchWrapperReexport,
  ForwardedCallee,
} from '../../route-extractors/fetch-wrapper.js';
import type { FetchMountEvidence } from '../../workers/parse-worker.js';
import { stripLeadingTemplatePrefix } from '../../route-extractors/route-path.js';
import { fetchWrapperMethodForFile } from '../fetch-wrapper-syntax.js';
import {
  readFetchUrlExpression,
  type FetchUrlArgument,
  type FetchUrlExpression,
} from '../../route-extractors/fetch-url-expression.js';
import {
  createCommonJsExports,
  fetchMethod,
  GLOBAL_OBJECTS,
  memberKey,
  readsEnvironmentOnly,
  readUrlBasePath,
  plainString,
  urlBaseName,
  type UrlBaseBinding,
  type UrlBaseScope,
} from './fetch-url-base.js';
import {
  bindingKey,
  createLexicalBindings,
  importBindingKey,
  isCommonJsGlobal,
  isModuleExports,
  LEXICAL_FUNCTION_TYPES,
  parameterPattern,
  patternBindingNames,
  TRANSPARENT_EXPRESSION_TYPES,
  transparentInner,
  type LexicalBindings,
} from '../../route-extractors/lexical-bindings.js';

import type { FetchUrlBase, FetchUrlConstant } from '../../route-extractors/fetch-url-base.js';

type Node = Parser.SyntaxNode;
export interface FetchWrapperContext {
  bindings: LexicalBindings;
  miniProgram(): MiniProgramFacts | undefined;
  requestEvidence(call: Node, argument: Node): FetchMountEvidence;
  facts(definition: Node, nameNode?: Node): FetchWrapperFacts | undefined;
  calls(): FetchWrapperCall[];
  /** Include initialization order when serializing facts for cross-module resolution. */
  reexports(withLoadOrder?: boolean): FetchWrapperReexport[];
  /** What the leading `${name}` of a URL template names, when it may hold a path. */
  urlBase(url: Node | null | undefined, direct?: boolean): FetchUrlBase | undefined;
  /** Exported bindings whose value reads as a URL base with a path. */
  urlConstants(withLoadOrder?: boolean): FetchUrlConstant[];
}

const firstNamed = (node: Node | null | undefined): Node | null =>
  node ? transparentInner(node) : null;

// For generic calls the grammar includes the prefix of `void f<T>()` or
// `await f<T>()` in the callee. A void expression in a value position still drops its operand.
function callPrefixOperand(node: Node | null): Node | null {
  while (
    node?.type === 'await_expression' ||
    (node?.type === 'unary_expression' && node.childForFieldName('operator')?.text === 'void')
  )
    node = firstNamed(node);
  return node;
}

function calleeName(node: Node | null): string | undefined {
  node = callPrefixOperand(node);
  // Unlike constant names, configured wrapper names may start with this/super.
  const parts: string[] = [];
  while (node?.type === 'member_expression') {
    const property = node.childForFieldName('property');
    if (property?.type !== 'property_identifier') return undefined;
    parts.push(property.text);
    node = node.childForFieldName('object');
  }
  if (!node || !['identifier', 'this', 'super'].includes(node.type)) return undefined;
  parts.push(node.text);
  parts.reverse();
  return parts.join('.');
}

const UNWRAPPED_TYPES: ReadonlySet<string> = new Set([
  ...TRANSPARENT_EXPRESSION_TYPES,
  'await_expression',
]);
function unwrap(node: Node | null): Node | null {
  while (node && UNWRAPPED_TYPES.has(node.type)) node = firstNamed(node);
  return node;
}
/** Argument forms that can carry a parameter's value into a call. */
const CARRYING_TYPES: ReadonlySet<string> = new Set([
  'identifier',
  'template_string',
  'binary_expression',
]);
const NO_BINDINGS: ReadonlySet<string> = new Set();
/**
 * Blocks whose `export` gives a member of the block, not an export of the
 * module: `namespace N {}`, `module N {}`, `declare global {}`.
 */
const NAMESPACE_TYPES: ReadonlySet<string> = new Set([
  'internal_module',
  'module',
  'ambient_declaration',
]);
/** Merged blocks see the exported members of their own qualified namespace. */
function namespaceOwners(node: Node): string[] {
  const names: string[] = [];
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (!NAMESPACE_TYPES.has(scope.type)) continue;
    const name = scope.childForFieldName('name');
    if (
      !name ||
      !['identifier', 'nested_identifier'].includes(name.type) ||
      name.text.includes('\\')
    )
      return ['*'];
    names.unshift(name.text.replaceAll(/\s+/g, ''));
  }
  const owners: string[] = [];
  let qualified = '';
  for (const name of names.join('.').split('.').filter(Boolean)) {
    qualified = qualified ? `${qualified}.${name}` : name;
    owners.push(qualified);
  }
  return owners;
}
/** Declarations that export a class: a value, though TypeScript names it by a type identifier. */
const CLASS_DECLARATION_TYPES: ReadonlySet<string> = new Set([
  'class_declaration',
  'abstract_class_declaration',
]);
/** Exported declarations that hold no value this analysis reads: a namespace, an import alias. */
const OPAQUE_DECLARATION_TYPES: ReadonlySet<string> = new Set([
  'internal_module',
  'module',
  'import_alias',
]);
/**
 * Nodes inside which `this` and `arguments` are not the module's: a function
 * that is not an arrow, a class body.
 */
const OWN_THIS_TYPES: ReadonlySet<string> = new Set(
  [...LEXICAL_FUNCTION_TYPES, 'class_body'].filter((type) => type !== 'arrow_function'),
);
/** The names of the global object: a member of one is a global of the others, and a bare name. */
const globalRoot = (name: string): string => (GLOBAL_OBJECTS.has(name) ? 'globalThis' : name);
function addMember(map: Map<string, Set<string>>, owner: string, member: string): void {
  const members = map.get(owner);
  if (members) members.add(member);
  else map.set(owner, new Set<string>().add(member));
}

/** A member alias writes through its root. Only a direct alias names the whole object. */
function aliasLinks(bindingValues: ReadonlyMap<string, Node>) {
  const roots = new Map<string, Set<string>>();
  const directAliases = new Map<string, Set<string>>();
  for (const [id, value] of bindingValues) {
    let object = unwrap(value);
    const direct = object?.type === 'identifier';
    while (object?.type === 'member_expression' || object?.type === 'subscript_expression')
      object = unwrap(object.childForFieldName('object'));
    if (object?.type !== 'identifier') continue;
    const alias = id.slice(id.lastIndexOf('\0') + 1);
    const root = globalRoot(object.text);
    addMember(roots, alias, root);
    if (direct) addMember(directAliases, root, alias);
  }
  return { roots, directAliases };
}

function propagateWriteTimes(
  writtenRoots: Map<string, number>,
  roots: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  // Propagate the earliest write first, visiting each alias and root once.
  const writes = [...writtenRoots].sort((a, b) => a[1] - b[1]);
  writtenRoots.clear();
  for (const [name, at] of writes) {
    const pending = [name];
    for (let alias = pending.pop(); alias !== undefined; alias = pending.pop()) {
      if (writtenRoots.has(alias)) continue;
      writtenRoots.set(alias, at);
      for (const root of roots.get(alias) ?? []) pending.push(root);
    }
  }
}

/** Where a member name and a decorator run: when the class or the object is created. */
const CREATION_TYPES: ReadonlySet<string> = new Set(['computed_property_name', 'decorator']);
/** What a member name or a decorator belongs to: the class or the object being created. */
const CREATED_TYPES: ReadonlySet<string> = new Set([
  'class',
  'class_declaration',
  'abstract_class_declaration',
  'object',
  'object_pattern',
]);
/** Calls that write members of their first argument. */
const MEMBER_WRITERS: ReadonlySet<string> = new Set([
  'Object.assign',
  'Object.defineProperty',
  'Object.defineProperties',
  'Reflect.set',
  'Reflect.defineProperty',
  'Reflect.deleteProperty',
]);
const SKIPPED_TYPES: ReadonlySet<string> = new Set([
  'comment',
  'type_annotation',
  'type_parameters',
  'type_arguments',
  'import_statement',
]);
/** Node types whose handlers need the node itself; the walk reads others from the cursor. */
const INSPECTED_TYPES: ReadonlySet<string> = new Set([
  'variable_declarator',
  'required_parameter',
  'optional_parameter',
  'assignment_pattern',
  'object_assignment_pattern',
  'catch_clause',
  'assignment_expression',
  'augmented_assignment_expression',
  'update_expression',
  'unary_expression',
  'for_in_statement',
  'export_statement',
  'export_specifier',
  'call_expression',
  'return_statement',
  'import_alias',
]);
/** Fetch implementations imported from packages, by module specifier and export name.
 * A namespace or `require` value is recorded under the specifier itself. */
const FETCH_EXPORTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['node-fetch', new Set(['default', 'node-fetch'])],
  ['cross-fetch', new Set(['default', 'fetch', 'cross-fetch'])],
  ['isomorphic-fetch', new Set(['default', 'isomorphic-fetch'])],
  ['whatwg-fetch', new Set(['fetch'])],
  ['undici', new Set(['fetch'])],
]);

interface Region {
  node: Node;
  edges: Set<Region>;
  calls: Node[];
  returns: Node[];
}
/** A visited ancestor of the cursor. */
interface Frame {
  type: string;
  /** Whether it is its parent's first non-comment named child, which `unwrap` follows. */
  first: boolean;
  /** Its field in the parent; read only for nodes a stored binding may be found through. */
  field?: string;
  /** Present only for node types whose handlers inspect the node. */
  node?: Node;
  region: Region;
  classRegion?: Region;
  /** How children are assigned regions: `inner` is the callable or the deferred class body. */
  children: 'plain' | 'callable' | 'class' | 'field';
  inner: Region;
  isStatic?: boolean;
  defaultExport?: boolean;
  /** Whether a non-comment named child has been visited. */
  named: boolean;
  /** Inside an instance-field initializer, which runs at construction, after the module body. */
  deferred?: boolean;
  /** Inside recovered syntax: only complete calls are trusted there. */
  error?: boolean;
}

/** Static loader targets available while a module initializes. A call whose
 * specifier the import extractor could not resolve, or a reference that passes
 * the loader elsewhere, can re-enter any module on the current load stack. */
export function snapshotDependencies(file: ParsedFile): string[] | undefined {
  const starts = new Set(
    file.parsedImports.flatMap((imp) =>
      imp.atRange ? [`${imp.atRange.startLine}:${imp.atRange.startCol}`] : [],
    ),
  );
  // A `require` the file declares is not the loader: a call to it loads nothing.
  const sites = file.referenceSites.filter((site) => site.name === 'require');
  const scopes = sites.length > 0 ? buildScopeTree(file.scopes) : undefined;
  for (const site of sites) {
    const status = scopes
      ? lookupLexicalName(site.lookupScope ?? site.inScope, 'require', { scopes }).status
      : 'absent';
    if (status !== 'absent') continue;
    if (
      site.kind === 'read' ||
      (site.kind === 'call' && !starts.has(`${site.atRange.startLine}:${site.atRange.startCol}`))
    )
      return undefined;
  }
  return [
    ...new Set(
      file.parsedImports.flatMap((imp) =>
        !('typeOnly' in imp && imp.typeOnly) && !isBuiltin(imp.targetRaw) ? [imp.targetRaw] : [],
      ),
    ),
  ];
}

function indexFetchImports(parsedFile: ParsedFile) {
  const imports = new Map<string, CalleeTarget>();
  // `import * as api` and `const api = require('./api')`: the module, not one of its exports.
  const moduleImports = new Set<string>();
  for (const imported of parsedFile.parsedImports) {
    // `export { x } from` and `export * as x from` declare no local binding;
    // reexports() reads the first directly.
    if (
      !('localName' in imported) ||
      !('importedName' in imported) ||
      imported.kind === 'reexport' ||
      ('exportsOnly' in imported && imported.exportsOnly)
    )
      continue;
    const id = importBindingKey(parsedFile, imported);
    if (imported.kind === 'namespace') moduleImports.add(id);
    const target: CalleeTarget =
      'typeOnly' in imported && imported.typeOnly
        ? { kind: 'blocked' }
        : {
            kind: 'import',
            specifier: imported.targetRaw,
            importedName: imported.importedName,
          };
    if (imports.has(id)) imports.set(id, { kind: 'blocked' });
    else imports.set(id, target);
  }
  return { imports, moduleImports };
}

/** The global objects whose `fetch` member is the platform fetch. */
const FETCH_GLOBAL_OBJECTS: ReadonlySet<string> = new Set(['globalThis', 'window', 'self']);

/** The binding an object pattern gives its `fetch` property: `{ fetch }`, `{ fetch: send }`, `{ fetch = other }`. */
function fetchPropertyBinding(pattern: Node): Node | undefined {
  for (const entry of pattern.namedChildren) {
    if (entry.type === 'shorthand_property_identifier_pattern' && entry.text === 'fetch')
      return entry;
    if (entry.type === 'object_assignment_pattern') {
      const left = entry.childForFieldName('left');
      if (left?.text === 'fetch') return left;
    }
    if (
      entry.type !== 'pair_pattern' ||
      objectExportName(entry.childForFieldName('key')) !== 'fetch'
    )
      continue;
    const value = entry.childForFieldName('value');
    const target = value?.type === 'assignment_pattern' ? value.childForFieldName('left') : value;
    return target?.type === 'identifier' ? target : undefined;
  }
  return undefined;
}

function objectExportName(key: Node | null): string | undefined {
  if (key?.type === 'property_identifier') return key.text;
  // A key written with an escape (`'A\x50I'`) names another text than its own: no name.
  if (key?.type === 'string') return plainString(key);
  return undefined;
}

function childExecutionRegion(parent: Frame, evaluated: boolean): Region {
  if (evaluated) return parent.region;
  if (parent.children === 'callable') return parent.inner;
  if (parent.children === 'field' && !parent.isStatic) return parent.classRegion ?? parent.region;
  return parent.region;
}

function childClassRegion(parent: Frame): Region | undefined {
  if (parent.children === 'class') return parent.inner;
  if (parent.children === 'plain') return parent.classRegion;
  return undefined;
}

function dependsOnParameter(expression: FetchUrlExpression): boolean {
  if (typeof expression === 'string') return false;
  switch (expression.kind) {
    case 'parameter':
      return true;
    case 'concat':
      return expression.parts.some(dependsOnParameter);
    case 'call':
      return dependsOnParameter(expression.argument);
    case 'leading-slash':
      return (
        dependsOnParameter(expression.value) ||
        dependsOnParameter(expression.consequence) ||
        dependsOnParameter(expression.alternative)
      );
  }
}

/** Fresh construction is intentional: callers may cache only at the per-file provider boundary. */
export function createFetchWrapperContext(
  tree: Parser.Tree,
  parsedFile: ParsedFile,
  lineOffset = 0,
  syntax?: {
    base(template: Node, valueOf: (identifier: Node) => Node | undefined): FetchMountEvidence;
    method(call: Node): FetchMountEvidence;
  },
): FetchWrapperContext {
  const bindings = createLexicalBindings(parsedFile, lineOffset, tree.rootNode);
  const filePath = parsedFile.filePath;
  const requestMethod = syntax?.method ?? fetchWrapperMethodForFile(filePath);
  const { imports, moduleImports } = indexFetchImports(parsedFile);
  const stableBinding = (node: Node, atUse = true): string | undefined => {
    const id = bindings.bindingId(node, node.text, atUse);
    return id && !bindings.ambiguous(id) ? id : undefined;
  };
  // `atUse` is false for code that runs after the module body, where a later
  // declaration is already initialized.
  const targetOf = (callee: Node | null, atUse = true): CalleeTarget => {
    const node = unwrap(callPrefixOperand(callee));
    if (!node) return { kind: 'blocked' };
    if (node.type === 'member_expression') return { kind: 'member' };
    if (node.type !== 'identifier') return { kind: 'blocked' };
    const owner = bindings.ownership(node, node.text, atUse);
    if (owner?.status === 'absent') return { kind: 'unresolved' };
    const id = stableBinding(node, atUse);
    return id && !invalid.has(id)
      ? (imports.get(id) ?? { kind: 'binding', bindingId: id })
      : { kind: 'blocked' };
  };
  const globalObject = (node: Node | null): boolean =>
    node?.type === 'identifier' &&
    FETCH_GLOBAL_OBJECTS.has(node.text) &&
    bindings.isGlobal(node, node.text);
  // The loader is the `require` Node passes to the module: a file that declares a `require` of its
  // own (function, parameter, variable, import) runs that one, and a call to it loads nothing.
  const isLoader = (node: Node | null | undefined): boolean =>
    node?.type === 'identifier' && node.text === 'require' && bindings.isGlobal(node, 'require');
  const platformFetch = (expression: Node | null): boolean => {
    const node = unwrap(expression);
    if (!node) return false;
    if (node.type === 'identifier') {
      if (node.text === 'fetch' && bindings.isGlobal(node, 'fetch')) return true;
      const id = stableBinding(node);
      const imported = id && !invalid.has(id) ? imports.get(id) : undefined;
      return (
        imported?.kind === 'import' &&
        (FETCH_EXPORTS.get(imported.specifier)?.has(imported.importedName) ?? false)
      );
    }
    if (node.type !== 'member_expression' || node.childForFieldName('property')?.text !== 'fetch')
      return false;
    return globalObject(node.childForFieldName('object'));
  };
  /** A function is truthy and never nullish: `f || x` and `f ?? x` hold `f`, whatever `x` is. */
  const isFunctionValue = (node: Node | null): boolean => {
    const operand = unwrap(node);
    if (operand && LEXICAL_FUNCTION_TYPES.has(operand.type)) return true;
    const id = operand?.type === 'identifier' ? stableBinding(operand) : undefined;
    return id !== undefined && boundRegions.has(id);
  };
  const isBindingOf = (node: Node, known: ReadonlySet<string>): boolean => {
    const id = node.type === 'identifier' ? stableBinding(node) : undefined;
    return id !== undefined && known.has(id);
  };
  /**
   * Whether every value `expression` can hold is fetch or a binding of `known`. Both arms of a
   * conditional are values. `a || b` and `a ?? b` hold `a` whenever `a` is a function, which is
   * truthy and never nullish, so only the left operand can decide; a left operand that may be
   * another value leaves the result open. With `fallback`, the right operand decides when the
   * left one is not known to be a function: `options.fetch ?? fetch` is a function whose
   * default is fetch, and a caller can supply another. An explicit stack: generated `a ?? b ?? …` chains can be thousands deep.
   */
  const holdsOnlyFetch = (
    expression: Node | null,
    known: ReadonlySet<string>,
    fallback = false,
  ): boolean => {
    const pending = [expression];
    while (pending.length > 0) {
      const node = unwrap(pending.pop() ?? null);
      if (!node) return false;
      if (node.type === 'ternary_expression') {
        pending.push(node.childForFieldName('alternative'), node.childForFieldName('consequence'));
        continue;
      }
      const operator = node.childForFieldName('operator')?.text;
      if (node.type === 'binary_expression' && (operator === '??' || operator === '||')) {
        const left = node.childForFieldName('left');
        pending.push(fallback && !isFunctionValue(left) ? node.childForFieldName('right') : left);
      } else if (!platformFetch(node) && !isBindingOf(node, known)) return false;
    }
    return true;
  };
  const regions: Region[] = [];
  const callableRegions = new Map<number, Region>();
  const boundRegions = new Map<string, Region[]>();
  // Declared identifiers by start offset: leaves never share one, and the
  // walk can test an offset without materializing the node.
  const declarations = new Set<number>();
  // A binding is an alias of fetch when every value it can hold is fetch or another alias. Its
  // initializers are read once the walk has found every reassignment, to a fixed point.
  const aliasCandidates: { id: string; value: Node | null; exact: boolean; property?: true }[] = [];
  // The bindings that always hold fetch, and with them the bindings that start as fetch but
  // can be given another value by a caller (a parameter default).
  const exactAliases = new Set<string>();
  const aliases = new Set<string>();
  const invalid = new Set<string>();
  const initialized = new Map<string, number>();
  const bindingValues = new Map<string, Node>();
  const parameters = new Set<string>();
  const exports = new Map<string, Set<string>>();
  const boundNames = new Set<string>();
  // Identifier text and offsets only: most references never name a bound
  // callable, so their nodes are never materialized.
  const references: {
    text: string;
    start: number;
    end: number;
    region: Region;
    deferred?: boolean;
  }[] = [];
  const allCalls: Node[] = [];
  const deferredCalls = new Set<Node>();
  // The same calls by start offset, for a lookup from a node read elsewhere.
  // Calls that start together (`load()()`) stand in one initializer.
  const deferredCallStarts = new Set<number>();
  // Native parent lookup descends from the tree root, so the walk records the
  // ancestor facts that later queries need.
  const storedNames = new Map<number, Node | null>();
  const directReturns = new Set<number>();
  const defaultExports = new Set<number>();
  const declarators = new Map<number, Node>();
  const region = (node: Node): Region => {
    const result = {
      node,
      edges: new Set<Region>(),
      calls: [] as Node[],
      returns: [] as Node[],
    };
    regions.push(result);
    return result;
  };
  const bindRegion = (name: Node | null, value: Region) => {
    if (!name || !['identifier', 'type_identifier'].includes(name.type)) return;
    declarations.add(name.startIndex);
    boundNames.add(name.text);
    const id = stableBinding(name, false);
    if (!id) return;
    const bucket = boundRegions.get(id);
    if (bucket) bucket.push(value);
    else boundRegions.set(id, [value]);
  };
  const markPattern = (pattern: Node | null) => {
    const names = patternBindingNames(pattern);
    for (const name of names) declarations.add(name.startIndex);
    return names;
  };
  const invalidate = (pattern: Node | null) => {
    for (const name of patternBindingNames(pattern)) {
      declarations.add(name.startIndex);
      const id = bindings.bindingId(name);
      if (id) invalid.add(id);
    }
  };
  const namesFetchProperty = (pattern: Node | null, name: Node) =>
    pattern?.type === 'object_pattern' &&
    fetchPropertyBinding(pattern)?.startIndex === name.startIndex;
  const initializeBinding = (
    name: Node,
    pattern: Node | null,
    value: Node | null,
    parameter: boolean,
  ) => {
    const id = stableBinding(name, false);
    if (!id) return;
    if (parameter) parameters.add(id);
    if (!value) return;
    initialized.set(id, (initialized.get(id) ?? 0) + 1);
    if (!parameter && (parameters.has(id) || selfNamed.has(id))) invalid.add(id);
    if (!parameter && pattern?.type === 'identifier') bindingValues.set(id, value);
    if (pattern?.type === 'identifier') aliasCandidates.push({ id, value, exact: !parameter });
    else if (!parameter && namesFetchProperty(pattern, name))
      aliasCandidates.push({ id, value, exact: true, property: true });
  };
  const initialize = (pattern: Node | null, value: Node | null, parameter = false) => {
    for (const name of markPattern(pattern)) initializeBinding(name, pattern, value, parameter);
  };
  // A destructuring default supplies a value for its leaf binding only; the
  // enclosing declaration or parameter has already counted the initialization.
  const destructuringDefault = (target: Node | null, value: Node | null) => {
    if (target?.type !== 'identifier' && target?.type !== 'shorthand_property_identifier_pattern')
      return;
    const id = stableBinding(target, false);
    if (!id) return;
    defaulted.add(id);
    aliasCandidates.push({ id, value, exact: false });
  };
  // `binding\0name` for each name an `export` statement gives a binding:
  // `declared` for an export of the module, `member` for one written inside a
  // namespace block, which exports a member of that block. An `unsettled`
  // export is in neither, and no base is read through it: a CommonJS
  // assignment, which the stricter reading below decides, or an
  // `export default name` that runs before `name` holds its value.
  const declaredExports = new Set<string>();
  const declaredNames = new Set<string>();
  const namespaceExports = new Set<string>();
  // The names namespace blocks export: every block of the namespace sees them.
  const memberNames = new Map<string, Set<string>>();
  // Exports of the module that hold no value to read: `export namespace N {}`,
  // `export import X = N.Y`. Each is a local export all the same.
  const opaqueExports: string[] = [];
  const exported = (
    local: Node,
    name: string,
    kind: 'declared' | 'member' | 'unsettled' = 'declared',
  ) => {
    const id = stableBinding(local, false);
    if (!id) return;
    let names = exports.get(id);
    if (!names) {
      names = new Set();
      exports.set(id, names);
    }
    names.add(name);
    if (kind === 'declared') {
      declaredExports.add(`${id}\0${name}`);
      declaredNames.add(name);
    } else if (kind === 'member') {
      namespaceExports.add(`${id}\0${name}`);
      const owners = memberNames.get(name) ?? new Set<string>();
      owners.add(namespaceOwners(local).at(-1) ?? '*');
      memberNames.set(name, owners);
    }
  };
  // Values exported inline by CommonJS assignments; resolved to callables after the walk.
  const exportedValues: { value: Node; name: string }[] = [];
  // The value of `export default <expression>`, which declares no binding.
  let defaultValue: Node | undefined;
  // The names a CommonJS assignment gives, wherever it stands, and those among
  // them it gives a value that is no binding: a local export, a base or not.
  const commonJsNames = new Set<string>();
  const commonJsValueNames = new Set<string>();
  // Whether the file assigns `module.exports` whole, which drops every other export.
  let commonJsReplaces = false;
  const exportValue = (value: Node | null, name: string) => {
    const node = unwrap(value);
    commonJsNames.add(name);
    if (node?.type === 'identifier' || node?.type === 'shorthand_property_identifier')
      exported(node, name, 'unsettled');
    else if (node) {
      commonJsValueNames.add(name);
      exportedValues.push({ value: node, name });
    }
  };
  // The same assignments under the stricter reading a URL base needs.
  const commonJs = createCommonJsExports();
  let commonJsNamed = 0;
  // Set by what may write an export without naming `module` or `exports`:
  // `this` and `arguments` of the module, `eval`, a `return` that ends the
  // module early, a write through what `require` returns.
  let commonJsUnknown = false;
  // Set by `eval` and by `with`, which read and write the bindings of the file
  // by names nothing here sees, and by a name written with an escape: no base
  // is read from such a file.
  let dynamicScope = false;
  let requireMember = false;
  let firstModuleLoad = Infinity;
  let firstModuleCall = Infinity;
  let deferredLoad = false;
  const afterLoad = (value: Node | undefined): boolean =>
    !!value &&
    (firstModuleLoad < value.endIndex || (deferredLoad && firstModuleCall < value.endIndex));
  // Recovered syntax may hide a write or join two statements: a file with a
  // parse error gives a base only from a `const`, which nothing can write.
  const broken = tree.rootNode.hasError;
  const inModule = (types: ReadonlySet<string>) => !frames.some((frame) => types.has(frame.type));
  // The innermost frame a `this` or an `arguments` is evaluated in that
  // `matches`. A member name and a decorator run where the class or the object
  // is created: the member and the class body they are written in are passed
  // over, and every frame up to the module when what is created is not in sight.
  const evaluatedIn = (matches: (frame: Frame) => boolean): Frame | undefined => {
    // False from a member name or a decorator down to what is created.
    let evaluated = true;
    for (let index = frames.length - 1; index > 0; index--) {
      const frame = frames[index];
      if (CREATION_TYPES.has(frame.type)) evaluated = false;
      else if (!evaluated) evaluated = CREATED_TYPES.has(frame.type);
      else if (matches(frame)) return frame;
    }
    return undefined;
  };
  const ownsThis = (frame: Frame): boolean => OWN_THIS_TYPES.has(frame.type);
  // The names the file assigns, or assigns a member through: `API_ROOT = …`
  // on a name it does not declare, `window.API_ROOT = …`,
  // `config.api.root += …`, `[window.API_ROOT] = …`,
  // `Object.assign(globalThis, { … })`. What such a name holds is partly the
  // file's own writing, a path as well as an origin.
  const writtenRoots = new Map<string, number>();
  const mutatedOptions = new Set<string>();
  const firstWrite = (map: Map<string, number>, key: string, at: number) => {
    map.set(key, Math.min(at, map.get(key) ?? Infinity));
  };
  // The names written as members of the global object: `window.API = …` gives
  // a script's `var API` that value too.
  const writtenGlobals = new Set<string>();
  const writtenMembers = new Map<string, Set<string>>();
  const writtenModules = new Map<string, number>();
  const moduleSpecifier = (call: Node | null): string | undefined => {
    const argument = firstNamed(call?.childForFieldName('arguments'));
    return argument?.type === 'string' &&
      argument.namedChildren.length === 1 &&
      argument.namedChildren[0].type === 'string_fragment'
      ? argument.namedChildren[0].text
      : undefined;
  };
  const recordEagerLoad = (at: number) => {
    firstModuleLoad = Math.min(firstModuleLoad, at);
  };
  const recordDeferredLoad = () => {
    deferredLoad = true;
  };
  // Module-level code runs while the module loads; any other region runs later.
  const recordLoaderUse = (at: number, active: Region) => {
    if (active === rootRegion) recordEagerLoad(at);
    else recordDeferredLoad();
  };
  const observeLoaderReference = (
    first: boolean,
    parentType: string,
    at: number,
    active: Region,
  ) => {
    // A loader that escapes can be called under another name or by another function.
    if (first && parentType === 'call_expression') return;
    if (first && parentType === 'member_expression') requireMember = true;
    recordLoaderUse(at, active);
  };
  const observeModuleCall = (call: Node, active: Region) => {
    if (active === rootRegion) firstModuleCall = Math.min(firstModuleCall, call.startIndex);
    if (isLoader(call.childForFieldName('function')) && !isBuiltin(moduleSpecifier(call) ?? '')) {
      recordLoaderUse(call.startIndex, active);
    }
  };
  const recordNamedWrite = (name: string, key: string | undefined, at: number) => {
    firstWrite(writtenRoots, globalRoot(name), at);
    if (key === undefined) return;
    // `window.API_ROOT = …` assigns the global `API_ROOT`.
    if (GLOBAL_OBJECTS.has(name)) writtenGlobals.add(key);
    else addMember(writtenMembers, name, key);
  };
  const recordOptionWrite = (object: Node, key: string | undefined) => {
    if (key !== '*' && key !== 'url' && key !== 'method') return;
    const id = stableBinding(object, false);
    if (id) mutatedOptions.add(id);
  };
  const writtenThrough = (target: Node | null, eager: boolean, wholeObject = false) => {
    if (!target) return;
    // Deferred code can run on either side of a module-level destructure.
    const at = eager ? target.startIndex : -1;
    let object = unwrap(target);
    // A pattern assigns each of its targets; a default inside it counts too.
    if (object?.type === 'array_pattern' || object?.type === 'object_pattern') {
      for (const part of object.descendantsOfType(['member_expression', 'subscript_expression']))
        writtenThrough(part, eager);
      for (const part of object.descendantsOfType([
        'identifier',
        'shorthand_property_identifier_pattern',
      ]))
        firstWrite(writtenRoots, globalRoot(part.text), at);
      return;
    }
    let key: string | undefined = wholeObject ? '*' : undefined;
    while (object?.type === 'member_expression' || object?.type === 'subscript_expression') {
      key = memberKey(object) ?? '*';
      object = unwrap(object.childForFieldName('object'));
    }
    if (object?.type === 'identifier') {
      recordOptionWrite(object, key);
      recordNamedWrite(object.text, key, at);
      return;
    }
    // `require('./self').API = …` writes an export of whatever module that is.
    if (requires(object)) {
      commonJsUnknown = true;
      firstWrite(writtenModules, moduleSpecifier(object) ?? '*', at);
    }
  };
  // A name bound to a member of another (`const w = window`,
  // `const api = config.api`) writes through that one: the written names are
  // closed over such bindings, once, when the first is asked.
  let closedOverAliases = false;
  const closeOverAliases = () => {
    closedOverAliases = true;
    const { roots, directAliases } = aliasLinks(bindingValues);
    propagateWriteTimes(writtenRoots, roots);
    const globalAliases = new Set(['globalThis']);
    for (const alias of globalAliases) {
      for (const name of directAliases.get(alias) ?? []) globalAliases.add(name);
      for (const key of writtenMembers.get(alias) ?? []) writtenGlobals.add(key);
    }
    for (const key of writtenGlobals) firstWrite(writtenRoots, key, -1);
    for (const id of moduleImports) {
      const target = imports.get(id);
      const at = writtenRoots.get(globalRoot(id.slice(id.lastIndexOf('\0') + 1)));
      if (target?.kind === 'import' && at !== undefined)
        firstWrite(writtenModules, target.specifier, at);
    }
  };
  // Whether the file assigns a name, or a member through it.
  const assignsThrough = (name: string, key?: string): boolean => {
    if (!closedOverAliases) closeOverAliases();
    if (key === undefined) return writtenRoots.has(globalRoot(name));
    // `window.API_ROOT` is the global `API_ROOT`.
    return GLOBAL_OBJECTS.has(name) && writtenRoots.has(key);
  };
  // Where each outermost `export` statement lies, in source order, to tell the
  // forward one declares from the forward a CommonJS assignment makes.
  const exportStatements: Node[] = [];
  // Names an `import X = N.Y` declares, which the lexical bindings do not hold.
  const importAliases = new Set<string>();
  // Destructured bindings with a default of their own: `{ origin = '/api' }`.
  const defaulted = new Set<string>();
  // `var` bindings declared in a branch, a loop or a block, which may be read
  // before any of it ran.
  const conditional = new Set<string>();
  // The names function expressions give themselves, and those of functions
  // declared in a block.
  const selfNamed = new Set<string>();
  const blockFunctions = new Set<string>();
  // Where each binding destructured from a `require` or an `import()` is declared.
  const requiredAt = new Map<string, Node>();
  // Whether the frame at `index` is the module body or the body of a function,
  // under an `export` or not: what it declares runs whenever the body does.
  const bodyStatement = (index: number): boolean => {
    if (frames[index]?.type === 'export_statement') index--;
    return (
      index === 0 ||
      (frames[index]?.type === 'statement_block' && frames[index - 1]?.children === 'callable')
    );
  };
  // `require('./x')` and `await import('./x')`, whose members a pattern binds.
  const requires = (value: Node | null): boolean => {
    const call = unwrap(value);
    const callee = call?.type === 'call_expression' ? call.childForFieldName('function') : null;
    return callee?.text === 'import' || isLoader(callee);
  };
  // Whether the node the walk is on is the whole of a statement of the module
  // body: `exports.a = exports.b = …` and `(exports.a = …, x)` are not, and
  // their order of evaluation is not the order they are written in.
  const inModuleBody = () => frames.length === 2 && frames[1].type === 'expression_statement';
  // `module.exports = …`, `module.exports.name = …` and `exports.name = …`.
  const replaceCommonJsExport = (right: Node | null) => {
    commonJsReplaces = true;
    if (inModuleBody()) commonJs.replace(right);
    const value = unwrap(right);
    if (value?.type !== 'object') return exportValue(value, 'default');
    for (const member of value.namedChildren) {
      if (member.type === 'shorthand_property_identifier') exportValue(member, member.text);
      else if (member.type === 'pair') {
        const key = member.childForFieldName('key');
        const name = objectExportName(key);
        if (name) exportValue(member.childForFieldName('value'), name);
      }
    }
  };
  const commonJsExport = (left: Node | null, right: Node | null) => {
    if (left?.type !== 'member_expression') return;
    if (isModuleExports(bindings, left)) {
      replaceCommonJsExport(right);
      return;
    }
    const object = left.childForFieldName('object');
    const property = left.childForFieldName('property');
    const alias = isCommonJsGlobal(bindings, object, 'exports');
    if (property?.type === 'property_identifier' && (alias || isModuleExports(bindings, object))) {
      // A name written with an escape (`exports.\u0041PI`) is another text than its own.
      if (property.text.includes('\\')) commonJsUnknown = true;
      if (inModuleBody()) commonJs.set(property.text, right, alias);
      exportValue(right, property.text);
    }
  };
  // The binding a callable or class value is stored into. Ancestors that only
  // wrap the value (`(fn)`, `fn as T`, `await fn`) are climbed first.
  const storedAt = (
    frames: readonly Frame[],
    firstChild: boolean,
    valueField?: string,
  ): Node | null => {
    let i = frames.length - 1;
    let first = firstChild;
    let field = valueField;
    while (first && UNWRAPPED_TYPES.has(frames[i].type)) {
      ({ first, field } = frames[i]);
      i--;
    }
    const { type, node } = frames[i];
    if (!node) return null;
    if (type === 'variable_declarator' && field === 'value') return node.childForFieldName('name');
    if (type === 'assignment_pattern' && field === 'right') return node.childForFieldName('left');
    if ((type === 'required_parameter' || type === 'optional_parameter') && field === 'value')
      return parameterPattern(node);
    return null;
  };
  // A cursor walk reads types and offsets without materializing every node;
  // only the node types the handlers inspect become SyntaxNodes.
  const rootNode = tree.rootNode;
  const rootRegion = region(rootNode);
  const frames: Frame[] = [
    {
      type: rootNode.type,
      first: false,
      node: rootNode,
      region: rootRegion,
      children: 'plain',
      inner: rootRegion,
      named: false,
      error: rootNode.type === 'ERROR',
    },
  ];
  const cursor = tree.walk();
  const recoveredFrame = (type: string, first: boolean, parent: Frame): Frame => {
    // Recovered syntax can still hold complete calls; nothing else in it is trusted.
    if (type === 'call_expression') {
      const node = cursor.currentNode;
      if (!node.hasError) allCalls.push(node);
    }
    return {
      type,
      first,
      region: parent.region,
      children: 'plain',
      inner: parent.region,
      named: false,
      error: true,
    };
  };
  const observeArguments = () => {
    if (!evaluatedIn(ownsThis)) commonJsUnknown = true;
    // In a script, `arguments[0] = …` writes the first parameter of its function.
    const owner = evaluatedIn((frame) => frame.inner.node.type !== 'arrow_function');
    const formals = owner?.inner.node.childForFieldName('parameters') ?? null;
    for (const formal of patternBindingNames(formals)) {
      const id = stableBinding(formal, false);
      if (id) defaulted.add(id);
    }
  };
  const observeIdentifier = (
    text: string,
    first: boolean,
    parent: Frame,
    active: Region,
    deferred: boolean | undefined,
  ) => {
    // Identifiers only: the `exports` of `module.exports` is a property
    // name, so that expression counts once, for its `module`.
    if (text === 'module' || text === 'exports') commonJsNamed++;
    // `eval` reads and writes any binding; a name written with an escape
    // (`m\u006fdule`, `\u0041PI`) is one nothing here compares.
    else if (text === 'eval' || text.includes('\\')) dynamicScope = commonJsUnknown = true;
    else if (text === 'arguments') {
      observeArguments();
    }
    // `require.cache`, `require.main`: looked at when the exports are read.
    else if (text === 'require' && isLoader(cursor.currentNode))
      observeLoaderReference(first, parent.type, cursor.startIndex, active);
    if (!declarations.has(cursor.startIndex))
      references.push({
        text,
        start: cursor.startIndex,
        end: cursor.endIndex,
        region: active,
        deferred,
      });
  };
  const visitLeaf = (
    type: string,
    first: boolean,
    parent: Frame,
    active: Region,
    deferred: boolean | undefined,
  ): boolean => {
    switch (type) {
      case 'this':
        if (!evaluatedIn(ownsThis)) commonJsUnknown = true;
        return true;
      case 'with_statement':
        dynamicScope = true;
        break;
      case 'shorthand_property_identifier_pattern': {
        // `({ exports } = …)` names it too.
        const text = cursor.nodeText;
        if (text === 'module' || text === 'exports') commonJsNamed++;
        break;
      }
      case 'identifier':
      case 'shorthand_property_identifier':
        observeIdentifier(cursor.nodeText, first, parent, active, deferred);
        return true;
    }
    return false;
  };
  const bindCallableName = (
    name: Node | null,
    stored: Node | null,
    callable: Region,
    declaration: boolean,
  ) => {
    bindRegion(declaration ? name : stored, callable);
    if (!declaration && name?.type === 'identifier') {
      bindRegion(name, callable);
      // `function API() { … var API = '/api'; }`: the name the expression
      // gives itself is the function until the `var` runs.
      const self = stableBinding(name, false);
      if (self) selfNamed.add(self);
    }
    // A function declared in a block is hoisted out of it in a script, over
    // a binding of that name the lexical model keeps apart.
    if (declaration && name && !bodyStatement(frames.length - 1)) blockFunctions.add(name.text);
    if (name) declarations.add(name.startIndex);
  };
  const initializeCallableParameters = (node: Node) => {
    const formals = node.childForFieldName('parameters') ?? node.childForFieldName('parameter');
    for (const formal of markPattern(formals)) {
      const formalId = stableBinding(formal, false);
      if (formalId) parameters.add(formalId);
    }
  };
  const initializeDeclaredFunction = (name: Node) => {
    const nameId = stableBinding(name, false);
    if (nameId) {
      // A declaration initializes its binding, so a `var` initializer rebinds it.
      initialized.set(nameId, (initialized.get(nameId) ?? 0) + 1);
      if (parameters.has(nameId)) invalid.add(nameId);
    }
  };
  const enterCallable = (frame: Frame, parent: Frame): Frame | undefined => {
    const { type, first, region: active, classRegion } = frame;
    const node = cursor.currentNode;
    // A bodyless overload or ambient signature declares no separate callable:
    // its implementation alone owns the binding.
    if (!node.childForFieldName('body')) return undefined;
    const id = node.id;
    const callable = region(node);
    callableRegions.set(id, callable);
    const name = node.childForFieldName('name');
    const stored = storedAt(frames, first, cursor.currentFieldName);
    storedNames.set(id, stored);
    if (parent.defaultExport) defaultExports.add(id);
    const declaration =
      type === 'function_declaration' || type === 'generator_function_declaration';
    bindCallableName(name, stored, callable, declaration);
    if (type === 'method_definition') (classRegion ?? active).edges.add(callable);
    else if (!declaration && !stored) active.edges.add(callable);
    if (declaration && name) initializeDeclaredFunction(name);
    initializeCallableParameters(node);
    return { ...frame, children: 'callable', inner: callable };
  };
  const enterClass = (frame: Frame): Frame => {
    const { first, region: active } = frame;
    const node = cursor.currentNode;
    const classBody = region(node);
    const name = node.childForFieldName('name');
    const stored = storedAt(frames, first, cursor.currentFieldName);
    bindRegion(stored ?? name, classBody);
    if (stored && name) bindRegion(name, classBody);
    if (!stored && !name) active.edges.add(classBody);
    return { ...frame, children: 'class', inner: classBody };
  };
  const visitDeclarator = (node: Node, parent: Frame) => {
    const name = node.childForFieldName('name');
    if (name) declarators.set(name.id, node);
    initialize(name, node.childForFieldName('value'));
    const branched = parent.type === 'variable_declaration' && !bodyStatement(frames.length - 2);
    const required = requires(node.childForFieldName('value'));
    for (const local of branched || required ? patternBindingNames(name) : []) {
      const id = stableBinding(local, false);
      if (id && branched) conditional.add(id);
      else if (id) requiredAt.set(id, node);
    }
  };
  const visitForBinding = (node: Node, eager: boolean) => {
    const left = node.childForFieldName('left');
    if (node.childForFieldName('kind')) markPattern(left);
    // `for (window.API_ROOT of roots)` assigns its target at each turn.
    else writtenThrough(left, eager);
    invalidate(left);
  };
  const visitImportAlias = (node: Node) => {
    const name = firstNamed(node);
    if (name?.type === 'identifier') importAliases.add(name.text);
  };
  const visitWrite = (node: Node, eager: boolean) => {
    const left = node.childForFieldName(node.type === 'update_expression' ? 'argument' : 'left');
    invalidate(left);
    writtenThrough(left, eager);
    if (node.type === 'assignment_expression')
      commonJsExport(left, node.childForFieldName('right'));
  };
  const exportDeclarationBindings = (
    declaration: Node,
    isDefault: boolean,
    kind: 'member' | 'declared',
  ) => {
    const record = (name: Node) => exported(name, isDefault ? 'default' : name.text, kind);
    // An interface or a type alias is named by a type identifier as a
    // TypeScript class is, and exports no value: only the class is taken.
    const name = declaration.childForFieldName('name');
    if (name?.type === 'identifier' || (name && CLASS_DECLARATION_TYPES.has(declaration.type))) {
      record(name);
      return;
    }
    // `N.API = …` assigns a member a namespace exports by `let` or `var`.
    const assignable = kind === 'member' && declaration.childForFieldName('kind')?.text !== 'const';
    for (const declarator of declaration.namedChildren) {
      for (const local of patternBindingNames(declarator.childForFieldName('name'))) {
        record(local);
        const id = assignable ? stableBinding(local, false) : undefined;
        if (id) conditional.add(id);
      }
    }
  };
  const exportOpaqueDeclaration = (declaration: Node, kind: 'member' | 'declared') => {
    // `export namespace A.B {}` exports `A`; `export import X = N.Y` exports `X`.
    const name = declaration.childForFieldName('name') ?? firstNamed(declaration);
    const head = name?.type === 'nested_identifier' ? firstNamed(name) : name;
    if (kind === 'declared' && head?.type === 'identifier') opaqueExports.push(head.text);
  };
  const exportDefaultValue = (value: Node | null) => {
    // `export default (request)` exports the binding the parentheses wrap.
    // The statement reads the binding where it stands, not when it is imported.
    const target = unwrap(value);
    if (target?.type === 'identifier')
      exported(target, 'default', stableBinding(target) ? 'declared' : 'unsettled');
    else if (target) defaultValue = target;
  };
  const visitExportStatement = (node: Node, frame: Frame) => {
    let declaration = node.childForFieldName('declaration');
    // `export declare const x: T` declares `x` inside its `declare`.
    if (declaration?.type === 'ambient_declaration') declaration = firstNamed(declaration);
    const value = node.childForFieldName('value');
    const isDefault = node.children.some((child) => child.type === 'default');
    frame.defaultExport = isDefault;
    if (!frames.some((ancestor) => ancestor.type === 'export_statement'))
      exportStatements.push(node);
    // An `export` inside a namespace block gives a member of that block.
    const kind = frames.some((ancestor) => NAMESPACE_TYPES.has(ancestor.type))
      ? 'member'
      : 'declared';
    if (declaration && OPAQUE_DECLARATION_TYPES.has(declaration.type))
      exportOpaqueDeclaration(declaration, kind);
    else if (declaration) exportDeclarationBindings(declaration, isDefault, kind);
    else if (isDefault) exportDefaultValue(value);
  };
  const visitExportSpecifier = (node: Node) => {
    // `export { x } from './y'` declares no local export.
    if (frames.at(-2)?.node?.childForFieldName('source')) return;
    const name = node.childForFieldName('name');
    const alias = node.childForFieldName('alias');
    // `export type { x }` and `export { type x }` export no value.
    const statement = frames.at(-2)?.node;
    const typeOnly = [node, statement].some((part) =>
      part?.children.some((child) => child.type === 'type'),
    );
    if (name && !typeOnly)
      exported(
        name,
        // `export { x as 'API' }`: the name is the text of the string.
        alias?.type === 'string' ? (firstNamed(alias)?.text ?? '') : (alias?.text ?? name.text),
        frames.some((ancestor) => NAMESPACE_TYPES.has(ancestor.type)) ? 'member' : 'declared',
      );
  };
  const visitReturn = (node: Node, active: Region, parent: Frame) => {
    if (inModule(LEXICAL_FUNCTION_TYPES)) commonJsUnknown = true;
    active.returns.push(node);
    if (parent.type === 'statement_block' && frames.at(-2)?.children === 'callable')
      directReturns.add(node.id);
  };
  const visitCall = (node: Node, frame: Frame) => {
    if (node.hasError) return;
    const { region: active, deferred } = frame;
    observeModuleCall(node, active);
    if (MEMBER_WRITERS.has(calleeName(node.childForFieldName('function')) ?? ''))
      writtenThrough(firstNamed(node.childForFieldName('arguments')), active === rootRegion, true);
    active.calls.push(node);
    allCalls.push(node);
    if (deferred) {
      deferredCalls.add(node);
      deferredCallStarts.add(node.startIndex);
    }
  };
  const visitInspected = (node: Node, frame: Frame, parent: Frame) => {
    switch (frame.type) {
      case 'variable_declarator':
        visitDeclarator(node, parent);
        break;
      case 'required_parameter':
      case 'optional_parameter':
        initialize(parameterPattern(node), node.childForFieldName('value'), true);
        break;
      case 'assignment_pattern':
        if (parent.type === 'formal_parameters')
          initialize(node.childForFieldName('left'), node.childForFieldName('right'), true);
        else destructuringDefault(node.childForFieldName('left'), node.childForFieldName('right'));
        break;
      case 'object_assignment_pattern':
        destructuringDefault(node.childForFieldName('left'), node.childForFieldName('right'));
        break;
      case 'catch_clause':
        markPattern(node.childForFieldName('parameter'));
        break;
      case 'assignment_expression':
      case 'augmented_assignment_expression':
      case 'update_expression':
        visitWrite(node, frame.region === rootRegion);
        break;
      case 'unary_expression':
        if (node.childForFieldName('operator')?.text === 'delete')
          writtenThrough(node.childForFieldName('argument'), frame.region === rootRegion);
        break;
      case 'import_alias':
        visitImportAlias(node);
        break;
      case 'for_in_statement':
        visitForBinding(node, frame.region === rootRegion);
        break;
      case 'export_statement':
        visitExportStatement(node, frame);
        break;
      case 'export_specifier':
        visitExportSpecifier(node);
        break;
      case 'return_statement':
        visitReturn(node, frame.region, parent);
        break;
      case 'call_expression':
        visitCall(node, frame);
        break;
    }
  };
  const enterFrame = (frame: Frame, parent: Frame): Frame | undefined => {
    const type = frame.type;
    if (LEXICAL_FUNCTION_TYPES.has(type)) return enterCallable(frame, parent);
    if (type === 'class_declaration' || type === 'class') return enterClass(frame);
    if (type === 'field_definition' || type === 'public_field_definition') {
      const isStatic = cursor.currentNode.children.some((child) => child.type === 'static');
      return { ...frame, children: 'field', isStatic };
    }
    if (UNWRAPPED_TYPES.has(type)) frame.field = cursor.currentFieldName;
    if (!INSPECTED_TYPES.has(type)) return frame;
    const node = cursor.currentNode;
    frame.node = node;
    visitInspected(node, frame, parent);
    return frame;
  };
  const enter = (): Frame | undefined => {
    if (!cursor.nodeIsNamed) return undefined;
    const type = cursor.nodeType;
    const parent = frames.at(-1);
    if (!parent) return undefined;
    // `unwrap` skips comments and the type arguments of `<T>value`.
    const counted = type !== 'comment' && type !== 'type_arguments';
    const first = counted && !parent.named;
    if (counted) parent.named = true;
    if (SKIPPED_TYPES.has(type)) return undefined;
    if (parent.error || type === 'ERROR') return recoveredFrame(type, first, parent);
    // Computed names and decorators are evaluated where the member is created;
    // other method and instance-field code runs later, in its own region.
    const evaluated = type === 'computed_property_name' || type === 'decorator';
    const active = childExecutionRegion(parent, evaluated);
    const deferred =
      parent.deferred || (parent.children === 'field' && !parent.isStatic && !evaluated);
    if (visitLeaf(type, first, parent, active, deferred)) return undefined;
    const frame: Frame = {
      type,
      first,
      region: active,
      classRegion: childClassRegion(parent),
      children: 'plain',
      inner: active,
      named: false,
      deferred,
    };
    return enterFrame(frame, parent);
  };
  const walkTree = () => {
    for (let more = !SKIPPED_TYPES.has(rootNode.type) && cursor.gotoFirstChild(); more; ) {
      const frame = enter();
      if (frame) {
        frames.push(frame);
        if (cursor.gotoFirstChild()) continue;
        frames.pop();
      }
      while (more && !cursor.gotoNextSibling()) {
        cursor.gotoParent();
        frames.pop();
        more = frames.length > 0;
      }
    }
  };
  walkTree();
  const holdsFetch = (
    { value, property }: (typeof aliasCandidates)[number],
    fallback = false,
  ): boolean =>
    property ? globalObject(unwrap(value)) : holdsOnlyFetch(value, exactAliases, fallback);
  const settleAliases = () => {
    const live = aliasCandidates.filter(({ id }) => !invalid.has(id));
    const always = live.filter((candidate) => candidate.exact);
    for (let changed = true; changed; ) {
      changed = false;
      for (const candidate of always)
        if (!exactAliases.has(candidate.id) && holdsFetch(candidate)) {
          exactAliases.add(candidate.id);
          changed = true;
        }
    }
    // What starts as fetch and may be replaced by a caller seeds a wrapper, but names no request
    // method or target: parameter and destructuring defaults, and `x ?? fetch`.
    for (const candidate of live)
      if (exactAliases.has(candidate.id) || holdsFetch(candidate, true)) aliases.add(candidate.id);
  };
  const linkReferencedRegions = () => {
    for (const [id, count] of initialized) if (count > 1) invalid.add(id);
    settleAliases();
    // Only references naming a bound callable or class can add an edge, so other
    // identifiers skip the lexical lookup.
    for (const { text, start, end, region: owner, deferred } of references) {
      if (!boundNames.has(text)) continue;
      const id = stableBinding(rootNode.descendantForIndex(start, end), !deferred);
      if (!id || invalid.has(id)) continue;
      const targets = boundRegions.get(id);
      if (targets?.length === 1) owner.edges.add(targets[0]);
    }
  };
  linkReferencedRegions();
  const firstParameter = (fn: Node): string | undefined => {
    const first =
      fn.childForFieldName('parameter') ?? firstNamed(fn.childForFieldName('parameters'));
    const name = parameterPattern(first);
    if (name?.type !== 'identifier') return undefined;
    const id = stableBinding(name, false);
    return id && !invalid.has(id) ? id : undefined;
  };
  const argumentBindings = new Map<number, ReadonlySet<string>>();
  const carried = (argument: Node | undefined): ReadonlySet<string> => {
    if (!argument || !CARRYING_TYPES.has(argument.type)) return NO_BINDINGS;
    const cached = argumentBindings.get(argument.id);
    if (cached) return cached;
    const result = new Set<string>();
    const stack = [argument];
    while (stack.length) {
      const node = stack.pop()!;
      if (node.type === 'identifier') {
        const id = stableBinding(node);
        if (id && !invalid.has(id)) result.add(id);
      } else if (!LEXICAL_FUNCTION_TYPES.has(node.type))
        for (const child of node.namedChildren) stack.push(child);
    }
    argumentBindings.set(argument.id, result);
    return result;
  };
  const findFunction = (definition: Node, nameNode?: Node): Node | undefined => {
    // A declaration list can hold several declarators; follow the captured one.
    let node: Node | null = (nameNode && declarators.get(nameNode.id)) ?? definition;
    while (node && !callableRegions.has(node.id)) {
      node = unwrap(
        node.type === 'call_expression'
          ? // A higher-order wrapper (`useCallback((url) => …)`) defines its callable argument.
            (node.childForFieldName('arguments')?.namedChildren.find((child) => {
              const value = unwrap(child);
              return !!value && (callableRegions.has(value.id) || value.type === 'call_expression');
            }) ?? null)
          : (node.childForFieldName('declaration') ??
              node.childForFieldName('value') ??
              // `exports.x = function …` is captured as its assignment.
              node.childForFieldName('right') ??
              node.namedChildren.find((child) => child.type === 'variable_declarator') ??
              null),
      );
    }
    return node ?? undefined;
  };
  const inlineExports = new Map<number, string[]>();
  for (const { value, name } of exportedValues) {
    const fn = findFunction(value);
    if (fn) inlineExports.set(fn.id, [...(inlineExports.get(fn.id) ?? []), name]);
  }
  const contains = (outer: Node, inner: Node) =>
    outer.startIndex <= inner.startIndex && inner.endIndex <= outer.endIndex;
  interface CallEvidence {
    call: Node;
    region: Region;
    argument?: Node;
    callee: Node | null;
    name: string;
    seed: boolean;
  }
  const directSeeds = new Set<Region>();
  const optionSinks = new Map<string, { region: Region; method?: string }[]>();
  const literalInitializer = (identifier: Node) => {
    const id = stableBinding(identifier);
    return id && !invalid.has(id) ? bindingValues.get(id) : undefined;
  };
  // Propagate writes through direct aliases by lexical identity. Iterating the
  // growing set visits each binding once, including aliases of aliases.
  for (const id of mutatedOptions) {
    const value = unwrap(bindingValues.get(id) ?? null);
    if (value?.type !== 'identifier') continue;
    const origin = stableBinding(value, false);
    if (origin) mutatedOptions.add(origin);
  }
  const parameterCalls = new Map<string, CallEvidence[]>();
  const indexRegionCall = (owner: Region, call: Node) => {
    const callee = unwrap(call.childForFieldName('function'));
    const name = calleeName(callee);
    if (!name) return;
    const argument = firstNamed(call.childForFieldName('arguments')) ?? undefined;
    const alias = callee?.type === 'identifier' ? stableBinding(callee) : undefined;
    const seed = platformFetch(callee) || !!(alias && aliases.has(alias));
    if (seed) directSeeds.add(owner);
    if (isPlatformRequest(callee, bindings)) {
      const options = forwardedOptions(argument, literalInitializer);
      const binding = options && stableBinding(options.receiver);
      if (binding && !invalid.has(binding) && !mutatedOptions.has(binding)) {
        const sinks = optionSinks.get(binding) ?? [];
        sinks.push({ region: owner, method: options.method });
        optionSinks.set(binding, sinks);
      }
    }
    const evidence = { region: owner, call, argument, callee, name, seed };
    for (const id of carried(argument)) {
      const bucket = parameterCalls.get(id);
      if (bucket) bucket.push(evidence);
      else parameterCalls.set(id, [evidence]);
    }
  };
  for (const owner of regions) {
    for (const call of owner.calls) indexRegionCall(owner, call);
  }
  // A nested region's seed and outward references are reusable for every
  // enclosing definition. Sibling references escape a helper summary and are
  // followed only when analyzing a region that actually contains both helpers.
  interface Summary {
    seed: boolean;
    external: Set<Region>;
  }
  const summaries = new Map<Region, Summary>();
  interface SummaryFrame {
    root: Region;
    result: Summary;
    seen: Set<Region>;
    queue: Region[];
    cursor: number;
  }
  const openSummary = (root: Region): SummaryFrame => ({
    root,
    result: { seed: directSeeds.has(root), external: new Set() },
    seen: new Set([root]),
    queue: [...root.edges],
    cursor: 0,
  });
  const absorb = (frame: SummaryFrame, child: Summary) => {
    frame.result.seed ||= child.seed;
    for (const next of child.external) frame.queue.push(next);
  };
  const nextNestedRegion = (frame: SummaryFrame): Region | undefined => {
    while (frame.cursor < frame.queue.length) {
      const next = frame.queue[frame.cursor++];
      if (frame.seen.has(next)) continue;
      frame.seen.add(next);
      if (!contains(frame.root.node, next.node)) {
        frame.result.external.add(next);
        continue;
      }
      const child = summaries.get(next);
      if (child) absorb(frame, child);
      else return next;
    }
    return undefined;
  };
  // Explicit frames instead of recursion: nested regions are summarized first,
  // so nesting depth cannot exhaust the call stack.
  const summarize = (start: Region): Summary => {
    const cached = summaries.get(start);
    if (cached) return cached;
    const frames = [openSummary(start)];
    for (let frame = frames.at(-1); frame; frame = frames.at(-1)) {
      const nested = nextNestedRegion(frame);
      if (nested) {
        frames.push(openSummary(nested));
        continue;
      }
      summaries.set(frame.root, frame.result);
      frames.pop();
      const parent = frames.at(-1);
      if (parent) absorb(parent, frame.result);
    }
    return summaries.get(start)!;
  };
  const factsCache = new Map<string, FetchWrapperFacts>();
  const reachableFrom = (fn: Node, root: Region) => {
    let reachable: Set<Region> | undefined;
    const reaches = (target: Region): boolean => {
      if (target === root) return true;
      if (!contains(fn, target.node)) return false;
      if (!reachable) {
        reachable = new Set([root]);
        const queue = [root];
        for (const current of queue)
          for (const next of current.edges) {
            if (contains(fn, next.node) && !reachable.has(next)) {
              reachable.add(next);
              queue.push(next);
            }
          }
      }
      return reachable.has(target);
    };
    return reaches;
  };
  const forwardedCalls = (calls: readonly CallEvidence[], reaches: (target: Region) => boolean) => {
    let forwardsUrl = false;
    const forwardsTo = new Map<string, ForwardedCallee>();
    for (const call of calls) {
      if (!reaches(call.region)) continue;
      if (call.seed) forwardsUrl = true;
      if (call.argument?.type === 'identifier') {
        const target = targetOf(call.callee);
        const forwarded = { callee: call.name, target };
        forwardsTo.set(JSON.stringify(forwarded), forwarded);
      }
    }
    return { forwardsUrl, forwardsTo };
  };
  const wrapperReadUrl = (url: string | undefined) => {
    const readUrl = (node: Node | null | undefined) =>
      readFetchUrlExpression(
        node,
        url,
        (value) => {
          const key = stableBinding(value);
          return key && !invalid.has(key) ? key : undefined;
        },
        (key) => bindingValues.get(key),
        (callee) => {
          const name = calleeName(callee);
          return name ? { callee: name, target: targetOf(callee) } : undefined;
        },
        (value) => {
          if (value.type !== 'identifier') return false;
          const key = stableBinding(value);
          return bindings.isGlobal(value, value.text) || (!!key && !invalid.has(key));
        },
      );
    return readUrl;
  };
  const wrapperUrlArguments = (
    root: Region,
    calls: readonly CallEvidence[],
    reaches: (target: Region) => boolean,
    readUrl: ReturnType<typeof wrapperReadUrl>,
  ) => {
    const urlArguments: FetchUrlArgument[] = [];
    const recordUrl = (
      call: Node,
      callee: Node | null,
      argumentNode: Node | null | undefined,
      fetch: boolean,
    ) => {
      const name = calleeName(callee);
      if (!name) return;
      const argument = readUrl(argumentNode);
      if (argument !== undefined && dependsOnParameter(argument)) {
        const httpMethod = fetch ? requestMethod?.(call).httpMethod : undefined;
        urlArguments.push({
          callee: { callee: name, target: targetOf(callee) },
          argument,
          fetch,
          ...(httpMethod ? { httpMethod } : {}),
        });
      }
    };
    for (const call of root.calls) {
      const callee = unwrap(call.childForFieldName('function'));
      const name = calleeName(callee);
      if (!name) continue;
      const alias = callee?.type === 'identifier' ? stableBinding(callee) : undefined;
      const fetch = platformFetch(callee) || !!(alias && aliases.has(alias));
      recordUrl(call, callee, firstNamed(call.childForFieldName('arguments')), fetch);
    }
    for (const call of calls)
      if (call.region !== root && reaches(call.region))
        recordUrl(call.call, call.callee, call.argument, call.seed);
    return urlArguments;
  };
  const wrapperReturnNode = (fn: Node, root: Region) => {
    const body = fn.childForFieldName('body');
    if (body?.type !== 'statement_block') return body;
    const explicitReturn = root.returns.length === 1 ? root.returns[0] : undefined;
    return explicitReturn && directReturns.has(explicitReturn.id)
      ? firstNamed(explicitReturn)
      : undefined;
  };
  const readWrapperReturn = (
    fn: Node,
    root: Region,
    url: string | undefined,
    rebound: boolean,
    readUrl: ReturnType<typeof wrapperReadUrl>,
  ) => {
    const returnNode = wrapperReturnNode(fn, root);
    const returnsString =
      !fn.type.startsWith('generator_') &&
      !fn.children.some((child) => child.type === 'async' || child.type === '*');
    return !rebound && url && returnsString ? readUrl(returnNode) : undefined;
  };
  const exportedFunctionNames = (
    fn: Node,
    id: string | undefined,
    inline: readonly string[],
    defaultExport: boolean,
  ) => {
    return [
      ...new Set([
        ...(id
          ? [...(exports.get(id) ?? [])].filter((name) => {
              if (declaredExports.has(`${id}\0${name}`)) return true;
              const final = unwrap(commonJsEnding().get(name) ?? null);
              return !final || stableBinding(final) === id;
            })
          : []),
        ...inline.filter((name) => {
          const final = commonJsEnding().get(name);
          return !final || findFunction(final)?.id === fn.id;
        }),
        ...(defaultExport ? ['default'] : []),
      ]),
    ];
  };
  const forwardedOptionFacts = (url: string | undefined, reaches: (region: Region) => boolean) => {
    if (!url) return {};
    const sinks = optionSinks.get(url)?.filter((sink) => reaches(sink.region));
    if (!sinks?.length) return {};
    const optionsMethod = sinks[0].method;
    if (sinks.some((sink) => sink.method !== optionsMethod)) return {};
    return { forwardsOptions: true, ...(optionsMethod !== undefined && { optionsMethod }) };
  };
  const facts: FetchWrapperContext['facts'] = (definition, nameNode) => {
    const fn = findFunction(definition, nameNode);
    if (!fn) return undefined;
    // The name node picks the binding, so it is part of the key.
    const key = `${fn.id}\0${nameNode?.id ?? ''}`;
    const cached = factsCache.get(key);
    if (cached) return cached;
    // Only a binding identifier names a lexical binding; object keys and
    // method names are properties.
    const candidate = nameNode ?? storedNames.get(fn.id) ?? fn.childForFieldName('name');
    const name = candidate?.type === 'identifier' ? candidate : undefined;
    const id = name ? stableBinding(name, false) : undefined;
    const inline = inlineExports.get(fn.id) ?? [];
    const url = firstParameter(fn);
    const root = callableRegions.get(fn.id)!;
    const seed = summarize(root).seed;
    const calls = url ? (parameterCalls.get(url) ?? []) : [];
    const reaches = reachableFrom(fn, root);
    const { forwardsUrl, forwardsTo } = forwardedCalls(calls, reaches);
    const defaultExport = defaultExports.has(fn.id);
    // A rebound binding no longer names this function, so it proves no wrapper
    // across files either; its names are kept so they still collide.
    const rebound = !!id && invalid.has(id);
    const readUrl = wrapperReadUrl(url);
    const urlArguments = wrapperUrlArguments(root, calls, reaches, readUrl);
    const urlReturn = readWrapperReturn(fn, root, url, rebound, readUrl);
    const result: FetchWrapperFacts = {
      definitionId: `${filePath}:${fn.startPosition.row + lineOffset + 1}:${fn.startPosition.column}:${fn.endPosition.row + lineOffset + 1}:${fn.endPosition.column}`,
      ...(id ? { bindingId: id } : {}),
      moduleScope:
        defaultExport ||
        inline.length > 0 ||
        (!!name && id === bindingKey(parsedFile.moduleScope, name.text)),
      exportedNames: exportedFunctionNames(fn, id, inline, defaultExport),
      ...(!rebound && forwardedOptionFacts(url, reaches)),
      seed: seed && !rebound,
      forwardsUrl: forwardsUrl && !rebound,
      forwardsTo: rebound ? [] : [...forwardsTo.values()],
      ...(!rebound && (seed || urlArguments.length > 0) ? { urlArguments } : {}),
      ...(urlReturn !== undefined ? { urlReturn } : {}),
    };
    factsCache.set(key, result);
    return result;
  };
  const enclosing = (node: Node, types: ReadonlySet<string>): Node | null => {
    let current = node.parent;
    while (current && !types.has(current.type)) current = current.parent;
    return current;
  };
  // A name read in a namespace block that another block of a namespace
  // exports: the blocks of one namespace share their exports, so the member
  // may be what the name reads, whatever the lexical lookup found.
  const memberHides = (name: Node, id: string): boolean => {
    const owners = memberNames.get(name.text);
    if (!owners || namespaceExports.has(`${id}\0${name.text}`)) return false;
    return namespaceOwners(name).some(
      (owner) => owner === '*' || owners.has('*') || owners.has(owner),
    );
  };
  // The function a name is read in. A computed member name and a decorator
  // run where the class or the object is created, not in the member.
  const runsIn = (name: Node): Node | null => {
    const creation = enclosing(name, CREATION_TYPES);
    return enclosing(creation?.parent ?? name, LEXICAL_FUNCTION_TYPES);
  };
  // Whether a name is read above a declaration and in the same function: the
  // declaration has not run yet.
  const readBefore = (name: Node, declared: Node): boolean =>
    name.startIndex < declared.startIndex &&
    runsIn(name)?.id === enclosing(declared, LEXICAL_FUNCTION_TYPES)?.id;
  // A binding destructured from `require` or `import()` below the place that
  // reads it: the call has not run yet.
  const requiredLater = (name: Node, id: string): boolean => {
    const declared = requiredAt.get(id);
    return !!declared && readBefore(name, declared);
  };
  // A name the lexical model reads from inside a member, where a declaration
  // below is initialized, though it stands in the name of that member.
  const createdBefore = (name: Node, value: Node): boolean =>
    name.startIndex < value.startIndex &&
    enclosing(name, CREATION_TYPES) !== null &&
    readBefore(name, value);
  // A name a script may bind otherwise than the lexical model says.
  const rebound = (name: Node): boolean => {
    if (!closedOverAliases && writtenMembers.size > 0) closeOverAliases();
    if (writtenGlobals.has('*')) {
      const id = stableBinding(name);
      if (
        id === bindingKey(parsedFile.moduleScope, name.text) &&
        bindingValues.get(id)?.parent?.parent?.type === 'variable_declaration'
      )
        return true;
    }
    return writtenGlobals.has(name.text) || blockFunctions.has(name.text);
  };
  // Whether an initializer belongs to a `const` declaration.
  const constant = (value: Node): boolean => {
    const declaration = value.parent?.parent;
    return (
      declaration?.type === 'lexical_declaration' &&
      declaration.childForFieldName('kind')?.text === 'const'
    );
  };
  const baseBinding = (name: Node): UrlBaseBinding => {
    const key = stableBinding(name);
    // A binding of the file that is not initialized where it is read, or that
    // two declarations claim, holds a value this reading cannot name.
    if (!key)
      return bindings.bindingId(name, name.text, false) || importAliases.has(name.text)
        ? 'opaque'
        : undefined;
    if (imports.has(key) || invalid.has(key) || conditional.has(key) || memberHides(name, key))
      return 'opaque';
    if (rebound(name)) return 'opaque';
    const value = bindingValues.get(key);
    if (value)
      return (broken && !constant(value)) || createdBefore(name, value)
        ? 'opaque'
        : { id: key, value };
    // The caller gives a parameter. Any other binding without a value to read
    // (a destructured one, a function, a class, a parameter with a default)
    // belongs to the file, which may give it a path.
    return parameters.has(key) && !initialized.has(key) && !defaulted.has(key)
      ? 'parameter'
      : 'opaque';
  };
  let environmentRead: boolean | undefined;
  const baseScope: UrlBaseScope = {
    binding: baseBinding,
    assignsThrough,
    readsEnvironmentOnly: () => {
      if (environmentRead === undefined) {
        if (!closedOverAliases) closeOverAliases();
        environmentRead =
          !writtenGlobals.has('process') &&
          !writtenGlobals.has('*') &&
          !writtenModules.has('process') &&
          !writtenModules.has('node:process') &&
          readsEnvironmentOnly(rootNode, baseBinding, (node) => {
            if (declarations.has(node.startIndex)) return undefined;
            const id = stableBinding(node);
            const target = id ? imports.get(id) : undefined;
            if (
              target?.kind !== 'import' ||
              (target.specifier !== 'process' && target.specifier !== 'node:process')
            )
              return undefined;
            if (target.importedName === 'env') return 'env';
            return id && (moduleImports.has(id) || target.importedName === 'default')
              ? 'process'
              : undefined;
          });
      }
      return environmentRead;
    },
  };
  const readBase = (value: Node | null | undefined): string | undefined =>
    dynamicScope ? undefined : readUrlBasePath(value, baseScope);
  // One base serves every request of its file: read its initializer once.
  const basePaths = new Map<string, string | undefined>();
  const basePath = (id: string): string | undefined => {
    if (basePaths.has(id)) return basePaths.get(id);
    const value = bindingValues.get(id);
    const readable = !conditional.has(id) && (!broken || (!!value && constant(value)));
    const path = readable ? readBase(value) : undefined;
    basePaths.set(id, path);
    return path;
  };
  // The CommonJS exports the module is shown to end with, by name.
  let endingExports: Map<string, Node> | undefined;
  const commonJsEnding = (): Map<string, Node> => {
    if (endingExports) return endingExports;
    // A module the file requires whole and writes through its name may be this
    // one, and so may an entry of `require.cache`.
    const unknown =
      commonJsUnknown ||
      broken ||
      [...moduleImports].some((id) =>
        writtenRoots.has(globalRoot(id.slice(id.lastIndexOf('\0') + 1))),
      ) ||
      (requireMember &&
        rootNode
          .descendantsOfType('member_expression')
          .some(
            (member) =>
              member.childForFieldName('object')?.text === 'require' &&
              member.childForFieldName('property')?.text === 'cache',
          ));
    endingExports = new Map(
      (unknown ? [] : commonJs.values(commonJsNamed)).map(({ name, value }) => [name, value]),
    );
    return endingExports;
  };
  // Bases exported as a value, not through an `export` of their binding:
  // `export default '/api'`, `module.exports = { API: '/api' }`, `exports.API = ROOT`.
  let valueExports: { name: string; path: string }[] | undefined;
  const exportedBasePaths = (): { name: string; path: string }[] => {
    if (valueExports) return valueExports;
    valueExports = [];
    // A name both an `export` and a CommonJS assignment give is listed under
    // neither: which one holds depends on how the file is compiled and run.
    const values = Array.from(commonJsEnding(), ([name, value]) => ({ name, value })).filter(
      ({ name }) => !declaredNames.has(name),
    );
    if (defaultValue && !broken && !commonJsReplaces && !commonJsNames.has('default'))
      values.push({ name: 'default', value: defaultValue });
    for (const { name, value } of values) {
      const path = readBase(value);
      if (path !== undefined) valueExports.push({ name, path });
    }
    return valueExports;
  };
  // A request in an instance-field initializer runs at construction, after
  // the module body, where a base declared later is already initialized.
  const deferredRequest = (url: Node): boolean => {
    // A URL is read only as a direct argument: `request((`…`))` is no candidate.
    const call = url.parent?.parent;
    return call?.type === 'call_expression' && deferredCallStarts.has(call.startIndex);
  };
  const directPlatformFetch = (callee: Node | null): boolean => {
    const seen = new Set<string>();
    let target = unwrap(callee);
    while (target && !platformFetch(target)) {
      if (target.type !== 'identifier') return false;
      const id = stableBinding(target);
      if (!id || seen.has(id) || invalid.has(id)) return false;
      seen.add(id);
      target = unwrap(bindingValues.get(id) ?? null);
    }
    if (!target) return false;
    const imported = target.type === 'identifier' && imports.has(stableBinding(target) ?? '');
    return imported || (!assignsThrough('fetch') && !writtenGlobals.has('*'));
  };
  // The lexical binding identifies a single import snapshot for every request using it.
  const snapshotWrites = new Map<string, string[]>();
  const moduleWritesBeforeSnapshot = (id: string): string[] => {
    const cached = snapshotWrites.get(id);
    if (cached) return cached;
    if (!closedOverAliases) closeOverAliases();
    const declaration = requiredAt.get(id);
    const at =
      declaration && !enclosing(declaration, LEXICAL_FUNCTION_TYPES)
        ? declaration.startIndex
        : Infinity;
    const writes = [...writtenModules].filter(([, first]) => first <= at).map(([name]) => name);
    snapshotWrites.set(id, writes);
    return writes;
  };
  const directRequestMethod = (url: Node): string | undefined => {
    const args = url.parent;
    const call = args?.parent;
    if (
      args?.type !== 'arguments' ||
      call?.type !== 'call_expression' ||
      !directPlatformFetch(call.childForFieldName('function'))
    )
      return undefined;
    const operands = args.namedChildren.filter((child) => child.type !== 'comment');
    return operands[0]?.id === url.id ? fetchMethod(operands[1]) : undefined;
  };
  const urlBinding = (name: Node, url: Node): string | undefined => {
    const id =
      stableBinding(name) ?? (deferredRequest(url) ? stableBinding(name, false) : undefined);
    // A module is not a string. What a whole-module `require` returns is not
    // followed, for a base as for a wrapper.
    if (!id || invalid.has(id) || moduleImports.has(id)) return undefined;
    if (memberHides(name, id) || requiredLater(name, id) || rebound(name)) return undefined;
    const value = bindingValues.get(id);
    return value && createdBefore(name, value) ? undefined : id;
  };
  const boundBase = (id: string): FetchUrlBase | undefined => {
    const target = imports.get(id);
    if (!target) {
      const path = basePath(id);
      return path === undefined ? undefined : { kind: 'path', path };
    }
    if (target.kind !== 'import') return undefined;
    const writes = moduleWritesBeforeSnapshot(id);
    if (writes.includes('*') || writes.includes(target.specifier)) return undefined;
    return {
      kind: 'import',
      specifier: target.specifier,
      importedName: target.importedName,
      ...(writes.length ? { writtenModules: writes } : {}),
    };
  };
  const urlBase: FetchWrapperContext['urlBase'] = (url, direct = false) => {
    const name = urlBaseName(url);
    if (!name || !url || dynamicScope) return undefined;
    const method = direct ? directRequestMethod(url) : undefined;
    if (direct && !method) return undefined;
    const id = urlBinding(name, url);
    if (!id) return undefined;
    const base = boundBase(id);
    return base && method ? { ...base, method } : base;
  };
  // What one exported name of a binding is to a barrel: nothing for a member
  // of a namespace, which is no export of the module; the forward of an
  // imported binding (`import { x } from './y'; export { x };`, or
  // `module.exports = { x }` with `x` required from another module, by each
  // assignment of the name as for a wrapper); or a local export, where the
  // walk ends. A forward is loose unless an `export` declares it or the
  // module is shown to end with it.
  const exportRecord = (id: string, exportedName: string): FetchWrapperReexport | undefined => {
    const key = `${id}\0${exportedName}`;
    if (namespaceExports.has(key)) return undefined;
    // `import * as api from './api'; export { api };` exports the module object.
    const target = moduleImports.has(id) ? undefined : imports.get(id);
    if (target?.kind !== 'import') {
      if (!declaredExports.has(key) && commonJsNames.has(exportedName)) {
        const final = unwrap(commonJsEnding().get(exportedName) ?? null);
        if (final && stableBinding(final) !== id) return undefined;
      }
      return { filePath, exportedName };
    }
    const from = { specifier: target.specifier, importedName: target.importedName };
    // A binding the file assigns again, or requires in a branch, may hold
    // another value than the import by the time the module ends.
    const shown =
      !invalid.has(id) &&
      !conditional.has(id) &&
      (declaredExports.has(key) || endsForwarding(exportedName, from));
    return shown ? { filePath, exportedName, from } : { filePath, exportedName, from, loose: true };
  };
  // Whether the CommonJS exports the module ends with give a name the binding
  // of that import.
  const endsForwarding = (exportedName: string, from: FetchWrapperReexport['from']): boolean => {
    const ending = unwrap(commonJsEnding().get(exportedName) ?? null);
    if (ending?.type !== 'identifier' && ending?.type !== 'shorthand_property_identifier')
      return false;
    const id = stableBinding(ending);
    // `exports.API = API; var { API } = require('./constants');` assigns `undefined`.
    const target = id && !requiredLater(ending, id) ? imports.get(id) : undefined;
    return (
      target?.kind === 'import' &&
      target.specifier === from?.specifier &&
      target.importedName === from.importedName
    );
  };
  // Whether a position of the file lies in an `export` statement. A barrel
  // may hold thousands of them: the last that starts at or before the position
  // is found by bisection.
  const inExportStatement = (line: number, column: number): boolean => {
    const row = line - 1 - lineOffset;
    const reached = (point: Parser.Point) =>
      point.row < row || (point.row === row && point.column <= column);
    let low = 0;
    let high = exportStatements.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (reached(exportStatements[middle].startPosition)) low = middle + 1;
      else high = middle;
    }
    return low > 0 && !reached(exportStatements[low - 1].endPosition);
  };
  // The record of an import statement that exports what it names, if it does.
  const forwardOf = (
    imported: (typeof parsedFile.parsedImports)[number],
  ): FetchWrapperReexport | undefined => {
    if ('typeOnly' in imported && imported.typeOnly) return undefined;
    if (imported.kind === 'reexport') {
      const from = { specifier: imported.targetRaw, importedName: imported.importedName };
      const exportedName = imported.localName;
      // `exports.x = imported` is recorded as a re-export too: as loose a
      // forward as the one `ownExports` gives for the same assignment.
      const shown =
        !imported.atRange ||
        inExportStatement(imported.atRange.startLine, imported.atRange.startCol) ||
        endsForwarding(exportedName, from);
      return shown
        ? { filePath, exportedName, from }
        : { filePath, exportedName, from, loose: true };
    }
    if (imported.kind === 'wildcard')
      return {
        filePath,
        exportedName: '*',
        from: { specifier: imported.targetRaw, importedName: '*' },
      };
    // `export * as api from './api'` exports the module object under that name.
    if (imported.kind === 'namespace' && 'exportsOnly' in imported && imported.exportsOnly)
      return { filePath, exportedName: imported.localName };
    return undefined;
  };
  // The exports the module declares itself: each name a binding is exported
  // under, then each exported value that holds a base and each export with no
  // value to read, local exports too. A name may have a forward and a local
  // record, when two statements export it: the walk of a barrel ends at the
  // local one.
  const ownExports = (): FetchWrapperReexport[] => {
    const result: FetchWrapperReexport[] = [];
    for (const [id, names] of exports)
      for (const exportedName of names) {
        const record = exportRecord(id, exportedName);
        if (record) result.push(record);
      }
    for (const { name } of exportedBasePaths()) result.push({ filePath, exportedName: name });
    for (const name of commonJsValueNames) {
      const final = unwrap(commonJsEnding().get(name) ?? null);
      if (final?.type !== 'identifier' && final?.type !== 'shorthand_property_identifier')
        result.push({ filePath, exportedName: name });
    }
    for (const name of opaqueExports) result.push({ filePath, exportedName: name });
    return result;
  };
  const requestOption = (options: Node, key: string) => {
    return resolveOption(optionValue(options, key), literalInitializer);
  };
  // Every value the binding can hold is fetch. A parameter default or a conditional with
  // another arm can call a different function with the same arguments.
  const directFetchAlias = (callee: Node | null): boolean =>
    !!callee && isBindingOf(callee, exactAliases);
  const requestEvidence = (call: Node, argument: Node): FetchMountEvidence => {
    if (!requestMethod) return {};
    const callee = unwrap(call.childForFieldName('function'));
    const method =
      platformFetch(callee) || directFetchAlias(callee) ? requestMethod(call) : undefined;
    return { ...syntax?.base(argument, literalInitializer), ...method };
  };
  const requestArgument = (call: Node) => {
    const first = firstNamed(call.childForFieldName('arguments'));
    const options = first?.type === 'object' ? first : undefined;
    let argument = options ? requestOption(options, 'url') : first;
    // Follow only bindings whose initializer is stable at the read. Bound the
    // walk for cyclic or exceptionally long alias chains.
    for (let hops = 0; argument?.type === 'identifier' && hops < 32; hops++) {
      argument = unwrap(literalInitializer(argument) ?? null);
    }
    if (argument?.type !== 'string' && argument?.type !== 'template_string') return undefined;
    const fetchURL = options ? requestUrl(argument) : argument.text.slice(1, -1);
    if (!fetchURL || !stripLeadingTemplatePrefix(fetchURL)?.startsWith('/')) return undefined;
    return { options, argument, fetchURL };
  };
  const wrapperCall = (call: Node): FetchWrapperCall | undefined => {
    const request = requestArgument(call);
    if (!request) return undefined;
    const { options, argument, fetchURL } = request;
    const callee = call.childForFieldName('function');
    const functionName = calleeName(callee);
    if (!functionName) return undefined;
    const target: CalleeTarget = directFetchAlias(unwrap(callee))
      ? { kind: 'fetch-alias' }
      : targetOf(callee, !deferredCalls.has(call));
    const base = urlBase(argument);
    const owner = options && appMethodAt(call, bindings);
    const method = options && requestOption(options, 'method');
    return {
      filePath,
      functionName,
      fetchURL,
      ...requestEvidence(call, argument),
      ...(owner && { ownerLine: owner.startPosition.row + lineOffset }),
      ...(options && {
        optionsCall: isPlatformRequest(callee, bindings) ? 'platform' : 'wrapper',
        httpMethod: requestLiteral(method)?.toUpperCase(),
      }),
      lineNumber: call.startPosition.row + lineOffset + 1,
      target,
      callPosition: { row: call.startPosition.row, column: call.startPosition.column },
      ...(base ? { urlBase: base } : {}),
    };
  };
  return {
    bindings,
    miniProgram: () => miniProgramFacts(allCalls, bindings, literalInitializer, lineOffset),
    requestEvidence,
    facts,
    urlBase,
    urlConstants: (withLoadOrder = false) => {
      const result: FetchUrlConstant[] = [];
      for (const [id, names] of exports) {
        if (invalid.has(id) || imports.has(id) || commonJsReplaces) continue;
        const exportedNames = [...names].filter(
          (name) => declaredExports.has(`${id}\0${name}`) && !commonJsNames.has(name),
        );
        const path = exportedNames.length > 0 ? basePath(id) : undefined;
        if (path !== undefined) result.push({ filePath, exportedNames, path });
      }
      for (const { name, path } of exportedBasePaths()) {
        result.push({
          filePath,
          exportedNames: [name],
          path,
          ...(withLoadOrder && afterLoad(commonJsEnding().get(name)) ? { afterLoad: true } : {}),
        });
      }
      return result;
    },
    reexports: (withLoadOrder = false) => {
      const result: FetchWrapperReexport[] = [];
      for (const imported of parsedFile.parsedImports) {
        const forward = forwardOf(imported);
        if (forward) result.push(forward);
      }
      // One record for each export: an `export` of an imported binding is read
      // both ways, and a forward that is shown stands for its loose twin.
      const records = new Map<string, FetchWrapperReexport>();
      for (const record of result.concat(ownExports())) {
        const { exportedName, from } = record;
        const key = from
          ? `${exportedName}\0${from.specifier}\0${from.importedName}`
          : `${exportedName}\0`;
        if (!records.has(key) || !record.loose) records.set(key, record);
      }
      for (const record of records.values()) {
        if (!withLoadOrder || !record.from || record.loose) continue;
        if (afterLoad(commonJsEnding().get(record.exportedName))) record.afterLoad = true;
      }
      return [...records.values()];
    },
    calls: () => {
      const calls: FetchWrapperCall[] = [];
      for (const call of allCalls) {
        const candidate = wrapperCall(call);
        if (candidate) calls.push(candidate);
      }
      return calls;
    },
  };
}
