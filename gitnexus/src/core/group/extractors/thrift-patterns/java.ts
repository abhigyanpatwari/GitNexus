import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import {
  compilePatterns,
  runCompiledPatterns,
  type LanguagePatterns,
} from '../tree-sitter-scanner.js';
import {
  innermostSpan,
  javaTypeBodies,
  javaVariables,
  type SourceSpan,
} from '../../../ingestion/languages/java/variable-scopes.js';
import type { ThriftDetection, ThriftLanguagePlugin } from './types.js';

const GENERATED_MEMBER_TYPES = new Set(['Iface', 'Client']);
const SERVICE_TYPE_RE = /^[A-Z][A-Za-z0-9]*(?:Service|Management)$/;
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

interface VariableBinding extends SourceSpan {
  service: ServiceTypeMatch | null;
}

interface ServiceTypeMatch {
  serviceName: string;
  usesGeneratedServiceMember: boolean;
}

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
          arguments: (argument_list) @arguments) @call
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
          arguments: (argument_list) @arguments) @call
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

/** Resolves a receiver name at a call to the service its declared type names, if any. */
function createServiceLookup(tree: Parser.Tree) {
  const imports = collectExplicitImports(tree);
  const bindings = new Map<string, VariableBinding[]>();
  for (const { name, type, declaration, spans } of javaVariables(tree.rootNode)) {
    // Keep unrecognized declarations so they can shadow an outer client.
    const typeText = type?.text ?? '';
    const service =
      serviceFromType(typeText) ??
      (declaration.type === 'field_declaration'
        ? serviceFromFieldAnnotations(declaration, typeText, imports)
        : null);
    const named = bindings.get(name) ?? [];
    bindings.set(name, named);
    for (const span of spans) named.push({ ...span, service });
  }
  const fields = new Map(
    [...bindings].flatMap(([name, named]) =>
      named.map((binding) => [`${binding.start}:${name}`, binding] as const),
    ),
  );
  const visible = new Map([...bindings].map(([name, named]) => [name, innermostSpan(named)]));
  const typeBodyAt = innermostSpan(javaTypeBodies(tree.rootNode));
  return (name: string, position: number, explicitThis: boolean) =>
    explicitThis
      ? fields.get(`${typeBodyAt(position)?.start}:${name}`)?.service
      : visible.get(name)?.(position)?.service;
}

export const JAVA_THRIFT_PLUGIN: ThriftLanguagePlugin = {
  name: 'java-thrift',
  language: Java,
  scan(tree) {
    const out: ThriftDetection[] = [];
    const serviceOf = createServiceLookup(tree);

    for (const match of runCompiledPatterns(CALL_PATTERNS, tree)) {
      const receiver = match.captures.receiver?.text;
      const methodName = match.captures.method?.text;
      const callNode = match.captures.call;
      if (!receiver || !methodName || !callNode) continue;
      const service = serviceOf(receiver, callNode.startIndex, !!match.captures.this_receiver);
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
