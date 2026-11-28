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
  declarationEnd: number;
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
        (field_declaration
          type: (_) @type
          declarator: (variable_declarator
            name: (identifier) @var))
      `,
    },
    {
      meta: {},
      query: `
        (local_variable_declaration
          type: (_) @type
          declarator: (variable_declarator
            name: (identifier) @var))
      `,
    },
    {
      meta: {},
      query: `
        (formal_parameter
          type: (_) @type
          name: (identifier) @var)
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
  const qualifiers = annotationName.split(/\s*\.\s*/);
  const annotationSimpleName = qualifiers.pop() ?? '';
  const isThriftClient =
    /Thrift(?:Rpc)?Client$/.test(annotationSimpleName) ||
    (annotationSimpleName.endsWith('RpcClient') && qualifiers.includes('thrift'));
  const isNegating = /^(?:Not|Non|Disable|Skip|Ignore)(?=[A-Z_])/.test(annotationSimpleName);
  if (!isThriftClient || isNegating) {
    return null;
  }

  // Prefer stripping the interface prefix when it precedes a service name.
  const last = typeText.split('.').filter(Boolean).at(-1) ?? '';
  const clientMatch =
    last.match(/^I([A-Z][A-Za-z0-9]*)Client$/) ?? last.match(/^([A-Z][A-Za-z0-9]*)Client$/);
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

function bindingScope(
  declaration: Parser.SyntaxNode,
  nameEnd: number,
): {
  scope: Parser.SyntaxNode;
  declarationEnd: number;
} | null {
  if (declaration.type === 'field_declaration') {
    const body = nearestAncestor(declaration, JAVA_TYPE_BODIES);
    return body ? { scope: body, declarationEnd: 0 } : null;
  }

  if (declaration.type === 'formal_parameter') {
    const callable = nearestAncestor(
      declaration,
      new Set(['method_declaration', 'constructor_declaration', 'lambda_expression']),
    );
    if (!callable) return null;
    return { scope: callable, declarationEnd: 0 };
  }

  const block = nearestAncestor(
    declaration,
    new Set(['block', 'constructor_body', 'for_statement', 'switch_block']),
  );
  if (!block) return null;
  return { scope: block, declarationEnd: nameEnd };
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

function collectVariableBindings(tree: Parser.Tree): ReadonlyMap<string, VariableBinding[]> {
  const imports = new Map<string, string>();
  for (const node of tree.rootNode.namedChildren) {
    if (node.type !== 'import_declaration') continue;
    const [name, wildcard] = node.namedChildren.filter((child) => !child.isExtra);
    if (wildcard || name?.type !== 'scoped_identifier') continue;
    const qualifiedName = name.text;
    const simpleName = qualifiedName.split(/\s*\.\s*/).at(-1) ?? qualifiedName;
    imports.set(simpleName, qualifiedName);
  }

  const bindings = new Map<string, VariableBinding[]>();
  for (const match of runCompiledPatterns(VARIABLE_PATTERNS, tree)) {
    const typeNode = match.captures.type;
    const varNode = match.captures.var;
    const declaration = typeNode?.parent;
    if (!declaration || !varNode) continue;
    const scope = bindingScope(declaration, varNode.endIndex);
    if (!scope) continue;
    // Keep unrecognized declarations so they can shadow an outer client.
    const service =
      serviceFromType(typeNode.text) ??
      (declaration.type === 'field_declaration'
        ? serviceFromFieldAnnotations(declaration, typeNode.text, imports)
        : null);
    const name = varNode.text;
    const binding = { ...scope, service };
    const existing = bindings.get(name);
    if (existing) existing.push(binding);
    else bindings.set(name, [binding]);
  }
  return bindings;
}

function resolveServiceForReceiver(
  bindings: VariableBinding[],
  callNode: Parser.SyntaxNode,
  explicitThis: boolean,
): ServiceTypeMatch | null {
  const callStart = callNode.startIndex;
  const receiverBody = explicitThis ? nearestAncestor(callNode, JAVA_TYPE_BODIES) : null;
  const candidates = bindings.filter(
    (binding) =>
      (!explicitThis || binding.scope.id === receiverBody?.id) &&
      binding.scope.startIndex <= callStart &&
      callStart < binding.scope.endIndex &&
      binding.declarationEnd <= callStart,
  );
  candidates.sort((a, b) => {
    const aSize = a.scope.endIndex - a.scope.startIndex;
    const bSize = b.scope.endIndex - b.scope.startIndex;
    return aSize - bSize || b.declarationEnd - a.declarationEnd;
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
