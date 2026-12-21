import type Parser from 'tree-sitter';
import type { ParsedFile, ParsedImport } from 'gitnexus-shared';
import { plainString } from './data-route-table.js';
import { requestLocations } from './request-site.js';
import { unboundCallableName } from '../languages/typescript/unbound-callables.js';
import type {
  FrameworkExpression,
  FrameworkPaths,
  FrameworkRouteFacts,
} from './framework-route-types.js';
import {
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
const UNKNOWN: FrameworkExpression = { kind: 'unknown' };
const HANDLER: FrameworkExpression = { kind: 'handler' };
/** Expressions that can evaluate to a framework allocation passed into a helper. */
const CARRIER_KINDS = new Set<FrameworkExpression['kind']>([
  'binding',
  'call',
  'member',
  'import',
  'array',
]);
/** Function values and declarations; methods and signatures are not values here. */
const FUNCTION_TYPES = [
  'arrow_function',
  'function_expression',
  'function_declaration',
  'generator_function',
  'generator_function_declaration',
];
const METHODS = new Set([
  'get',
  'head',
  'options',
  'post',
  'put',
  'delete',
  'patch',
  'all',
  'route',
  'use',
]);
const children = (node: Node | null | undefined): Node[] =>
  node?.namedChildren.filter((child) => child.type !== 'comment') ?? [];
const args = (node: Node): Node[] => children(node.childForFieldName('arguments'));

/** A `const` declarator written directly at module scope (optionally exported). */
function isModuleConst(declarator: Node): boolean {
  const declaration = declarator.parent;
  if (declaration?.type !== 'lexical_declaration' || declaration.child(0)?.type !== 'const')
    return false;
  const owner = declaration.parent;
  return (
    owner?.type === 'program' ||
    (owner?.type === 'export_statement' && owner.parent?.type === 'program')
  );
}

/** Whether a statement is erased at runtime (`import type …`, `export type … from`). */
const typeOnlyStatement = (statement: Node): boolean =>
  statement.children.some((child) => child.type === 'type');

/**
 * A read of a value that cannot change it: a member read, a call of it, `typeof`, a type position,
 * or the declaration and re-export sites themselves. Anything else hands the value to code that may.
 */
function plainRead(node: Node): boolean {
  const parent = node.parent;
  if (!parent) return true;
  switch (parent.type) {
    case 'member_expression':
    case 'subscript_expression':
      return parent.childForFieldName('object')?.id === node.id;
    case 'call_expression':
      return parent.childForFieldName('function')?.id === node.id;
    case 'new_expression':
      return parent.childForFieldName('constructor')?.id === node.id;
    case 'unary_expression':
      return parent.children.some((child) => child.type === 'typeof');
    case 'import_specifier':
    case 'namespace_import':
    case 'import_clause':
    case 'export_specifier':
    case 'type_query':
    case 'nested_type_identifier':
    case 'nested_identifier':
      return true;
    case 'variable_declarator':
      return parent.childForFieldName('name')?.id === node.id;
    default:
      return false;
  }
}

// Follow a fluent chain or a saved builder to its statement. Crossing a guard
// (including an unbraced if or a short-circuit expression) loses that ordering.
const ORDERED_REGISTRATION_PARENTS = new Set([
  ...TRANSPARENT_EXPRESSION_TYPES,
  'member_expression',
  'call_expression',
  'assignment_expression',
  'unary_expression',
  'sequence_expression',
  'await_expression',
  'expression_statement',
  'return_statement',
  'variable_declarator',
  'lexical_declaration',
  'variable_declaration',
  'export_statement',
]);

function registrationPosition(call: Node, property: Node, method: string) {
  if (method !== 'get' && method !== 'head' && method !== 'route') return undefined;
  let scope = call.parent;
  while (scope && scope.type !== 'program' && scope.type !== 'statement_block') {
    if (!ORDERED_REGISTRATION_PARENTS.has(scope.type)) return undefined;
    scope = scope.parent;
  }
  if (!scope) return undefined;
  // A route builder is identified by the call expression's start index.
  // Separate verb registrations in a chain instead run in property order.
  return { block: scope.startIndex, offset: (method === 'route' ? call : property).startIndex };
}

function literalPaths(node: Node | undefined): string[] | null {
  if (!node) return null;
  const value = plainString(node);
  if (value !== null) return value.startsWith('/') ? [value] : null;
  if (node.type !== 'array') return null;
  const paths = children(node).map((child) => plainString(child));
  return paths.length > 0 && paths.every((path) => path !== null && path.startsWith('/'))
    ? [...new Set(paths as string[])]
    : null;
}

/**
 * Reuses the parser's AST and ParsedFile lexical ownership. The only additional
 * data is framework value flow; declarations/scopes are never reconstructed.
 */
export function extractFrameworkRouteFacts(
  tree: Parser.Tree,
  parsedFile: ParsedFile,
  lineOffset = 0,
  lexical: LexicalBindings = createLexicalBindings(parsedFile, lineOffset, tree.rootNode),
  constantPaths?: (node: Node) => FrameworkPaths | null,
  rejectsLiteral?: (path: string) => boolean,
  locations = requestLocations((row) => row + lineOffset),
  /** Whether a name has another spelling in the file (`U` and `\u0055`) that may shadow it. */
  conflictingSpelling?: (name: Node) => boolean,
): FrameworkRouteFacts {
  const filePath = parsedFile.filePath;
  const facts: FrameworkRouteFacts = {
    filePath,
    bindings: [],
    exports: [],
    starExports: [],
    invalidBindings: [],
    mutations: [],
    calls: [],
    invocations: [],
  };
  const { bindingId, isGlobal, ambiguous } = lexical;
  const moduleSources = new Set<string>();
  const constants: string[] = [];
  let dynamicLoads = false;
  let exportsEscape = false;
  /**
   * A path argument read from a name another file may declare: an identifier or a namespace
   * member, unless another spelling of its name may shadow it.
   */
  const pathName = (node: Node | undefined): Node | undefined => {
    const root = node?.type === 'member_expression' ? node.childForFieldName('object') : node;
    return root?.type === 'identifier' ? root : undefined;
  };
  const spellingConflicts = (node: Node | undefined): boolean => {
    const name = pathName(node);
    return !!name && !!conflictingSpelling?.(name);
  };
  const loadsModule = (specifier: string): void => {
    moduleSources.add(specifier);
    // `createRequire` from `module` loads modules no specifier names, however `module` is loaded.
    if (specifier === 'module' || specifier === 'node:module') dynamicLoads = true;
  };
  /** Identifier reads that leave a plain member read, kept until import bindings are all known. */
  const escapingReads: Node[] = [];
  /** `require('…')` / `import('…')` results that leave a declaration or a member read. */
  const escapingLoads: FrameworkExpression[] = [];
  // A module-scope `const` that folds to a route path is published as a path value, classified as a
  // registration reading the same constant in this file would classify it (#4111 follow-up).
  const constPathOf = (value: Node | null | undefined): FrameworkPaths | null => {
    const paths = value ? (constantPaths?.(value) ?? null) : null;
    return paths && !Array.isArray(paths) && paths.express === 'throws' ? null : paths;
  };
  // A literal is read as written, and the provider says which ones Express 5 rejects, so a literal
  // and the same text through a constant get the same judgment of the throw. A literal array is
  // rejected as a whole when one element is: the registration throws before it adds any.
  const literalOf = (node: Node): FrameworkPaths | null => {
    const paths = literalPaths(node);
    return paths && rejectsLiteral && paths.some(rejectsLiteral)
      ? { hono: paths, express: 'rejected-literal' }
      : paths;
  };
  const pathsOf = (node: Node | undefined): FrameworkPaths | null =>
    node ? (literalOf(node) ?? constantPaths?.(node) ?? null) : null;
  // Builders and mounts take one path argument. A verb needs a handler as well.
  const callPaths = (method: string | undefined, arguments_: Node[]): FrameworkPaths | null => {
    const takesPath =
      method === 'route' ||
      method === 'use' ||
      (method !== undefined && METHODS.has(method) && arguments_.length >= 2);
    return takesPath ? pathsOf(arguments_[0]) : literalPaths(arguments_[0]);
  };
  const invalid = new Set<string>();
  const importsAtPosition = new Map<string, ParsedImport[]>();
  for (const imported of parsedFile.parsedImports) {
    const key = `${imported.atRange.startLine}:${imported.atRange.startCol}`;
    const imports = importsAtPosition.get(key) ?? [];
    imports.push(imported);
    importsAtPosition.set(key, imports);
  }
  const expressionCache = new Map<number, FrameworkExpression>();
  const importedNames = new Set(
    parsedFile.parsedImports.flatMap((imported) =>
      'localName' in imported ? [imported.localName] : [],
    ),
  );
  const parameterIds = new Map<number, ReadonlySet<string>>();
  const parametersOf = (fn: Node): ReadonlySet<string> => {
    let ids = parameterIds.get(fn.id);
    if (!ids) {
      ids = new Set(
        patternBindingNames(
          fn.childForFieldName('parameters') ?? fn.childForFieldName('parameter'),
        ).flatMap((name) => {
          const id = bindingId(name);
          return id ? [id] : [];
        }),
      );
      parameterIds.set(fn.id, ids);
    }
    return ids;
  };
  const functionValue = (fn: Node): FrameworkExpression => {
    const single = fn.childForFieldName('parameter');
    const params = single ? [single] : children(fn.childForFieldName('parameters'));
    return {
      kind: 'handler',
      fn: `${filePath}:${fn.startIndex}`,
      params: params
        // TypeScript's `this: T` declares the receiver, not an argument position.
        .filter((param) => param.childForFieldName('pattern')?.type !== 'this')
        .map((param) => {
          const name = parameterPattern(param);
          const id = name?.type === 'identifier' ? bindingId(name) : undefined;
          return id && !ambiguous(id) ? id : null;
        }),
    };
  };

  /** Whether a node sits in a function body, which may run after the module's top level. */
  const insideFunction = (node: Node): boolean => {
    for (let parent = node.parent; parent; parent = parent.parent)
      if (LEXICAL_FUNCTION_TYPES.has(parent.type)) return true;
    return false;
  };
  const expression = (node: Node | null | undefined, depth = 0): FrameworkExpression => {
    if (!node || depth > 64 || node.hasError) return UNKNOWN;
    const cached = expressionCache.get(node.id);
    if (cached) return cached;
    let value: FrameworkExpression = UNKNOWN;
    if (node.type === 'identifier' || node.type === 'shorthand_property_identifier') {
      const id = bindingId(node, node.text, true);
      if (id && !ambiguous(id)) value = { kind: 'binding', id };
    } else if (node.type === 'array') {
      value = {
        kind: 'array',
        elements: children(node).map((child) => expression(child, depth + 1)),
      };
    } else if (TRANSPARENT_EXPRESSION_TYPES.has(node.type)) {
      value = expression(transparentInner(node), depth + 1);
    } else if (FUNCTION_TYPES.includes(node.type)) {
      value = HANDLER;
    } else if (node.type === 'member_expression') {
      const name = node.childForFieldName('property');
      if (name?.type === 'property_identifier')
        value = {
          kind: 'member',
          object: expression(node.childForFieldName('object'), depth + 1),
          name: name.text,
        };
    } else if (node.type === 'call_expression' || node.type === 'new_expression') {
      const callee = node.childForFieldName(
        node.type === 'new_expression' ? 'constructor' : 'function',
      );
      const arguments_ = args(node);
      const source = arguments_[0] && plainString(arguments_[0]);
      if (
        callee?.type === 'identifier' &&
        callee.text === 'require' &&
        isGlobal(callee, 'require') &&
        source &&
        arguments_.length === 1
      ) {
        value = { kind: 'import', source, name: 'require' };
      } else {
        const method = callee?.childForFieldName('property')?.text;
        const paths = callPaths(method, arguments_);
        const readsName =
          !paths &&
          method !== undefined &&
          METHODS.has(method) &&
          // `route(path)` takes only the path; a verb or `use` with a path also takes a handler.
          arguments_.length >= (method === 'route' ? 1 : 2) &&
          pathName(arguments_[0]) !== undefined &&
          !spellingConflicts(arguments_[0]);
        value = {
          kind: 'call',
          id: `${filePath}:${node.startIndex}`,
          callee: expression(callee, depth + 1),
          construct: node.type === 'new_expression',
          argumentCount: arguments_.length,
          paths,
          ...(readsName && { pathArgument: expression(arguments_[0], depth + 1) }),
          ...(readsName && insideFunction(node) && { deferred: true as const }),
        };
      }
    }
    expressionCache.set(node.id, value);
    return value;
  };

  const bind = (node: Node, value: FrameworkExpression): void => {
    if (node.type === 'identifier' || node.type === 'shorthand_property_identifier_pattern') {
      const id = bindingId(node);
      if (id && !ambiguous(id)) facts.bindings.push({ id, value });
    } else if (node.type === 'object_pattern') {
      for (const part of children(node)) {
        const key = part.type === 'pair_pattern' ? part.childForFieldName('key') : part;
        const target = part.type === 'pair_pattern' ? part.childForFieldName('value') : part;
        if (
          key &&
          target &&
          ['identifier', 'property_identifier', 'shorthand_property_identifier_pattern'].includes(
            key.type,
          )
        ) {
          bind(target, { kind: 'member', object: value, name: key.text });
        }
      }
    }
  };
  const exported = (name: string, value: FrameworkExpression) =>
    facts.exports.push({ name, value });
  let cjsDefaultAssignments = 0;
  let cjsShortcutDetached = false;
  let cjsUnknownWrite = false;
  const cjsShortcutExports: { name: string; value: FrameworkExpression }[] = [];
  const cjsExports: { name: string; value: FrameworkExpression }[] = [];
  const nodes: { node: Node; enclosingFunction?: Node }[] = [{ node: tree.rootNode }];
  while (nodes.length) {
    const { node, enclosingFunction } = nodes.pop()!;
    const type = node.type;
    if (type === 'ERROR') continue;
    const childFunction = LEXICAL_FUNCTION_TYPES.has(type) ? node : enclosingFunction;
    for (const child of children(node).reverse())
      nodes.push({ node: child, enclosingFunction: childFunction });
    if ((type === 'identifier' || type === 'shorthand_property_identifier') && !plainRead(node)) {
      escapingReads.push(node);
      // Compiled to CommonJS, `exports` (or `module`) handed to code such as
      // `Object.assign(exports, …)` can rewrite what the module exports.
      if ((node.text === 'exports' || node.text === 'module') && isGlobal(node, node.text))
        exportsEscape = true;
    }
    if (
      type === 'member_expression' &&
      node.childForFieldName('property')?.text === 'exports' &&
      node.childForFieldName('object')?.text === 'module' &&
      !plainRead(node)
    ) {
      const object = node.childForFieldName('object');
      if (object && isGlobal(object, 'module')) exportsEscape = true;
    }
    if (type === 'import_statement' && !typeOnlyStatement(node)) {
      const source =
        node.childForFieldName('source') ??
        children(node)
          .find((child) => child.type === 'import_require_clause')
          ?.childForFieldName('source');
      const specifier = source && plainString(source);
      if (specifier !== null && specifier !== undefined) loadsModule(specifier);
    } else if (type === 'export_statement' && !typeOnlyStatement(node)) {
      const source = node.childForFieldName('source');
      const specifier = source && plainString(source);
      if (specifier) loadsModule(specifier);
    } else if (type === 'call_expression') {
      const callee = node.childForFieldName('function');
      const arguments_ = args(node);
      const specifier = arguments_.length === 1 ? plainString(arguments_[0]) : null;
      const loads =
        callee?.type === 'import' ||
        (callee?.type === 'identifier' && callee.text === 'require' && isGlobal(callee, 'require'));
      if (loads && specifier) {
        loadsModule(specifier);
        // `import()` hands its namespace to a callback; a required value that is not bound or
        // read through a member is handed on as well.
        const parent = node.parent;
        const bound =
          parent?.type === 'variable_declarator' &&
          parent.childForFieldName('value')?.id === node.id;
        if (callee.type === 'import' || (!bound && !plainRead(node)))
          escapingLoads.push({ kind: 'import', source: specifier, name: '*' });
      } else if (loads) dynamicLoads = true;
      else if (
        callee?.type === 'identifier' &&
        ['eval', 'Function'].includes(callee.text) &&
        isGlobal(callee, callee.text)
      )
        dynamicLoads = true;
      else if (
        (callee?.type === 'member_expression' &&
          callee.childForFieldName('property')?.text === 'require') ||
        (callee?.type === 'subscript_expression' &&
          plainString(callee.childForFieldName('index') ?? callee) === 'require')
      ) {
        // `module.require('./x')` loads like `require`, and `module` can be reached under any
        // name. So a `.require` call with a literal specifier is followed as a load whose result
        // may be rewritten (`logger.require('debug')` only adds an unresolved package name), and
        // one without a literal can load anything.
        if (specifier) {
          loadsModule(specifier);
          escapingLoads.push({ kind: 'import', source: specifier, name: '*' });
        } else dynamicLoads = true;
      }
    } else if (type === 'new_expression') {
      const constructor = node.childForFieldName('constructor');
      if (
        constructor?.type === 'identifier' &&
        constructor.text === 'Function' &&
        isGlobal(constructor, 'Function')
      )
        dynamicLoads = true;
    }
    if (
      type === 'identifier' &&
      node.text === 'require' &&
      node.parent?.type !== 'call_expression' &&
      isGlobal(node, 'require')
    )
      // `require` handed on as a value can load anything.
      dynamicLoads = true;
    if (type === 'import_statement') {
      // ESM decomposition already carries precise aliases/type-only flags. CJS
      // imports are intentionally handled at their AST calls to guard require.
      const position = `${node.startPosition.row + 1 + lineOffset}:${node.startPosition.column}`;
      for (const imported of importsAtPosition.get(position) ?? []) {
        if (!('localName' in imported) || !('importedName' in imported)) continue;
        const id = importBindingKey(parsedFile, imported);
        facts.bindings.push({
          id,
          value:
            'typeOnly' in imported && imported.typeOnly
              ? UNKNOWN
              : {
                  kind: 'import',
                  source: imported.targetRaw,
                  name: imported.kind === 'namespace' ? '*' : imported.importedName,
                },
        });
      }
    } else if (type === 'variable_declarator') {
      const name = node.childForFieldName('name');
      const value = node.childForFieldName('value');
      if (value && enclosingFunction) {
        const parameters = parametersOf(enclosingFunction);
        for (const target of patternBindingNames(name)) {
          const id = bindingId(target);
          if (id && parameters.has(id)) invalid.add(id);
        }
      }
      // Only a named function can be called by name, so only it carries the
      // identity and parameters call-site forwarding needs.
      const moduleConst = name?.type === 'identifier' && !enclosingFunction && isModuleConst(node);
      if (moduleConst) {
        const id = bindingId(name);
        if (id && !ambiguous(id)) constants.push(id);
      }
      const paths = moduleConst ? constPathOf(value) : null;
      if (name)
        bind(
          name,
          paths
            ? { kind: 'path', paths }
            : value && FUNCTION_TYPES.includes(value.type)
              ? functionValue(value)
              : expression(value),
        );
    } else if (type === 'function_declaration' || type === 'generator_function_declaration') {
      const name = node.childForFieldName('name');
      if (name && enclosingFunction) {
        const id = bindingId(name);
        if (id && parametersOf(enclosingFunction).has(id)) invalid.add(id);
      }
      if (name) bind(name, functionValue(node));
    } else if (type === 'export_statement') {
      const sourceNode = node.childForFieldName('source');
      const source = sourceNode && plainString(sourceNode);
      if (node.children.some((child) => child.type === 'type')) continue;
      const clause = children(node).find((child) => child.type === 'export_clause');
      if (clause) {
        for (const specifier of children(clause)) {
          if (specifier.children.some((child) => child.type === 'type')) continue;
          const name = specifier.childForFieldName('name');
          const alias = specifier.childForFieldName('alias');
          if (name)
            exported(
              alias?.text ?? name.text,
              source ? { kind: 'import', source, name: name.text } : expression(name),
            );
        }
      } else if (node.children.some((child) => child.type === 'default')) {
        const declaration =
          node.childForFieldName('value') ??
          node.childForFieldName('declaration') ??
          children(node)[0];
        exported(
          'default',
          declaration && FUNCTION_TYPES.includes(declaration.type)
            ? functionValue(declaration)
            : expression(declaration),
        );
      } else if (source) {
        const namespace = children(node).find((child) => child.type === 'namespace_export');
        const name = namespace && children(namespace)[0];
        if (name) exported(name.text, { kind: 'import', source, name: '*' });
        else if (!node.hasError) facts.starExports.push(source);
      } else {
        const declaration = node.childForFieldName('declaration');
        if (
          declaration?.type === 'lexical_declaration' ||
          declaration?.type === 'variable_declaration'
        ) {
          for (const declarator of children(declaration)) {
            const name = declarator.childForFieldName('name');
            if (name?.type === 'identifier') {
              const id = bindingId(name);
              if (id) exported(name.text, { kind: 'binding', id });
            }
          }
        } else {
          const name = declaration?.childForFieldName('name');
          if (name) exported(name.text, expression(name));
        }
      }
    } else if (
      type === 'assignment_expression' ||
      type === 'augmented_assignment_expression' ||
      type === 'update_expression' ||
      type === 'for_in_statement' ||
      (type === 'unary_expression' && node.children.some((child) => child.type === 'delete'))
    ) {
      const left = node.childForFieldName('left') ?? node.childForFieldName('argument');
      const right = node.childForFieldName('right');
      const object = left?.childForFieldName('object');
      const property = left?.childForFieldName('property');
      if (isCommonJsGlobal(lexical, left, 'exports')) cjsShortcutDetached = true;
      const writesExportProperty =
        isModuleExports(lexical, object) || isCommonJsGlobal(lexical, object, 'exports');
      if (
        (left?.type === 'subscript_expression' && writesExportProperty) ||
        (type !== 'assignment_expression' &&
          (isModuleExports(lexical, left) || writesExportProperty))
      )
        cjsUnknownWrite = true;
      if (type === 'assignment_expression' && isModuleExports(lexical, left)) {
        cjsDefaultAssignments++;
        cjsExports.length = 0;
        if (right?.type === 'object') {
          cjsExports.push({ name: 'default', value: UNKNOWN });
          for (const part of children(right)) {
            const key = part.type === 'pair' ? part.childForFieldName('key') : part;
            const value = part.type === 'pair' ? part.childForFieldName('value') : part;
            if (
              key &&
              ['property_identifier', 'identifier', 'shorthand_property_identifier'].includes(
                key.type,
              )
            ) {
              cjsExports.push({ name: key.text, value: expression(value) });
            } else {
              // A spread, computed key, or other unsupported member can replace
              // an earlier explicit export. Never retain a partial object shape.
              cjsUnknownWrite = true;
            }
          }
        } else cjsExports.push({ name: 'default', value: expression(right) });
      } else if (
        type === 'assignment_expression' &&
        left?.type === 'member_expression' &&
        property?.type === 'property_identifier' &&
        writesExportProperty
      ) {
        const record = { name: property.text, value: expression(right) };
        if (object?.text === 'exports') {
          if (!cjsShortcutDetached) cjsShortcutExports.push(record);
        } else {
          // A replacement module.exports can itself be a Router. Writing one of
          // its properties mutates that allocation, not only the export table.
          const defaultValue = cjsExports.find((entry) => entry.name === 'default')?.value;
          if (defaultValue) facts.mutations.push(defaultValue);
          cjsExports.push(record);
        }
      } else if (left) {
        const invalidate = (root: Node) => {
          const pending = [root];
          while (pending.length > 0) {
            const target = pending.pop()!;
            if (
              target.type === 'identifier' ||
              target.type === 'shorthand_property_identifier_pattern'
            ) {
              const id = bindingId(target);
              if (id) invalid.add(id);
            } else if (
              target.type === 'member_expression' ||
              target.type === 'subscript_expression'
            ) {
              let receiver = target.childForFieldName('object');
              while (receiver) {
                // A namespace member can resolve to an exported allocation even
                // when the namespace itself is only a module value.
                facts.mutations.push(expression(receiver));
                if (
                  receiver.type !== 'member_expression' &&
                  receiver.type !== 'subscript_expression'
                )
                  break;
                receiver = receiver.childForFieldName('object');
              }
            } else if (target.type === 'pair_pattern') {
              const value = target.childForFieldName('value');
              if (value) pending.push(value);
            } else if (
              target.type === 'assignment_pattern' ||
              target.type === 'object_assignment_pattern'
            ) {
              const value = target.childForFieldName('left');
              if (value) pending.push(value);
            } else if (['object_pattern', 'array_pattern', 'rest_pattern'].includes(target.type)) {
              // Reverse pushes keep source order for recorded mutations.
              const items = children(target);
              for (let i = items.length - 1; i >= 0; i--) pending.push(items[i]);
            } else if (TRANSPARENT_EXPRESSION_TYPES.has(target.type)) {
              const inner = transparentInner(target);
              if (inner) pending.push(inner);
            }
          }
        };
        invalidate(left);
      }
    } else if (type === 'call_expression') {
      const callee = node.childForFieldName('function');
      const property = callee?.childForFieldName('property');
      const method = property?.text;
      if (callee?.type === 'member_expression' && property && method && METHODS.has(method)) {
        const arguments_ = args(node);
        const handler = arguments_.at(-1);
        // An inline handler has no binding; its Function node carries the
        // positional name the capture layer gives it (#3488).
        const handlerName =
          handler?.type === 'identifier' ? handler.text : handler && unboundCallableName(handler);
        facts.calls.push({
          receiver: expression(callee.childForFieldName('object')),
          method,
          arguments: arguments_.map((argument) => expression(argument)),
          paths: callPaths(method, arguments_),
          ...(enclosingFunction && { deferred: true as const }),
          ...(spellingConflicts(arguments_[0]) && { pathAmbiguous: true as const }),
          lineNumber: locations.mapRow(node.startPosition.row),
          position: registrationPosition(node, property, method),
          ...((method === 'head' || method === 'options') && {
            methodSite: locations.site(property.startPosition),
          }),
          ...(handlerName ? { handlerName } : {}),
        });
      }
      // A namespace export can itself be named after a verb. Keep both readings
      // until the resolver knows whether the receiver is a module or a router.
      if (
        callee?.type === 'identifier' ||
        (callee?.type === 'member_expression' &&
          importedNames.has(callee.childForFieldName('object')?.text ?? ''))
      ) {
        // A helper such as `mountRoutes(app, '/p')` may register on its
        // parameters. Only a plain call or a namespace/default import member can
        // reach a named function; arguments after a spread have no position.
        const arguments_ = args(node);
        const spread = arguments_.findIndex((argument) => argument.type === 'spread_element');
        const positional = spread < 0 ? arguments_ : arguments_.slice(0, spread);
        // Keep only arguments that can carry an allocation or a literal path;
        // a call passing neither cannot forward anything a resolver could use.
        const carried = positional.map((argument) => {
          const value = expression(argument);
          return CARRIER_KINDS.has(value.kind) ? value : UNKNOWN;
        });
        const paths = positional.map((argument) => pathsOf(argument));
        if (carried.some((value) => value !== UNKNOWN) || paths.some((path) => path !== null))
          facts.invocations.push({ callee: expression(callee), arguments: carried, paths });
      }
    }
  }
  // exports is only the original module.exports alias. A replacement breaks
  // that alias; do not attribute its writes to the replacement object.
  if (!cjsUnknownWrite) {
    if (cjsDefaultAssignments === 0) facts.exports.push(...cjsShortcutExports);
    if (cjsDefaultAssignments <= 1) facts.exports.push(...cjsExports);
  }
  facts.invalidBindings = [...invalid];
  facts.moduleSources = [...moduleSources];
  if (dynamicLoads) facts.dynamicLoads = true;
  if (
    cjsDefaultAssignments > 0 ||
    cjsShortcutExports.length > 0 ||
    cjsExports.length > 0 ||
    cjsUnknownWrite ||
    cjsShortcutDetached ||
    exportsEscape
  )
    facts.commonJsExports = true;
  if (constants.length) facts.constants = constants;
  // Only an imported value can carry another module's namespace out of this file.
  const importIds = new Set(
    facts.bindings.filter(({ value }) => value.kind === 'import').map(({ id }) => id),
  );
  const escaped = new Set<string>();
  for (const read of escapingReads) {
    const id = bindingId(read, read.text, true);
    if (id && importIds.has(id)) escaped.add(id);
  }
  facts.escapes = [
    ...[...escaped].map((id): FrameworkExpression => ({ kind: 'binding', id })),
    ...escapingLoads,
  ];
  // A callee bound in this file to anything but a named function, an import or
  // an alias (a callback parameter such as `next(err)`, a local object) can
  // never reach a function registering on its parameters.
  // An argument bound to a parameter or a function cannot be an allocation (a
  // site argument that is itself a parameter never resolves), so it is dropped,
  // and so is a call left with nothing to forward.
  const valueKinds = new Map<string, Set<FrameworkExpression['kind']>>();
  for (const { id, value } of facts.bindings)
    valueKinds.set(id, (valueKinds.get(id) ?? new Set()).add(value.kind));
  const callable = (id: string) =>
    ['handler', 'import', 'binding', 'member'].some((kind) =>
      valueKinds.get(id)?.has(kind as FrameworkExpression['kind']),
    );
  const allocatable = (value: FrameworkExpression): boolean => {
    switch (value.kind) {
      case 'binding':
        return [...(valueKinds.get(value.id) ?? [])].some(
          (kind) => kind !== 'handler' && kind !== 'unknown' && kind !== 'path',
        );
      case 'member':
        return allocatable(value.object);
      case 'call':
        return allocatable(value.callee);
      case 'array':
        return value.elements.some(allocatable);
      default:
        return value.kind === 'import';
    }
  };
  facts.invocations = facts.invocations.flatMap((invocation) => {
    if (invocation.callee.kind === 'binding' && !callable(invocation.callee.id)) return [];
    const carried = invocation.arguments.map((value) => (allocatable(value) ? value : UNKNOWN));
    return carried.some((value) => value !== UNKNOWN) || invocation.paths.some(Boolean)
      ? [{ ...invocation, arguments: carried }]
      : [];
  });
  return facts;
}
