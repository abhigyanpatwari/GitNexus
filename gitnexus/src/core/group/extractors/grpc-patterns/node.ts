import Parser from 'tree-sitter';
import JavaScript from 'tree-sitter-javascript';
import TypeScript from 'tree-sitter-typescript';
import {
  compilePatterns,
  runCompiledPatterns,
  unquoteLiteral,
  type CompiledPatterns,
  type LanguagePatterns,
  type PatternSpec,
} from '../tree-sitter-scanner.js';
import {
  decodeIdentifierEscapes,
  decodeStringLiteral,
} from '../../../ingestion/utils/ecmascript-literals.js';
import type { GrpcDetection, GrpcLanguagePlugin } from './types.js';

/**
 * Node.js / TypeScript gRPC plugin family. Detects:
 *   - Provider: NestJS `@GrpcMethod('Service', 'Method')`, `@GrpcStreamMethod`
 *     and `@GrpcStreamCall` decorators; both arguments are optional
 *   - Consumer: NestJS `@GrpcClient(...) readonly x!: XxxServiceClient`
 *   - Consumer: `client.getService<X>('AuthService')`
 *   - Consumer: `new XxxServiceClient(...)` (generated client constructor)
 *   - Consumer: `new services.XxxServiceClient(...)` when `services` is an
 *     imported module, and its path or the credentials show that it is gRPC
 *   - Consumer: `new foo.bar.Xxx(...)` when the file uses
 *     `loadPackageDefinition` (gRPC dynamic proto loader)
 *
 * As with the HTTP `node.ts`, pattern sources are defined once and
 * compiled against three grammar variants (JS / TS / TSX) because
 * `Parser.Query` is not portable across grammar objects.
 */

const GRPC_CREDENTIALS_RE = /^create(?:Insecure|Ssl)$/;
const SERVICE_CLIENT_RE = /^(\w+Service)Client$/;
const CAPITALIZED_SERVICE_RE = /^[A-Z]\w+$/;

// @GrpcMethod('Service', 'Method'), @GrpcMethod('Service'), @GrpcMethod()
const GRPC_METHOD_SPEC: PatternSpec<Record<string, never>> = {
  meta: {},
  query: `
    (decorator
      (call_expression
        function: (identifier) @dec (#match? @dec "^Grpc(Method|StreamMethod|StreamCall)$")
        arguments: (arguments) @args)) @decorator
  `,
};

// @GrpcClient(...) standalone decorator — the plugin walks to the next
// sibling (a field definition) to read its type annotation.
const GRPC_CLIENT_SPEC: PatternSpec<Record<string, never>> = {
  meta: {},
  query: `
    (decorator
      (call_expression
        function: (identifier) @dec (#eq? @dec "GrpcClient"))) @grpc_client_decorator
  `,
};

// `.getService<X>('AuthService')` / `.getService('AuthService')`
const GET_SERVICE_SPEC: PatternSpec<Record<string, never>> = {
  meta: {},
  query: `
    (call_expression
      function: (member_expression
        property: (property_identifier) @method (#eq? @method "getService"))
      arguments: (arguments . [(string) (template_string)] @service))
  `,
};

// `new XxxServiceClient(...)` — bare identifier constructor.
const NEW_SIMPLE_CTOR_SPEC: PatternSpec<Record<string, never>> = {
  meta: {},
  query: `
    (new_expression
      constructor: (identifier) @ctor)
  `,
};

// `new foo.bar.XxxService(...)` or `new services.XxxServiceClient(...)` — qualified constructor.
const NEW_QUALIFIED_CTOR_SPEC: PatternSpec<Record<string, never>> = {
  meta: {},
  query: `
    (new_expression
      constructor: (member_expression
        object: (_) @object
        property: (property_identifier) @ctor)
      arguments: (arguments)? @args)
  `,
};

// Whole modules and named channel credentials bound by imports or require().
const MODULE_SPECS: PatternSpec<Record<string, never>>[] = [
  {
    meta: {},
    query: `
      (variable_declarator
        name: (object_pattern [
          (shorthand_property_identifier_pattern) @credential
          (pair_pattern
            key: (property_identifier) @credential
            value: (identifier) @credentialAlias)
        ] (#eq? @credential "credentials"))
        value: (call_expression
          function: (identifier) @fn (#eq? @fn "require")
          arguments: (arguments . (string) @source)))
    `,
  },
  {
    meta: {},
    query: `
      (import_statement
        (import_clause (named_imports
          (import_specifier name: (identifier) @credential (#eq? @credential "credentials"))))
        source: (string) @source)
    `,
  },
  {
    meta: {},
    query: `
      (import_statement
        (import_clause (namespace_import (identifier) @name))
        source: (string) @source)
    `,
  },
  {
    meta: {},
    query: `
      (import_statement
        (import_clause (identifier) @name)
        source: (string) @source)
    `,
  },
  {
    meta: {},
    query: `
      (variable_declarator
        name: (identifier) @name
        value: (call_expression
          function: (identifier) @fn (#eq? @fn "require")
          arguments: (arguments . (string) @source)))
    `,
  },
];

const IMPORT_EQUALS_SPEC: PatternSpec<Record<string, never>> = {
  meta: {},
  query: `(import_require_clause (identifier) @name source: (string) @source)`,
};

// Every plain name in the file, and the nodes in which such a name gets a new meaning:
// a variable, a parameter, a part of a destructuring pattern, a function, a class, a loop,
// an import or an assignment.
const NAME_SPECS: PatternSpec<Record<string, never>>[] = [
  { meta: {}, query: `(identifier) @name` },
  { meta: {}, query: `(shorthand_property_identifier_pattern) @name` },
];
const TYPE_NAME_SPEC: PatternSpec<Record<string, never>> = {
  meta: {},
  query: `(type_identifier) @name`, // the name of a class in TypeScript
};
const DECLARATION_RE =
  /declarator$|parameters?$|pattern$|^arrow_function$|^function|^(?:assignment_expression|augmented_assignment_expression|class|class_declaration|abstract_class_declaration|enum_declaration|internal_module|for_in_statement|catch_clause|import_specifier)$/;

// Detect whether the file uses `loadPackageDefinition` (gRPC dynamic
// proto loader). Matches either a bare call or an `obj.loadPackageDefinition(...)`
// call. Plugin gates the qualified-constructor consumer on this —
// structural check avoids materializing `tree.rootNode.text` for every file.
//
// These are TWO separate specs, NOT one `function: [ (identifier) ... (member_expression) ... ]`
// alternation. Under the pinned tree-sitter@0.21.1 binding a top-level alternation
// whose branches reuse the same capture name (`@fn`) collapses to one pattern with
// a shared predicate bucket; the second branch's `@fn` is left unbound and its
// `#eq?` is never enforced, so the member-expression branch would match EVERY
// `obj.method(...)` call (e.g. `console.log(...)`) — turning this gate always-on
// and emitting spurious qualified-constructor consumers. Two specs compile to two
// queries with independent predicate buckets; `runCompiledPatterns` concatenates
// their matches, so the `.length > 0` gate still means "either form is present".
const LOAD_PACKAGE_DEFINITION_SPECS: PatternSpec<Record<string, never>>[] = [
  {
    meta: {},
    query: `
      (call_expression
        function: (identifier) @fn (#eq? @fn "loadPackageDefinition"))
    `,
  },
  {
    meta: {},
    query: `
      (call_expression
        function: (member_expression
          property: (property_identifier) @fn (#eq? @fn "loadPackageDefinition")))
    `,
  },
];

interface NodeGrpcPatternBundle {
  grpcMethod: CompiledPatterns<Record<string, never>>;
  grpcClient: CompiledPatterns<Record<string, never>>;
  getService: CompiledPatterns<Record<string, never>>;
  newSimpleCtor: CompiledPatterns<Record<string, never>>;
  newQualifiedCtor: CompiledPatterns<Record<string, never>>;
  modules: CompiledPatterns<Record<string, never>>;
  names: CompiledPatterns<Record<string, never>>;
  loadPackageDefinition: CompiledPatterns<Record<string, never>>;
}

function compileBundle(language: Parser.Language, name: string): NodeGrpcPatternBundle {
  const mk = (
    spec: PatternSpec<Record<string, never>> | PatternSpec<Record<string, never>>[],
    suffix: string,
  ) =>
    compilePatterns({
      name: `${name}-${suffix}`,
      language,
      patterns: Array.isArray(spec) ? spec : [spec],
    } satisfies LanguagePatterns<Record<string, never>>);
  return {
    grpcMethod: mk(GRPC_METHOD_SPEC, 'grpc-method'),
    grpcClient: mk(GRPC_CLIENT_SPEC, 'grpc-client'),
    getService: mk(GET_SERVICE_SPEC, 'get-service'),
    newSimpleCtor: mk(NEW_SIMPLE_CTOR_SPEC, 'new-simple-ctor'),
    newQualifiedCtor: mk(NEW_QUALIFIED_CTOR_SPEC, 'new-qualified-ctor'),
    modules: mk(
      language === JavaScript ? MODULE_SPECS : [...MODULE_SPECS, IMPORT_EQUALS_SPEC],
      'modules',
    ),
    names: mk(language === JavaScript ? NAME_SPECS : [...NAME_SPECS, TYPE_NAME_SPEC], 'names'),
    loadPackageDefinition: mk(LOAD_PACKAGE_DEFINITION_SPECS, 'load-package-definition'),
  };
}

const JAVASCRIPT_BUNDLE = compileBundle(JavaScript, 'javascript-grpc');
const TYPESCRIPT_BUNDLE = compileBundle(TypeScript.typescript, 'typescript-grpc');
const TSX_BUNDLE = compileBundle(TypeScript.tsx, 'tsx-grpc');

/** The text of a string without `${...}` and escapes, or null for any other expression. */
function staticString(node: Parser.SyntaxNode): string | null {
  if (node.type !== 'string' && node.type !== 'template_string') return null;
  if (node.namedChildren.some((child) => child.type === 'template_substitution')) return null;
  return decodeStringLiteral(node.text);
}

function inferredRpcName(name: string | null, identifier: boolean): string | null {
  if (!name) return null;
  const key = identifier ? decodeIdentifierEscapes(name) : name;
  return key.charAt(0).toUpperCase() + key.slice(1);
}

/**
 * The service and method of a `@GrpcMethod(...)` decorator. As in NestJS, the
 * class name stands in for a missing service, and the handler name with a
 * capital first letter for a missing method. Null when a name is not static.
 */
function resolveGrpcMethodNames(
  decoratorNode: Parser.SyntaxNode,
  argsNode: Parser.SyntaxNode,
): { service: string; method: string; symbol: string } | null {
  const [serviceArg, methodArg] = argsNode.namedChildren.filter((arg) => arg.type !== 'comment');

  // JavaScript puts the decorator inside the method, TypeScript in front of it.
  let handler: Parser.SyntaxNode | null = decoratorNode.parent;
  if (handler?.type !== 'method_definition') {
    handler = decoratorNode.nextNamedSibling;
    while (handler?.type === 'decorator' || handler?.type === 'comment') {
      handler = handler.nextNamedSibling;
    }
  }
  let nameNode = handler?.type === 'method_definition' ? handler.childForFieldName('name') : null;
  // `['findOne']() {}`
  if (nameNode?.type === 'computed_property_name') nameNode = nameNode.firstNamedChild;
  const handlerName =
    nameNode?.type === 'property_identifier' ? nameNode.text : nameNode && staticString(nameNode);

  const className = handler?.parent?.parent?.childForFieldName('name')?.text;
  // Match the runtime names Nest sees, retaining written spellings for graph symbols.
  const service =
    serviceArg && serviceArg.type !== 'undefined'
      ? staticString(serviceArg)
      : className && decodeIdentifierEscapes(className);
  const method =
    methodArg && methodArg.type !== 'undefined'
      ? staticString(methodArg)
      : inferredRpcName(handlerName, nameNode?.type === 'property_identifier');
  if (!service || !method) return null;
  const symbol =
    className && handlerName
      ? `${className}.${handlerName}`
      : (handlerName ?? `${service}.${method}`);
  return { service, method, symbol };
}

/**
 * Given a `@GrpcClient(...)` decorator node, find the type annotation
 * text of the field it decorates (e.g. `AuthServiceClient`).
 *
 * In tree-sitter-typescript, decorators on class fields can appear in
 * two configurations:
 *   - As a CHILD of `public_field_definition` alongside the field's
 *     type annotation (the common case for NestJS `@GrpcClient`).
 *   - As a SIBLING of the field in `class_body` (for method
 *     decorators, but kept for resilience against grammar variants).
 * We walk the parent container and search for a type annotation.
 */
function resolveGrpcClientFieldType(decoratorNode: Parser.SyntaxNode): string | null {
  const parent = decoratorNode.parent;
  if (!parent) return null;

  // Case 1: decorator is a child of the field definition — search
  // the parent itself (which is the field definition) for a
  // type_annotation child.
  if (parent.type === 'public_field_definition' || parent.type.endsWith('field_definition')) {
    return findFirstTypeAnnotationText(parent);
  }

  // Case 2: decorator is a sibling of the field in a class_body — walk
  // forward through subsequent siblings until we find a node containing
  // a type annotation.
  for (let i = 0; i < parent.namedChildCount; i++) {
    const child = parent.namedChild(i);
    if (child && child.id === decoratorNode.id) {
      for (let j = i + 1; j < parent.namedChildCount; j++) {
        const next = parent.namedChild(j);
        if (!next) continue;
        if (next.type === 'decorator') continue;
        const typeText = findFirstTypeAnnotationText(next);
        if (typeText) return typeText;
        return null;
      }
      return null;
    }
  }
  return null;
}

/**
 * Recursively search `node` for the first `type_annotation` child and
 * return the text of its inner `type_identifier`, or null. Handles
 * both `public_field_definition` and its variants.
 */
function findFirstTypeAnnotationText(node: Parser.SyntaxNode): string | null {
  if (node.type === 'type_annotation') {
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (!child) continue;
      if (child.type === 'type_identifier') return child.text;
    }
    return null;
  }
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (!child) continue;
    const found = findFirstTypeAnnotationText(child);
    if (found) return found;
  }
  return null;
}

// Static initialisers and TypeScript namespaces contain even var declarations.
// The name of a class expression is local to the class.
const FUNCTION_SCOPE =
  /^(?:function_declaration|function_expression|generator_function_declaration|generator_function|method_definition|arrow_function|class_static_block|internal_module)$/;
const BLOCK_SCOPE =
  /^(?:statement_block|for_in_statement|for_statement|catch_clause|switch_body|class)$/;

function bindingOwner(node: Parser.SyntaxNode): Parser.SyntaxNode {
  let scope = node.parent ?? node;
  while (scope.type.endsWith('_pattern') && scope.parent) scope = scope.parent;
  return scope;
}

function bindingScope(owner: Parser.SyntaxNode): Parser.SyntaxNode {
  let scope = owner;
  const hoisted =
    (scope.type === 'variable_declarator' && scope.parent?.type === 'variable_declaration') ||
    (scope.type === 'for_in_statement' && scope.childForFieldName('kind')?.type === 'var');
  if (scope.type === 'function_declaration' || scope.type === 'generator_function_declaration') {
    scope = scope.parent ?? scope;
  }
  while (
    scope.parent &&
    !FUNCTION_SCOPE.test(scope.type) &&
    (hoisted || !BLOCK_SCOPE.test(scope.type))
  ) {
    scope = scope.parent;
  }
  return scope;
}

function bindsName(node: Parser.SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent || parent.type === 'type_parameter' || !DECLARATION_RE.test(parent.type))
    return false;
  if (parent.type === 'import_specifier') {
    return (parent.childForFieldName('alias') ?? parent.childForFieldName('name'))?.id === node.id;
  }
  if (parent.type === 'pair_pattern') return parent.childForFieldName('value')?.id === node.id;
  return !['value', 'right', 'body'].some(
    (field) => parent.childForFieldName(field)?.id === node.id,
  );
}

type ModuleBinding = { path: string; credentials: boolean };
type ModuleScopes = Map<number, ModuleBinding | null>;

function nearestBinding(node: Parser.SyntaxNode, scopes: ModuleScopes) {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (scopes.has(scope.id)) return scope.id;
  }
  return undefined;
}

function isAssignment(owner: Parser.SyntaxNode): boolean {
  return (
    owner.type === 'assignment_expression' ||
    owner.type === 'augmented_assignment_expression' ||
    (owner.type === 'for_in_statement' && !owner.childForFieldName('kind'))
  );
}

function recordShadows(
  bundle: NodeGrpcPatternBundle,
  tree: Parser.Tree,
  bindings: ReadonlyMap<string, ModuleScopes>,
  moduleNodes: ReadonlySet<number>,
) {
  const writes: { node: Parser.SyntaxNode; scopes: ModuleScopes }[] = [];
  for (const { captures } of runCompiledPatterns(bundle.names, tree)) {
    const node = captures.name;
    if (!node || moduleNodes.has(node.id) || !bindsName(node)) continue;
    const scopes = bindings.get(decodeIdentifierEscapes(node.text));
    if (!scopes) continue;
    const owner = bindingOwner(node);
    if (isAssignment(owner)) writes.push({ node, scopes });
    else scopes.set(bindingScope(owner).id, null);
  }
  // A write changes the nearest existing binding. Collect all declarations first,
  // including hoisted locals that appear later in source order.
  for (const { node, scopes } of writes) {
    const id = nearestBinding(node, scopes);
    if (id !== undefined) scopes.set(id, null);
  }
}

// Resolve each receiver at its use site. Only a declaration in an enclosing
// lexical scope can hide an imported module. Conflicting bindings are unknown.
function moduleSources(bundle: NodeGrpcPatternBundle, tree: Parser.Tree) {
  const bindings = new Map<string, ModuleScopes>();
  const moduleNodes = new Set<number>();
  for (const { captures } of runCompiledPatterns(bundle.modules, tree)) {
    const { credential, source } = captures;
    const name =
      captures.credentialAlias ??
      credential?.parent?.childForFieldName('alias') ??
      credential ??
      captures.name;
    if (!name || !source) continue;
    const key = decodeIdentifierEscapes(name.text);
    const scopes: ModuleScopes = bindings.get(key) ?? new Map();
    const id = bindingScope(bindingOwner(name)).id;
    const path = staticString(source);
    const prior = scopes.get(id);
    const credentials = !!credential;
    const conflict = scopes.has(id) && (prior?.path !== path || prior?.credentials !== credentials);
    scopes.set(id, path && !conflict ? { path, credentials } : null);
    bindings.set(key, scopes);
    moduleNodes.add(name.id);
  }
  if (bindings.size) recordShadows(bundle, tree, bindings, moduleNodes);
  return (receiver: Parser.SyntaxNode): ModuleBinding | null => {
    const scopes = bindings.get(decodeIdentifierEscapes(receiver.text));
    if (!scopes) return null;
    const id = nearestBinding(receiver, scopes);
    return id === undefined ? null : (scopes.get(id) ?? null);
  };
}

function hasChannelCredentials(
  args: Parser.SyntaxNode | undefined,
  resolve: ReturnType<typeof moduleSources>,
): boolean {
  const channel = args?.namedChildren.filter((arg) => arg.type !== 'comment')[1];
  if (channel?.type !== 'call_expression') return false;
  const fn = channel.childForFieldName('function');
  if (!GRPC_CREDENTIALS_RE.test(fn?.childForFieldName('property')?.text ?? '')) return false;
  const receiver = fn?.childForFieldName('object');
  if (!receiver) return false;
  const named = receiver.type === 'identifier';
  if (!named && receiver.childForFieldName('property')?.text !== 'credentials') return false;
  const owner = named ? receiver : receiver.childForFieldName('object');
  const binding = owner && resolve(owner);
  return binding?.credentials === named && ['@grpc/grpc-js', 'grpc'].includes(binding.path);
}

function scanBundle(bundle: NodeGrpcPatternBundle, tree: Parser.Tree): GrpcDetection[] {
  const out: GrpcDetection[] = [];

  // ─── Provider: @GrpcMethod, @GrpcStreamMethod, @GrpcStreamCall ────
  for (const match of runCompiledPatterns(bundle.grpcMethod, tree)) {
    const { decorator, args } = match.captures;
    if (!decorator || !args) continue;
    const names = resolveGrpcMethodNames(decorator, args);
    if (!names) continue;
    const { service: svc, method: mth } = names;
    out.push({
      role: 'provider',
      serviceName: svc,
      symbolName: names.symbol,
      source: 'ts_grpc_method',
      methodName: mth,
      // @GrpcMethod hard-coded confidence 0.8 in the original code
      // regardless of whether the proto map has a match.
      confidenceWithProto: 0.8,
      confidenceWithoutProto: 0.8,
    });
  }

  // ─── Consumer: @GrpcClient() field with XxxServiceClient type ────
  for (const match of runCompiledPatterns(bundle.grpcClient, tree)) {
    const decoratorNode = match.captures.grpc_client_decorator;
    if (!decoratorNode) continue;
    const typeText = resolveGrpcClientFieldType(decoratorNode);
    if (!typeText) continue;
    const svcMatch = SERVICE_CLIENT_RE.exec(typeText);
    if (!svcMatch) continue;
    const serviceName = svcMatch[1];
    out.push({
      role: 'consumer',
      serviceName,
      symbolName: `${serviceName}Client`,
      source: 'ts_grpc_client_decorator',
      confidenceWithProto: 0.75,
      confidenceWithoutProto: 0.55,
    });
  }

  // ─── Consumer: client.getService<X>('Service') ───────────────────
  for (const match of runCompiledPatterns(bundle.getService, tree)) {
    const svcNode = match.captures.service;
    if (!svcNode) continue;
    const svc = unquoteLiteral(svcNode.text);
    if (!svc) continue;
    out.push({
      role: 'consumer',
      serviceName: svc,
      symbolName: `${svc}Client`,
      source: 'ts_client_grpc_get_service',
      confidenceWithProto: 0.75,
      confidenceWithoutProto: 0.55,
    });
  }

  // ─── Consumer: new XxxServiceClient(...), new services.XxxServiceClient(...) ──
  const qualifiedCtors = runCompiledPatterns(bundle.newQualifiedCtor, tree);
  const resolveModule = qualifiedCtors.some(({ captures }) =>
    SERVICE_CLIENT_RE.test(captures.ctor?.text),
  )
    ? moduleSources(bundle, tree)
    : undefined;
  const isGeneratedClient = ({ captures }: (typeof qualifiedCtors)[number]) => {
    if (!captures.object || !SERVICE_CLIENT_RE.test(captures.ctor?.text)) return false;
    if (!resolveModule) return false;
    const source = resolveModule(captures.object);
    return (
      !!source &&
      !source.credentials &&
      (/grpc/i.test(source.path) || hasChannelCredentials(captures.args, resolveModule))
    );
  };
  for (const match of [
    ...runCompiledPatterns(bundle.newSimpleCtor, tree),
    ...qualifiedCtors.filter(isGeneratedClient),
  ]) {
    const ctorNode = match.captures.ctor;
    if (!ctorNode) continue;
    const svcMatch = SERVICE_CLIENT_RE.exec(ctorNode.text);
    if (!svcMatch) continue;
    const serviceName = svcMatch[1];
    out.push({
      role: 'consumer',
      serviceName,
      symbolName: `${serviceName}Client`,
      source: 'ts_generated_client',
      confidenceWithProto: 0.75,
      confidenceWithoutProto: 0.55,
    });
  }

  // ─── Consumer: loadPackageDefinition dynamic proto loader ────────
  // Only emit when the file uses loadPackageDefinition, otherwise a
  // generic `new foo.bar.Something()` in unrelated code would falsely
  // register as a gRPC consumer. Check structurally via a dedicated
  // query — avoids materializing `tree.rootNode.text` for the whole
  // file (expensive on large files).
  const usesLoadPackage = runCompiledPatterns(bundle.loadPackageDefinition, tree).length > 0;
  if (usesLoadPackage) {
    for (const match of qualifiedCtors) {
      const ctorNode = match.captures.ctor;
      if (!ctorNode) continue;
      if (!CAPITALIZED_SERVICE_RE.test(ctorNode.text)) continue;
      if (isGeneratedClient(match)) continue; // see above
      out.push({
        role: 'consumer',
        serviceName: ctorNode.text,
        symbolName: `${ctorNode.text}Client`,
        source: 'ts_load_package_definition',
        confidenceWithProto: 0.75,
        confidenceWithoutProto: 0.55,
      });
    }
  }

  return out;
}

export const JAVASCRIPT_GRPC_PLUGIN: GrpcLanguagePlugin = {
  name: 'javascript-grpc',
  language: JavaScript,
  scan: (tree) => scanBundle(JAVASCRIPT_BUNDLE, tree),
};

export const TYPESCRIPT_GRPC_PLUGIN: GrpcLanguagePlugin = {
  name: 'typescript-grpc',
  language: TypeScript.typescript,
  scan: (tree) => scanBundle(TYPESCRIPT_BUNDLE, tree),
};

export const TSX_GRPC_PLUGIN: GrpcLanguagePlugin = {
  name: 'tsx-grpc',
  language: TypeScript.tsx,
  scan: (tree) => scanBundle(TSX_BUNDLE, tree),
};
