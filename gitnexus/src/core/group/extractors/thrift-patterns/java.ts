import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import {
  compilePatterns,
  runCompiledPatterns,
  type LanguagePatterns,
} from '../tree-sitter-scanner.js';
import type { ThriftDetection, ThriftLanguagePlugin } from './types.js';

const GENERATED_MEMBER_TYPES = new Set(['Iface', 'Client']);
const SERVICE_TYPE_RE = /^[A-Z][A-Za-z0-9]*(?:Service|Management)$/;
const JAVA_TYPE_BODIES = new Set([
  'class_body',
  'enum_body',
  'interface_body',
  'annotation_type_body',
]);
const LOCAL_VARIABLE_SCOPES = new Set([
  'block',
  'constructor_body',
  'for_statement',
  'switch_block',
]);
const JUMP_STATEMENTS = new Set([
  'return_statement',
  'throw_statement',
  'break_statement',
  'continue_statement',
]);
const OBJECT_METHOD_ARITIES = new Map([
  ['clone', [0]],
  ['equals', [1]],
  ['finalize', [0]],
  ['getClass', [0]],
  ['hashCode', [0]],
  ['notify', [0]],
  ['notifyAll', [0]],
  ['toString', [0]],
  ['wait', [0, 1, 2]],
]);

interface VariableBinding {
  service: ServiceTypeMatch | null;
  scope: Parser.SyntaxNode;
  visibleFrom: number;
}

interface ServiceTypeMatch {
  serviceName: string;
  usesGeneratedServiceMember: boolean;
}

const VARIABLE_PATTERNS = compilePatterns({
  name: 'java-thrift-variables',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        [
          (field_declaration
            type: (_) @type
            declarator: (variable_declarator name: (identifier) @var))
          (local_variable_declaration
            type: (_) @type
            declarator: (variable_declarator name: (identifier) @var))
          (formal_parameter type: (_) @type name: (identifier) @var)
          (spread_parameter (variable_declarator name: (identifier) @var))
          (enhanced_for_statement type: (_) @type name: (identifier) @var)
          (try_with_resources_statement
            resources: (resource_specification
              (resource type: (_) @type name: (identifier) @var)))
          (catch_clause (catch_formal_parameter name: (identifier) @var))
          (lambda_expression parameters: [
            (identifier) @var
            (inferred_parameters (identifier) @var)
          ])
          (instanceof_expression right: (_) @type name: (identifier) @var)
          (switch_rule
            (switch_label
              (pattern
                (type_pattern (_) @type (identifier) @var))))
        ] @declaration
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

const CALL_PATTERNS = compilePatterns({
  name: 'java-thrift-method-calls',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        (method_invocation
          object: (identifier) @receiver
          name: (identifier) @method
          arguments: (argument_list) @arguments)
      `,
    },
    {
      meta: {},
      query: `
        (method_invocation
          object: (field_access
            object: (this) @this_receiver
            field: (identifier) @receiver)
          name: (identifier) @method
          arguments: (argument_list) @arguments)
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

const PROVIDER_PATTERNS = compilePatterns({
  name: 'java-thrift-providers',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        (class_declaration
          name: (identifier) @class_name
          (super_interfaces
            (type_list
              (_) @type))
          body: (class_body) @body) @class
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

function serviceFromType(typeText: string): ServiceTypeMatch | null {
  const segments = typeText.split('.').filter((segment) => segment.length > 0);
  const last = segments.at(-1);
  const service = segments.at(-2);
  if (last && service && GENERATED_MEMBER_TYPES.has(last)) {
    return { serviceName: service, usesGeneratedServiceMember: true };
  }
  return last && SERVICE_TYPE_RE.test(last)
    ? { serviceName: last, usesGeneratedServiceMember: false }
    : null;
}

export function serviceFromAnnotatedClient(
  typeText: string,
  annotationName: string,
): ServiceTypeMatch | null {
  // Trim whitespace next to dots while preserving the annotation's outer whitespace.
  const qualifiers = annotationName.split('.').map((segment, index, segments) => {
    const startTrimmed = index === 0 ? segment : segment.trimStart();
    return index === segments.length - 1 ? startTrimmed : startTrimmed.trimEnd();
  });
  const annotationSimpleName = qualifiers.pop() ?? '';
  const isThriftClient =
    /Thrift(?:Rpc)?Client$/.test(annotationSimpleName) ||
    (annotationSimpleName.endsWith('RpcClient') && qualifiers.includes('thrift'));
  const isNegating = /^(?:Not|Non|Disabled?|Skip(?:ped)?|Ignored?)(?=[A-Z_])/.test(
    annotationSimpleName,
  );
  if (!isThriftClient || isNegating) {
    return null;
  }

  const segments = typeText.split('.');
  let last = segments.pop();
  while (last === '') last = segments.pop();
  if (!last) return null;

  // Prefer stripping the interface prefix when it precedes a service name.
  const clientMatch =
    /^I([A-Z][A-Za-z0-9]*)Client$/.exec(last) ?? /^([A-Z][A-Za-z0-9]*)Client$/.exec(last);
  return clientMatch ? { serviceName: clientMatch[1], usesGeneratedServiceMember: true } : null;
}

function methodNamesInClassBody(body: Parser.SyntaxNode): string[] {
  const names: string[] = [];
  for (let i = 0; i < body.namedChildCount; i++) {
    const child = body.namedChild(i);
    if (!child || child.type !== 'method_declaration') continue;
    const name = child.childForFieldName('name');
    if (name?.text) names.push(name.text);
  }
  return names;
}

function nearestAncestor(node: Parser.SyntaxNode, types: Set<string>): Parser.SyntaxNode | null {
  let current: Parser.SyntaxNode | null = node;
  while (current) {
    if (types.has(current.type)) return current;
    current = current.parent;
  }
  return null;
}

function cannotCompleteNormally(statement: Parser.SyntaxNode): boolean {
  const last =
    statement.type === 'block'
      ? [...statement.namedChildren].reverse().find((child) => !child.isExtra)
      : statement;
  return last !== undefined && JUMP_STATEMENTS.has(last.type);
}

interface BindingScope {
  scope: Parser.SyntaxNode;
  visibleFrom: number;
}

/** The parts of a statement or conditional expression that run only when its condition is `matched`. */
function conditionScopes(
  parent: Parser.SyntaxNode,
  condition: Parser.SyntaxNode,
  matched: boolean,
): BindingScope[] {
  if (parent.type === 'do_statement') return [];
  if (parent.childForFieldName('condition')?.id !== condition.id) return [];
  const scopes: BindingScope[] = [];
  for (const field of matched ? ['consequence', 'body', 'update'] : ['alternative']) {
    const scope = parent.childForFieldName(field);
    if (scope) scopes.push({ scope, visibleFrom: scope.startIndex });
  }
  const consequence = parent.childForFieldName('consequence');
  // `if (!(o instanceof T name)) return;` binds the name after the guard.
  if (
    !matched &&
    !scopes.length &&
    parent.parent &&
    consequence &&
    cannotCompleteNormally(consequence)
  )
    scopes.push({ scope: parent.parent, visibleFrom: parent.endIndex });
  return scopes;
}

/** Where `o instanceof T name` binds the name: code reached only when it matched (JLS 6.3.1). */
function patternScopes(pattern: Parser.SyntaxNode): BindingScope[] {
  let matched = true; // the value of `node` when the pattern matched
  let node = pattern;
  for (let { parent } = node; parent; { parent } = node) {
    const operator = parent.childForFieldName('operator')?.text;
    if (operator === '!') matched = !matched;
    else if (operator !== (matched ? '&&' : '||') && parent.type !== 'parenthesized_expression')
      return [
        { scope: node, visibleFrom: pattern.endIndex },
        ...conditionScopes(parent, node, matched),
      ];
    node = parent;
  }
  return [];
}

function bindingScopes(declaration: Parser.SyntaxNode, nameEnd: number): BindingScope[] {
  const parent = declaration.parent;
  const owner = parent?.type === 'formal_parameters' ? parent.parent : declaration;
  let scope: Parser.SyntaxNode | null | undefined;
  switch (declaration.type) {
    case 'field_declaration':
      scope = nearestAncestor(declaration, JAVA_TYPE_BODIES);
      break;
    case 'local_variable_declaration':
      scope = nearestAncestor(declaration, LOCAL_VARIABLE_SCOPES);
      break;
    case 'instanceof_expression':
      return patternScopes(declaration);
    case 'switch_rule':
      scope = declaration;
      break;
    default:
      // This also selects the record class body for its component fields.
      scope = owner?.childForFieldName('body');
      break;
  }
  if (!scope) return [];
  // Resources are visible in later resource initializers, but never in catch or finally.
  const visibleFrom =
    declaration.type === 'local_variable_declaration' ||
    declaration.type === 'try_with_resources_statement'
      ? nameEnd
      : scope.startIndex;
  return [{ scope, visibleFrom }];
}

function serviceFromFieldAnnotations(
  declaration: Parser.SyntaxNode,
  typeText: string,
  imports: ReadonlyMap<string, string>,
): ServiceTypeMatch | null {
  const modifiers = declaration.namedChildren.find((node) => node.type === 'modifiers');
  for (const modifier of modifiers?.namedChildren ?? []) {
    if (modifier.type !== 'marker_annotation' && modifier.type !== 'annotation') continue;
    const name = modifier.childForFieldName('name')?.text;
    if (!name) continue;
    const service = serviceFromAnnotatedClient(typeText, imports.get(name) ?? name);
    if (service) return service;
  }
  return null;
}

function simpleImportName(qualifiedName: string): string {
  const lastDot = qualifiedName.lastIndexOf('.');
  return lastDot === -1 ? qualifiedName : qualifiedName.slice(lastDot + 1).trimStart();
}

function collectExplicitImports(tree: Parser.Tree): ReadonlyMap<string, string> {
  const imports = new Map<string, string>();
  for (const node of tree.rootNode.namedChildren) {
    if (node.type !== 'import_declaration') continue;
    const [name, wildcard] = node.namedChildren.filter((child) => !child.isExtra);
    if (wildcard || name?.type !== 'scoped_identifier') continue;
    const qualifiedName = name.text;
    imports.set(simpleImportName(qualifiedName), qualifiedName);
  }
  return imports;
}

/** One name's bindings by scope node, so a call reads only the scopes around it. */
type ScopeBindings = Map<number, VariableBinding[]>;

function collectVariableBindings(tree: Parser.Tree): ReadonlyMap<string, ScopeBindings> {
  const imports = collectExplicitImports(tree);
  const bindings = new Map<string, ScopeBindings>();
  for (const match of runCompiledPatterns(VARIABLE_PATTERNS, tree)) {
    const { declaration, type: typeNode, var: varNode } = match.captures;
    if (!declaration || !varNode) continue;
    const visible = bindingScopes(declaration, varNode.endIndex);
    if (!visible.length) continue;
    // Keep unrecognized declarations so they can shadow an outer client.
    const typeText = typeNode?.text ?? '';
    const service =
      serviceFromType(typeText) ??
      (declaration.type === 'field_declaration'
        ? serviceFromFieldAnnotations(declaration, typeText, imports)
        : null);
    const name = varNode.text;
    const scopes: ScopeBindings = bindings.get(name) ?? new Map();
    bindings.set(name, scopes);
    for (const { scope, visibleFrom } of visible) {
      // A resource also shadows its name in later resources, which precede the body.
      const { id } = declaration.type === 'try_with_resources_statement' ? declaration : scope;
      const existing = scopes.get(id);
      const binding = { scope, visibleFrom, service };
      if (existing) existing.push(binding);
      else scopes.set(id, [binding]);
    }
  }
  return bindings;
}

function resolveServiceForReceiver(
  bindings: ScopeBindings,
  callNode: Parser.SyntaxNode,
  explicitThis: boolean,
): ServiceTypeMatch | null {
  const callStart = callNode.startIndex;
  const candidates: VariableBinding[] = [];
  let scope = explicitThis ? nearestAncestor(callNode, JAVA_TYPE_BODIES) : callNode;
  while (scope) {
    for (const binding of bindings.get(scope.id) ?? []) {
      if (binding.visibleFrom <= callStart && callStart < binding.scope.endIndex)
        candidates.push(binding);
    }
    scope = explicitThis ? null : scope.parent;
  }
  candidates.sort((a, b) => {
    const aSize = a.scope.endIndex - a.visibleFrom;
    const bSize = b.scope.endIndex - b.visibleFrom;
    return aSize - bSize || b.visibleFrom - a.visibleFrom;
  });
  return candidates[0]?.service ?? null;
}

export const JAVA_THRIFT_PLUGIN: ThriftLanguagePlugin = {
  name: 'java-thrift',
  language: Java,
  scan(tree) {
    const out: ThriftDetection[] = [];
    const bindings = collectVariableBindings(tree);

    for (const match of runCompiledPatterns(CALL_PATTERNS, tree)) {
      const receiver = match.captures.receiver?.text;
      const methodName = match.captures.method?.text;
      const callNode = match.captures.method?.parent;
      if (!receiver || !methodName || !callNode) continue;
      const candidates = bindings.get(receiver);
      if (!candidates) continue;
      const service = resolveServiceForReceiver(
        candidates,
        callNode,
        !!match.captures.this_receiver,
      );
      if (!service) continue;
      const isObjectMethod = OBJECT_METHOD_ARITIES.get(methodName)?.includes(
        match.captures.arguments.namedChildren.filter((node) => !node.isExtra).length,
      );
      out.push({
        role: 'consumer',
        serviceName: service.serviceName,
        methodName,
        symbolName: `${receiver}.${methodName}`,
        source: 'java_thrift_consumer',
        confidenceWithIdl: 0.75,
        confidenceWithoutIdl: isObjectMethod ? 0 : 0.45,
        usesGeneratedServiceMember: service.usesGeneratedServiceMember,
      });
    }

    const emittedProviders = new Set<string>();
    for (const match of runCompiledPatterns(PROVIDER_PATTERNS, tree)) {
      const typeNode = match.captures.type;
      const bodyNode = match.captures.body;
      if (!typeNode || !bodyNode) continue;
      const service = serviceFromType(typeNode.text);
      if (!service) continue;

      for (const methodName of methodNamesInClassBody(bodyNode)) {
        const key = `${service.serviceName}.${methodName}`;
        if (emittedProviders.has(key)) continue;
        emittedProviders.add(key);
        out.push({
          role: 'provider',
          serviceName: service.serviceName,
          methodName,
          symbolName: `${service.serviceName}.${methodName}`,
          source: 'java_thrift_provider',
          confidenceWithIdl: 0.8,
          confidenceWithoutIdl: 0,
        });
      }
    }

    return out;
  },
};
