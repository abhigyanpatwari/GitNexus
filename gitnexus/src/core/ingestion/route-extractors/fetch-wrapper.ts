/** Binding-aware HTTP evidence collected from the provider's existing AST. */
import type Parser from 'tree-sitter';
import type { ParsedFile } from 'gitnexus-shared';
import type { ExtractedFetchCall } from '../workers/parse-worker.js';
import { stripLeadingTemplatePrefix } from './route-path.js';
import {
  readFetchUrlExpression,
  type FetchUrlArgument,
  type FetchUrlExpression,
} from './fetch-url-expression.js';
import {
  createCommonJsExports,
  memberKey,
  readsEnvironmentOnly,
  readUrlBasePath,
  urlBaseName,
  type FetchUrlBase,
  type FetchUrlConstant,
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
} from './lexical-bindings.js';

type Node = Parser.SyntaxNode;
export type CalleeTarget =
  | { kind: 'binding'; bindingId: string }
  | { kind: 'import'; specifier: string; importedName: string }
  | { kind: 'resolved-import'; filePath: string; importedName: string }
  | { kind: 'unresolved' }
  | { kind: 'blocked' }
  | { kind: 'member' };

export interface FetchWrapperCall extends ExtractedFetchCall {
  functionName: string;
  target: CalleeTarget;
  /**
   * Start of the call node in tree coordinates (0-based, before `lineOffset`),
   * so the parse worker can find the node again and record the callable that
   * holds the call (#3644). `lineNumber` stays 1-based as its readers expect.
   */
  callPosition: { row: number; column: number };
}
export interface ForwardedCallee {
  callee: string;
  target: CalleeTarget;
}
export interface FetchWrapperFacts {
  definitionId: string;
  bindingId?: string;
  moduleScope: boolean;
  exportedNames: string[];
  seed: boolean;
  forwardsUrl: boolean;
  forwardsTo: ForwardedCallee[];
  /** Proven direct URL operations, retained through worker/cache serialization. */
  urlArguments?: FetchUrlArgument[];
  /** A single returned string expression, for helpers such as getApiUrl(path). */
  urlReturn?: FetchUrlExpression;
}
/** A module export relevant to barrel resolution. */
export interface FetchWrapperReexport {
  filePath: string;
  /** Exported name, or `*` for `export * from`. */
  exportedName: string;
  /** The forwarded export; absent for a local export, which shadows `export *`
   * and makes a star-exported name ambiguous when another module exports it too. */
  from?: { specifier: string; importedName: string };
  /**
   * Set on a forward some CommonJS assignment makes that the module is not
   * shown to end with: one in a branch or a function, one a later assignment
   * replaces. A wrapper is followed through it, as through any assignment of
   * the name; a constant is not, since its value is the one the module ends with.
   */
  loose?: true;
}
export interface FetchWrapperContext {
  bindings: LexicalBindings;
  facts(definition: Node, nameNode?: Node): FetchWrapperFacts | undefined;
  calls(): FetchWrapperCall[];
  reexports(): FetchWrapperReexport[];
  /** What the leading `${name}` of a URL template names, when it may hold a path. */
  urlBase(url: Node | null | undefined): FetchUrlBase | undefined;
  /** Exported bindings whose value reads as a URL base with a path. */
  urlConstants(): FetchUrlConstant[];
}

const firstNamed = (node: Node | null | undefined): Node | null =>
  node ? transparentInner(node) : null;

function calleeName(node: Parser.SyntaxNode | null): string | undefined {
  // The TS grammar puts `await f<T>(...)` inside the call's function field.
  while (node?.type === 'await_expression') node = firstNamed(node);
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
  return parts.reverse().join('.');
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
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(['window', 'self', 'globalThis', 'global']);
const globalRoot = (name: string): string => (GLOBAL_OBJECTS.has(name) ? 'globalThis' : name);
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

/** Fresh construction is intentional: callers may cache only at the per-file provider boundary. */
export function createFetchWrapperContext(
  tree: Parser.Tree,
  parsedFile: ParsedFile,
  lineOffset = 0,
): FetchWrapperContext {
  const bindings = createLexicalBindings(parsedFile, lineOffset, tree.rootNode);
  const filePath = parsedFile.filePath;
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
  const stableBinding = (node: Node, atUse = true): string | undefined => {
    const id = bindings.bindingId(node, node.text, atUse);
    return id && !bindings.ambiguous(id) ? id : undefined;
  };
  // `atUse` is false for code that runs after the module body, where a later
  // declaration is already initialized.
  const targetOf = (callee: Node | null, atUse = true): CalleeTarget => {
    const node = unwrap(callee);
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
    const root = node.childForFieldName('object');
    return (
      !!root &&
      root.type === 'identifier' &&
      ['globalThis', 'window', 'self'].includes(root.text) &&
      bindings.isGlobal(root, root.text)
    );
  };
  const namesFetch = (expression: Node | null): boolean => {
    // An explicit stack: generated `a ?? b ?? …` chains can be thousands deep.
    const pending = [expression];
    while (pending.length > 0) {
      const node = unwrap(pending.pop() ?? null);
      if (!node) continue;
      if (node.type === 'binary_expression') {
        const operator = node.childForFieldName('operator')?.text;
        if (operator === '??' || operator === '||')
          pending.push(node.childForFieldName('right'), node.childForFieldName('left'));
      } else if (node.type === 'ternary_expression')
        pending.push(node.childForFieldName('alternative'), node.childForFieldName('consequence'));
      else if (platformFetch(node)) return true;
    }
    return false;
  };
  const regions: Region[] = [];
  const callableRegions = new Map<number, Region>();
  const boundRegions = new Map<string, Region[]>();
  // Declared identifiers by start offset: leaves never share one, and the
  // walk can test an offset without materializing the node.
  const declarations = new Set<number>();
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
  const initialize = (pattern: Node | null, value: Node | null, parameter = false) => {
    for (const name of markPattern(pattern)) {
      const id = stableBinding(name, false);
      if (!id) continue;
      if (parameter) parameters.add(id);
      if (!value) continue;
      initialized.set(id, (initialized.get(id) ?? 0) + 1);
      if (!parameter && (parameters.has(id) || selfNamed.has(id))) invalid.add(id);
      if (!parameter && pattern?.type === 'identifier') bindingValues.set(id, value);
      if (pattern?.type === 'identifier' && namesFetch(value)) aliases.add(id);
    }
  };
  // A destructuring default supplies a value for its leaf binding only; the
  // enclosing declaration or parameter has already counted the initialization.
  const destructuringDefault = (target: Node | null, value: Node | null) => {
    if (target?.type !== 'identifier' && target?.type !== 'shorthand_property_identifier_pattern')
      return;
    const id = stableBinding(target, false);
    if (!id) return;
    defaulted.add(id);
    if (namesFetch(value)) aliases.add(id);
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
  const memberNames = new Set<string>();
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
    if (!names) exports.set(id, (names = new Set()));
    names.add(name);
    if (kind === 'declared') {
      declaredExports.add(`${id}\0${name}`);
      declaredNames.add(name);
    } else if (kind === 'member') {
      namespaceExports.add(`${id}\0${name}`);
      memberNames.add(name);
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
  const writtenRoots = new Set<string>();
  // The names written as members of the global object: `window.API = …` gives
  // a script's `var API` that value too.
  const writtenGlobals = new Set<string>();
  const writtenThrough = (target: Node | null) => {
    let object = unwrap(target);
    // A pattern assigns each of its targets; a default inside it counts too.
    if (object?.type === 'array_pattern' || object?.type === 'object_pattern') {
      for (const part of object.descendantsOfType(['member_expression', 'subscript_expression']))
        writtenThrough(part);
      for (const part of object.descendantsOfType([
        'identifier',
        'shorthand_property_identifier_pattern',
      ]))
        writtenRoots.add(globalRoot(part.text));
      return;
    }
    let key: string | undefined;
    while (object?.type === 'member_expression' || object?.type === 'subscript_expression') {
      key = memberKey(object);
      object = unwrap(object.childForFieldName('object'));
    }
    if (object?.type === 'identifier') {
      writtenRoots.add(globalRoot(object.text));
      // `window.API_ROOT = …` assigns the global `API_ROOT`.
      if (GLOBAL_OBJECTS.has(object.text) && key !== undefined) writtenGlobals.add(key);
    }
    // `require('./self').API = …` writes an export of whatever module that is.
    else if (requires(object)) commonJsUnknown = true;
  };
  // A name bound to a member of another (`const w = window`,
  // `const api = config.api`) writes through that one: the written names are
  // closed over such bindings, once, when the first is asked.
  let closedOverAliases = false;
  const closeOverAliases = () => {
    closedOverAliases = true;
    const roots = new Map<string, string[]>();
    for (const [id, value] of bindingValues) {
      let object = unwrap(value);
      while (object?.type === 'member_expression' || object?.type === 'subscript_expression')
        object = unwrap(object.childForFieldName('object'));
      if (object?.type !== 'identifier') continue;
      const alias = id.slice(id.lastIndexOf('\0') + 1);
      roots.set(alias, [...(roots.get(alias) ?? []), globalRoot(object.text)]);
    }
    const pending = [...writtenRoots];
    for (let alias = pending.pop(); alias !== undefined; alias = pending.pop())
      for (const root of roots.get(alias) ?? [])
        if (!writtenRoots.has(root)) {
          writtenRoots.add(root);
          pending.push(root);
        }
    for (const key of writtenGlobals) writtenRoots.add(key);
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
    const loader = call?.type === 'call_expression' ? call.childForFieldName('function')?.text : '';
    return loader === 'require' || loader === 'import';
  };
  // Whether the node the walk is on is the whole of a statement of the module
  // body: `exports.a = exports.b = …` and `(exports.a = …, x)` are not, and
  // their order of evaluation is not the order they are written in.
  const inModuleBody = () => frames.length === 2 && frames[1].type === 'expression_statement';
  // `module.exports = …`, `module.exports.name = …` and `exports.name = …`.
  const commonJsExport = (left: Node | null, right: Node | null) => {
    if (left?.type !== 'member_expression') return;
    if (isModuleExports(bindings, left)) {
      commonJsReplaces = true;
      if (inModuleBody()) commonJs.replace(right);
      const value = unwrap(right);
      if (value?.type !== 'object') return exportValue(value, 'default');
      for (const member of value.namedChildren) {
        if (member.type === 'shorthand_property_identifier') exportValue(member, member.text);
        else if (member.type === 'pair') {
          const key = member.childForFieldName('key');
          const name =
            key?.type === 'property_identifier'
              ? key.text
              : key?.type === 'string'
                ? key.namedChildren.find((child) => child.type === 'string_fragment')?.text
                : undefined;
          if (name) exportValue(member.childForFieldName('value'), name);
        }
      }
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
  const storedAt = (frames: readonly Frame[], first: boolean, field?: string): Node | null => {
    let i = frames.length - 1;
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
  const enter = (): Frame | undefined => {
    if (!cursor.nodeIsNamed) return undefined;
    const type = cursor.nodeType;
    const parent = frames[frames.length - 1];
    // `unwrap` skips comments and the type arguments of `<T>value`.
    const counted = type !== 'comment' && type !== 'type_arguments';
    const first = counted && !parent.named;
    if (counted) parent.named = true;
    if (SKIPPED_TYPES.has(type)) return undefined;
    if (parent.error || type === 'ERROR') {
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
    }
    // Computed names and decorators are evaluated where the member is created;
    // other method and instance-field code runs later, in its own region.
    const evaluated = type === 'computed_property_name' || type === 'decorator';
    const active =
      parent.children === 'callable' && !evaluated
        ? parent.inner
        : parent.children === 'field' && !evaluated && !parent.isStatic
          ? (parent.classRegion ?? parent.region)
          : parent.region;
    const classRegion =
      parent.children === 'class'
        ? parent.inner
        : parent.children === 'plain'
          ? parent.classRegion
          : undefined;
    const deferred =
      parent.deferred || (parent.children === 'field' && !parent.isStatic && !evaluated);
    if (type === 'this') {
      if (!evaluatedIn(ownsThis)) commonJsUnknown = true;
      return undefined;
    }
    if (type === 'with_statement') dynamicScope = true;
    // `({ exports } = …)` names it too.
    if (type === 'shorthand_property_identifier_pattern') {
      const text = cursor.nodeText;
      if (text === 'module' || text === 'exports') commonJsNamed++;
    }
    if (type === 'identifier' || type === 'shorthand_property_identifier') {
      const text = cursor.nodeText;
      // Identifiers only: the `exports` of `module.exports` is a property
      // name, so that expression counts once, for its `module`.
      if (text === 'module' || text === 'exports') commonJsNamed++;
      // `eval` reads and writes any binding; a name written with an escape
      // (`m\u006fdule`, `\u0041PI`) is one nothing here compares.
      else if (text === 'eval' || text.includes('\\')) dynamicScope = commonJsUnknown = true;
      else if (text === 'arguments') {
        if (!evaluatedIn(ownsThis)) commonJsUnknown = true;
        // In a script, `arguments[0] = …` writes the first parameter of its function.
        const owner = evaluatedIn((frame) => frame.inner.node.type !== 'arrow_function');
        const formals = owner?.inner.node.childForFieldName('parameters') ?? null;
        for (const formal of patternBindingNames(formals)) {
          const id = stableBinding(formal, false);
          if (id) defaulted.add(id);
        }
      }
      // `require.cache`, `require.main`: looked at when the exports are read.
      else if (text === 'require' && first && parent.type === 'member_expression')
        requireMember = true;
      if (!declarations.has(cursor.startIndex))
        references.push({
          text,
          start: cursor.startIndex,
          end: cursor.endIndex,
          region: active,
          deferred,
        });
      return undefined;
    }
    const frame: Frame = {
      type,
      first,
      region: active,
      classRegion,
      children: 'plain',
      inner: active,
      named: false,
      deferred,
    };
    if (LEXICAL_FUNCTION_TYPES.has(type)) {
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
      if (type === 'method_definition') (classRegion ?? active).edges.add(callable);
      else if (!declaration && !stored) active.edges.add(callable);
      if (declaration && name) {
        const nameId = stableBinding(name, false);
        if (nameId) {
          // A declaration initializes its binding, so a `var` initializer rebinds it.
          initialized.set(nameId, (initialized.get(nameId) ?? 0) + 1);
          if (parameters.has(nameId)) invalid.add(nameId);
        }
      }
      const formals = node.childForFieldName('parameters') ?? node.childForFieldName('parameter');
      for (const formal of markPattern(formals)) {
        const formalId = stableBinding(formal, false);
        if (formalId) parameters.add(formalId);
      }
      return { ...frame, children: 'callable', inner: callable };
    }
    if (type === 'class_declaration' || type === 'class') {
      const node = cursor.currentNode;
      const classBody = region(node);
      const name = node.childForFieldName('name');
      const stored = storedAt(frames, first, cursor.currentFieldName);
      bindRegion(stored ?? name, classBody);
      if (stored && name) bindRegion(name, classBody);
      if (!stored && !name) active.edges.add(classBody);
      return { ...frame, children: 'class', inner: classBody };
    }
    if (type === 'field_definition' || type === 'public_field_definition') {
      const isStatic = cursor.currentNode.children.some((child) => child.type === 'static');
      return { ...frame, children: 'field', isStatic };
    }
    if (UNWRAPPED_TYPES.has(type)) frame.field = cursor.currentFieldName;
    if (!INSPECTED_TYPES.has(type)) return frame;
    const node = cursor.currentNode;
    frame.node = node;
    if (type === 'variable_declarator') {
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
    } else if (type === 'required_parameter' || type === 'optional_parameter')
      initialize(parameterPattern(node), node.childForFieldName('value'), true);
    else if (type === 'assignment_pattern' && parent.type === 'formal_parameters')
      initialize(node.childForFieldName('left'), node.childForFieldName('right'), true);
    else if (type === 'assignment_pattern' || type === 'object_assignment_pattern')
      destructuringDefault(node.childForFieldName('left'), node.childForFieldName('right'));
    else if (type === 'catch_clause') markPattern(node.childForFieldName('parameter'));
    else if (type === 'assignment_expression') {
      invalidate(node.childForFieldName('left'));
      writtenThrough(node.childForFieldName('left'));
      commonJsExport(node.childForFieldName('left'), node.childForFieldName('right'));
    } else if (type === 'augmented_assignment_expression') {
      invalidate(node.childForFieldName('left'));
      writtenThrough(node.childForFieldName('left'));
    } else if (type === 'update_expression') {
      invalidate(node.childForFieldName('argument'));
      writtenThrough(node.childForFieldName('argument'));
    } else if (type === 'import_alias') {
      const name = firstNamed(node);
      if (name?.type === 'identifier') importAliases.add(name.text);
    } else if (type === 'for_in_statement') {
      const left = node.childForFieldName('left');
      if (node.childForFieldName('kind')) markPattern(left);
      // `for (window.API_ROOT of roots)` assigns its target at each turn.
      else writtenThrough(left);
      invalidate(left);
    } else if (type === 'export_statement') {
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
      const opaque = declaration && OPAQUE_DECLARATION_TYPES.has(declaration.type);
      if (opaque) {
        // `export namespace A.B {}` exports `A`; `export import X = N.Y` exports `X`.
        const name = declaration.childForFieldName('name') ?? firstNamed(declaration);
        const head = name?.type === 'nested_identifier' ? firstNamed(name) : name;
        if (kind === 'declared' && head?.type === 'identifier') opaqueExports.push(head.text);
      } else if (declaration) {
        const name = declaration.childForFieldName('name');
        // An interface or a type alias is named by a type identifier as a
        // TypeScript class is, and exports no value: only the class is taken.
        if (name?.type === 'identifier' || (name && CLASS_DECLARATION_TYPES.has(declaration.type)))
          exported(name, isDefault ? 'default' : name.text, kind);
        else {
          // `N.API = …` assigns a member a namespace exports by `let` or `var`.
          const assignable =
            kind === 'member' && declaration.childForFieldName('kind')?.text !== 'const';
          for (const declarator of declaration.namedChildren) {
            for (const local of patternBindingNames(declarator.childForFieldName('name'))) {
              exported(local, isDefault ? 'default' : local.text, kind);
              const id = assignable ? stableBinding(local, false) : undefined;
              if (id) conditional.add(id);
            }
          }
        }
      } else if (isDefault) {
        // `export default (request)` exports the binding the parentheses wrap.
        // The statement reads the binding where it stands, not when it is imported.
        const target = unwrap(value);
        if (target?.type === 'identifier')
          exported(target, 'default', stableBinding(target) ? 'declared' : 'unsettled');
        else if (target) defaultValue = target;
      }
    } else if (
      type === 'export_specifier' &&
      // `export { x } from './y'` declares no local export.
      !frames[frames.length - 2]?.node?.childForFieldName('source')
    ) {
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
    } else if (type === 'return_statement') {
      if (inModule(LEXICAL_FUNCTION_TYPES)) commonJsUnknown = true;
      active.returns.push(node);
      if (parent.type === 'statement_block' && frames[frames.length - 2]?.children === 'callable')
        directReturns.add(node.id);
    } else if (type === 'call_expression' && !node.hasError) {
      if (MEMBER_WRITERS.has(calleeName(node.childForFieldName('function')) ?? ''))
        writtenThrough(firstNamed(node.childForFieldName('arguments')));
      active.calls.push(node);
      allCalls.push(node);
      if (deferred) {
        deferredCalls.add(node);
        deferredCallStarts.add(node.startIndex);
      }
    }
    return frame;
  };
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
  for (const [id, count] of initialized) if (count > 1) invalid.add(id);
  for (const id of invalid) aliases.delete(id);
  // Only references naming a bound callable or class can add an edge, so other
  // identifiers skip the lexical lookup.
  for (const { text, start, end, region: owner, deferred } of references) {
    if (!boundNames.has(text)) continue;
    const id = stableBinding(rootNode.descendantForIndex(start, end), !deferred);
    if (!id || invalid.has(id)) continue;
    const targets = boundRegions.get(id);
    if (targets?.length === 1) owner.edges.add(targets[0]);
  }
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
    region: Region;
    argument?: Node;
    callee: Node | null;
    name: string;
    seed: boolean;
  }
  const directSeeds = new Set<Region>();
  const parameterCalls = new Map<string, CallEvidence[]>();
  for (const owner of regions)
    for (const call of owner.calls) {
      const callee = unwrap(call.childForFieldName('function'));
      const name = calleeName(callee);
      if (!name) continue;
      const argument = firstNamed(call.childForFieldName('arguments')) ?? undefined;
      const alias = callee?.type === 'identifier' ? stableBinding(callee) : undefined;
      const seed = platformFetch(callee) || !!(alias && aliases.has(alias));
      if (seed) directSeeds.add(owner);
      const evidence = { region: owner, argument, callee, name, seed };
      for (const id of carried(argument)) {
        const bucket = parameterCalls.get(id);
        if (bucket) bucket.push(evidence);
        else parameterCalls.set(id, [evidence]);
      }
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
  // Explicit frames instead of recursion: nested regions are summarized first,
  // so nesting depth cannot exhaust the call stack.
  const summarize = (start: Region): Summary => {
    const cached = summaries.get(start);
    if (cached) return cached;
    const frames = [openSummary(start)];
    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      let nested: Region | undefined;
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
        else {
          nested = next;
          break;
        }
      }
      if (nested) {
        frames.push(openSummary(nested));
        continue;
      }
      summaries.set(frame.root, frame.result);
      frames.pop();
      const parent = frames[frames.length - 1];
      if (parent) absorb(parent, frame.result);
    }
    return summaries.get(start)!;
  };
  const factsCache = new Map<string, FetchWrapperFacts>();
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
    let forwardsUrl = false;
    const forwardsTo = new Map<string, ForwardedCallee>();
    let reachable: Set<Region> | undefined;
    const reaches = (target: Region): boolean => {
      if (target === root) return true;
      if (!contains(fn, target.node)) return false;
      if (!reachable) {
        reachable = new Set([root]);
        const queue = [root];
        for (let i = 0; i < queue.length; i++)
          for (const next of queue[i].edges) {
            if (contains(fn, next.node) && !reachable.has(next)) {
              reachable.add(next);
              queue.push(next);
            }
          }
      }
      return reachable.has(target);
    };
    for (const call of url ? (parameterCalls.get(url) ?? []) : []) {
      if (!reaches(call.region)) continue;
      if (call.seed) forwardsUrl = true;
      if (call.argument?.type === 'identifier') {
        const target = targetOf(call.callee);
        const forwarded = { callee: call.name, target };
        forwardsTo.set(JSON.stringify(forwarded), forwarded);
      }
    }
    const defaultExport = defaultExports.has(fn.id);
    // A rebound binding no longer names this function, so it proves no wrapper
    // across files either; its names are kept so they still collide.
    const rebound = !!id && invalid.has(id);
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
    const dependsOnParameter = (expression: FetchUrlExpression): boolean => {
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
    };
    const urlArguments: FetchUrlArgument[] = [];
    const recordUrl = (
      callee: Node | null,
      argumentNode: Node | null | undefined,
      fetch: boolean,
    ) => {
      const name = calleeName(callee);
      if (!name) return;
      const argument = readUrl(argumentNode);
      if (argument !== undefined && dependsOnParameter(argument))
        urlArguments.push({ callee: { callee: name, target: targetOf(callee) }, argument, fetch });
    };
    for (const call of root.calls) {
      const callee = unwrap(call.childForFieldName('function'));
      const name = calleeName(callee);
      if (!name) continue;
      const alias = callee?.type === 'identifier' ? stableBinding(callee) : undefined;
      const fetch = platformFetch(callee) || !!(alias && aliases.has(alias));
      recordUrl(callee, firstNamed(call.childForFieldName('arguments')), fetch);
    }
    for (const call of url ? (parameterCalls.get(url) ?? []) : [])
      if (call.region !== root && reaches(call.region))
        recordUrl(call.callee, call.argument, call.seed);
    const body = fn.childForFieldName('body');
    const explicitReturn = root.returns.length === 1 ? root.returns[0] : undefined;
    const returnNode =
      body?.type !== 'statement_block'
        ? body
        : explicitReturn && directReturns.has(explicitReturn.id)
          ? firstNamed(explicitReturn)
          : undefined;
    const returnsString =
      !fn.type.startsWith('generator_') &&
      !fn.children.some((child) => child.type === 'async' || child.type === '*');
    const urlReturn = !rebound && url && returnsString ? readUrl(returnNode) : undefined;
    const result: FetchWrapperFacts = {
      definitionId: `${filePath}:${fn.startPosition.row + lineOffset + 1}:${fn.startPosition.column}:${fn.endPosition.row + lineOffset + 1}:${fn.endPosition.column}`,
      ...(id ? { bindingId: id } : {}),
      moduleScope:
        defaultExport ||
        inline.length > 0 ||
        (!!name && id === bindingKey(parsedFile.moduleScope, name.text)),
      exportedNames: [
        ...new Set([
          ...(id ? (exports.get(id) ?? []) : []),
          ...inline,
          ...(defaultExport ? ['default'] : []),
        ]),
      ],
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
  const memberHides = (name: Node, id: string): boolean =>
    memberNames.has(name.text) &&
    !namespaceExports.has(`${id}\0${name.text}`) &&
    enclosing(name, NAMESPACE_TYPES) !== null;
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
  const rebound = (name: Node): boolean =>
    writtenGlobals.has(name.text) || blockFunctions.has(name.text);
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
    readsEnvironmentOnly: () => (environmentRead ??= readsEnvironmentOnly(rootNode, baseBinding)),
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
  const urlBase: FetchWrapperContext['urlBase'] = (url) => {
    const name = urlBaseName(url);
    if (!name || !url || dynamicScope) return undefined;
    const id =
      stableBinding(name) ?? (deferredRequest(url) ? stableBinding(name, false) : undefined);
    // A module is not a string. What a whole-module `require` returns is not
    // followed, for a base as for a wrapper.
    if (!id || invalid.has(id) || moduleImports.has(id)) return undefined;
    if (memberHides(name, id) || requiredLater(name, id) || rebound(name)) return undefined;
    const value = bindingValues.get(id);
    if (value && createdBefore(name, value)) return undefined;
    const target = imports.get(id);
    if (target)
      return target.kind === 'import'
        ? { kind: 'import', specifier: target.specifier, importedName: target.importedName }
        : undefined;
    const path = basePath(id);
    return path === undefined ? undefined : { kind: 'path', path };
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
    if (target?.kind !== 'import') return { filePath, exportedName };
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
    for (const name of commonJsValueNames) result.push({ filePath, exportedName: name });
    for (const name of opaqueExports) result.push({ filePath, exportedName: name });
    return result;
  };
  return {
    bindings,
    facts,
    urlBase,
    urlConstants: () => {
      const result: FetchUrlConstant[] = [];
      for (const [id, names] of exports) {
        if (invalid.has(id) || imports.has(id) || commonJsReplaces) continue;
        const exportedNames = [...names].filter(
          (name) => declaredExports.has(`${id}\0${name}`) && !commonJsNames.has(name),
        );
        const path = exportedNames.length > 0 ? basePath(id) : undefined;
        if (path !== undefined) result.push({ filePath, exportedNames, path });
      }
      for (const { name, path } of exportedBasePaths())
        result.push({ filePath, exportedNames: [name], path });
      return result;
    },
    reexports: () => {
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
      return [...records.values()];
    },
    calls: () => {
      const calls: FetchWrapperCall[] = [];
      for (const call of allCalls) {
        const argument = firstNamed(call.childForFieldName('arguments'));
        if (argument?.type !== 'string' && argument?.type !== 'template_string') continue;
        const fetchURL = argument.text.slice(1, -1);
        if (!stripLeadingTemplatePrefix(fetchURL)?.startsWith('/')) continue;
        const callee = call.childForFieldName('function');
        const functionName = calleeName(callee);
        if (!functionName) continue;
        const target = targetOf(callee, !deferredCalls.has(call));
        const base = urlBase(argument);
        calls.push({
          filePath,
          functionName,
          fetchURL,
          lineNumber: call.startPosition.row + lineOffset + 1,
          target,
          callPosition: { row: call.startPosition.row, column: call.startPosition.column },
          ...(base ? { urlBase: base } : {}),
        });
      }
      return calls;
    },
  };
}
