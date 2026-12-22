import Parser from 'tree-sitter';
import { platformPackageHasType } from './platform-packages.js';

type Node = Parser.SyntaxNode;

export interface JavaMethod {
  name: string;
  /** Zero-based source coordinate, matching persisted graph symbols. */
  line: number;
  parameters: string[];
}

export interface DubboServiceKey {
  service: string;
  group: string;
  version: string;
}

export interface DubboSite extends DubboServiceKey {
  filePath: string;
  name: string;
  line: number;
  /** Empty for a service/type anchor. */
  method: string;
  parameters: string[];
  role: 'provider' | 'consumer';
}

export interface JavaFile {
  filePath: string;
  packageName: string;
  imports: Map<string, string>;
  wildcards: string[];
  types: JavaType[];
}

interface Reference extends DubboServiceKey {
  field: string;
  fieldType: string;
}

interface UnsupportedMethod {
  name: string;
  /** Minimum argument count; exact unless variadic. */
  arity: number;
  variadic: boolean;
}

export interface JavaType {
  name: string;
  line: number;
  isInterface: boolean;
  supers: string[];
  methods: JavaMethod[];
  unsupportedMethods: UnsupportedMethod[];
  provider?: DubboServiceKey;
  references: Reference[];
  calls: { field: string; method: string; arity: number; caller: string; line: number }[];
}

const ANNOTATIONS = new Map([
  ['org.apache.dubbo.config.annotation.DubboReference', 'consumer'],
  ['org.apache.dubbo.config.annotation.Reference', 'consumer'],
  ['com.alibaba.dubbo.config.annotation.Reference', 'consumer'],
  ['org.apache.dubbo.config.annotation.DubboService', 'provider'],
  ['org.apache.dubbo.config.annotation.Service', 'provider'],
  ['com.alibaba.dubbo.config.annotation.Service', 'provider'],
]);
const PRIMITIVE = /^(?:boolean|byte|char|short|int|long|float|double|void)$/;

/** Iterative traversal, stopping at nested types (which have a different field scope). */
function descendants(root: Node): Node[] {
  const out: Node[] = [];
  const stack = [...root.namedChildren].reverse();
  while (stack.length) {
    const node = stack.pop();
    if (!node) break;
    if (['class_declaration', 'interface_declaration', 'class_body'].includes(node.type)) continue;
    out.push(node);
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push(child);
    }
  }
  return out;
}

function field(node: Node, name: string): string {
  return node.childForFieldName(name)?.text ?? '';
}

type BindReference = (scope: Node | null, name: string, start: number) => void;

function parameterName(param: Node): string {
  if (param.type === 'identifier') return param.text;
  return (
    field(param, 'name') ||
    field(param.namedChildren.find((n) => n.type === 'variable_declarator') ?? param, 'name')
  );
}

function bindParameters(params: Node | null, scope: Node | null, bind: BindReference): void {
  if (!params || !scope) return;
  const entries = params.type === 'identifier' ? [params] : params.namedChildren;
  for (const param of entries) bind(scope, parameterName(param), scope.startIndex);
}

function bindLocalDeclaration(node: Node, bind: BindReference): void {
  const parent = node.parent;
  const scope = parent?.type === 'switch_block_statement_group' ? parent.parent : parent;
  if (!scope || !['block', 'for_statement', 'switch_block'].includes(scope.type)) return;
  for (const decl of node.namedChildren.filter((n) => n.type === 'variable_declarator'))
    bind(scope, field(decl, 'name'), decl.startIndex);
}

function bindResources(node: Node, bind: BindReference): void {
  const body = node.parent?.childForFieldName('body');
  for (const resource of node.namedChildren) {
    bind(node, field(resource, 'name'), resource.startIndex);
    if (body) bind(body, field(resource, 'name'), body.startIndex);
  }
}

/** Index lexical bindings once per executable member, retaining declaration positions. */
function referenceBindings(member: Node, nodes: Node[]): Map<number, Map<string, number>> {
  const scopes = new Map<number, Map<string, number>>();
  const bind: BindReference = (scope, name, start) => {
    if (!scope || !name) return;
    const names = scopes.get(scope.id) ?? new Map<string, number>();
    names.set(name, Math.min(names.get(name) ?? start, start));
    scopes.set(scope.id, names);
  };
  bindParameters(member.childForFieldName('parameters'), member, bind);
  for (const node of nodes) {
    switch (node.type) {
      case 'local_variable_declaration':
        bindLocalDeclaration(node, bind);
        break;
      case 'lambda_expression':
        bindParameters(node.childForFieldName('parameters'), node.childForFieldName('body'), bind);
        break;
      case 'catch_clause': {
        const param = node.namedChildren.find((n) => n.type === 'catch_formal_parameter');
        const body = node.childForFieldName('body');
        if (param && body) bind(body, field(param, 'name'), body.startIndex);
        break;
      }
      case 'enhanced_for_statement': {
        const body = node.childForFieldName('body');
        if (body) bind(body, field(node, 'name'), body.startIndex);
        break;
      }
      case 'resource_specification':
        bindResources(node, bind);
        break;
    }
  }
  return scopes;
}

function referenceIsShadowed(
  call: Node,
  name: string,
  scopes: Map<number, Map<string, number>>,
): boolean {
  for (let scope: Node | null = call; scope; scope = scope.parent) {
    const start = scopes.get(scope.id)?.get(name);
    if (start !== undefined && start <= call.startIndex) return true;
  }
  return false;
}

function literal(node: Node | undefined): string | null {
  if (node?.type !== 'string_literal') return null;
  try {
    // Consume whole escapes so a doubled backslash stays literal.
    const jsonLiteral = node.text.replace(
      /\\(?:([0-3][0-7]{0,2}|[4-7][0-7]?)|.)/g,
      (escape, octal?: string) => {
        if (escape === String.raw`\'`) return "'";
        if (escape === String.raw`\s`) return ' ';
        if (octal === undefined) return escape;
        return String.raw`\u${Number.parseInt(octal, 8).toString(16).padStart(4, '0')}`;
      },
    );
    const value: unknown = JSON.parse(jsonLiteral);
    return typeof value === 'string' && value !== '*' && !value.includes('${') ? value : null;
  } catch {
    return null;
  }
}

function annotation(node: Node, file: JavaFile, role: string): Map<string, Node> | null {
  const modifiers = node.namedChildren.find((n) => n.type === 'modifiers');
  for (const ann of modifiers?.namedChildren ?? []) {
    if (ann.type !== 'annotation' && ann.type !== 'marker_annotation') continue;
    const name = field(ann, 'name');
    // Require a real import or FQN; @Service alone could be Spring's annotation.
    const resolved = name.includes('.') ? name : file.imports.get(name);
    const candidates = resolved ? [resolved] : file.wildcards.map((p) => `${p}.${name}`);
    if (candidates.length !== 1 || ANNOTATIONS.get(candidates[0]) !== role) continue;
    return new Map(
      (ann.childForFieldName('arguments')?.namedChildren ?? [])
        .filter((arg) => arg.type === 'element_value_pair')
        .flatMap((arg): [string, Node][] => {
          const value = arg.childForFieldName('value');
          return value ? [[field(arg, 'key'), value]] : [];
        }),
    );
  }
  return null;
}

function selectedService(args: Map<string, Node>, fallback: string): string | null {
  if (args.has('interfaceClass')) {
    const value = args.get('interfaceClass');
    return value?.type === 'class_literal' ? value.text.replace(/\.class$/, '') : null;
  }
  if (args.has('interfaceName')) return literal(args.get('interfaceName'));
  return fallback;
}

function serviceKey(args: Map<string, Node>, fallback: string): DubboServiceKey | null {
  if (args.has('export') && args.get('export')?.text !== 'true') return null;
  if (args.has('generic') && args.get('generic')?.text !== 'false') return null;
  if (args.has('scope') && literal(args.get('scope')) !== 'remote') return null;
  const group = args.has('group') ? literal(args.get('group')) : '';
  const version = args.has('version') ? literal(args.get('version')) : '';
  if (group === null || version === null) return null;
  const service = selectedService(args, fallback);
  return service && service !== 'void' ? { service, group, version } : null;
}

function isComment(node: Node): boolean {
  return node.type === 'block_comment' || node.type === 'line_comment';
}

function scanImports(root: Node, file: JavaFile): void {
  for (const node of root.namedChildren) {
    const name =
      node.namedChildren.find((n) => ['identifier', 'scoped_identifier'].includes(n.type))?.text ??
      '';
    if (node.type === 'package_declaration') file.packageName = name;
    if (node.type !== 'import_declaration' || node.children.some((n) => n.type === 'static'))
      continue;
    if (node.namedChildren.some((n) => n.type === 'asterisk')) file.wildcards.push(name);
    else if (name) file.imports.set(name.split('.').at(-1) ?? name, name);
  }
}

function scanReference(member: Node, file: JavaFile, type: JavaType): void {
  if (member.type !== 'field_declaration') return;
  const args = annotation(member, file, 'consumer');
  if (!args) return;
  const key = serviceKey(args, field(member, 'type'));
  if (!key) return;
  for (const decl of member.namedChildren.filter((n) => n.type === 'variable_declarator')) {
    type.references.push({ ...key, field: field(decl, 'name'), fieldType: field(member, 'type') });
  }
}

function scanMethod(member: Node, type: JavaType): void {
  if (member.type !== 'method_declaration') return;
  const modifiers = member.namedChildren.find((n) => n.type === 'modifiers');
  if (modifiers?.children.some((n) => ['static', 'private', 'protected'].includes(n.type))) return;
  const params = (member.childForFieldName('parameters')?.namedChildren ?? []).filter(
    (n) => n.type !== 'receiver_parameter' && !isComment(n),
  );
  // Varargs and generic methods need invocation/type inference; do not guess.
  if (
    member.childForFieldName('type_parameters') ||
    params.some((n) => n.type !== 'formal_parameter')
  ) {
    const variadic = params.some((n) => n.type === 'spread_parameter');
    type.unsupportedMethods.push({
      name: field(member, 'name'),
      arity: params.length - (variadic ? 1 : 0),
      variadic,
    });
    return;
  }
  type.methods.push({
    name: field(member, 'name'),
    line: member.startPosition.row,
    parameters: params.map(
      (n) => field(n, 'type') + (n.childForFieldName('dimensions')?.text ?? ''),
    ),
  });
}

function referenceTarget(node: Node | null): { name: string; explicit: boolean } | null {
  if (node?.type === 'identifier') return { name: node.text, explicit: false };
  if (node?.type === 'field_access' && field(node, 'object') === 'this')
    return { name: field(node, 'field'), explicit: true };
  return null;
}

function recordAssignment(
  node: Node,
  bindings: Map<number, Map<string, number>>,
  assigned: Set<string>,
): void {
  const target = referenceTarget(node.childForFieldName('left'));
  if (target?.name && (target.explicit || !referenceIsShadowed(node, target.name, bindings)))
    assigned.add(target.name);
}

function recordCall(
  call: Node,
  member: Node,
  type: JavaType,
  bindings: Map<number, Map<string, number>>,
): void {
  const target = referenceTarget(call.childForFieldName('object'));
  if (!target?.name || (!target.explicit && referenceIsShadowed(call, target.name, bindings)))
    return;
  type.calls.push({
    field: target.name,
    method: field(call, 'name'),
    arity:
      call.childForFieldName('arguments')?.namedChildren.filter((n) => !isComment(n)).length ?? 0,
    caller: field(member, 'name'),
    line: member.startPosition.row,
  });
}

function scanExecutable(member: Node, type: JavaType, assigned: Set<string>): void {
  // Nested types have their own fields; only this type's executable members participate.
  if (
    ![
      'method_declaration',
      'constructor_declaration',
      'field_declaration',
      'block',
      'static_initializer',
    ].includes(member.type)
  )
    return;
  const nodes = descendants(member);
  const bindings = referenceBindings(member, nodes);
  for (const node of nodes) {
    if (node.type === 'assignment_expression') recordAssignment(node, bindings, assigned);
    // Private helpers are consumers too; provider visibility does not apply here.
    if (member.type === 'method_declaration' && node.type === 'method_invocation')
      recordCall(node, member, type, bindings);
  }
}

function scanType(node: Node, file: JavaFile): JavaType | null {
  if (node.type !== 'class_declaration' && node.type !== 'interface_declaration') return null;
  // Generic service types require substitution and are outside this extractor.
  if (node.childForFieldName('type_parameters')) return null;
  const body = node.childForFieldName('body');
  if (!body) return null;
  const supers =
    node.childForFieldName('interfaces')?.namedChildren[0]?.namedChildren.map((n) => n.text) ??
    node.namedChildren
      .find((n) => n.type === 'extends_interfaces')
      ?.namedChildren.map((n) => n.text) ??
    [];
  const type: JavaType = {
    name: field(node, 'name'),
    line: node.startPosition.row,
    isInterface: node.type === 'interface_declaration',
    supers,
    methods: [],
    unsupportedMethods: [],
    references: [],
    calls: [],
  };
  const provider = annotation(node, file, 'provider');
  if (provider)
    type.provider = serviceKey(provider, supers.length === 1 ? supers[0] : '') ?? undefined;
  for (const member of body.namedChildren) {
    scanReference(member, file, type);
    scanMethod(member, type);
  }
  const assigned = new Set<string>();
  for (const member of body.namedChildren) scanExecutable(member, type, assigned);
  type.references = type.references.filter((r) => !assigned.has(r.field));
  return type;
}

/** Copy only plain facts out of the tree; the group catalog never retains native nodes. */
export function scanDubboJava(filePath: string, root: Node): JavaFile {
  const file: JavaFile = {
    filePath,
    packageName: '',
    imports: new Map(),
    wildcards: [],
    types: [],
  };
  scanImports(root, file);
  for (const node of root.namedChildren) {
    const type = scanType(node, file);
    if (type) file.types.push(type);
  }
  return file;
}

/** Erased Java parameter identity, retaining package, case and array rank. */
export function resolveJavaType(
  raw: string,
  file: JavaFile,
  knownTypes: Set<string>,
): string | null {
  const opening = raw.indexOf('<');
  const closing = raw.lastIndexOf('>');
  const withoutArguments =
    opening >= 0 && closing > opening ? raw.slice(0, opening) + raw.slice(closing + 1) : raw;
  const erased = withoutArguments.replace(/\s/g, '');
  let end = erased.length;
  while (erased.endsWith('[]', end)) end -= 2;
  const base = erased.slice(0, end);
  const suffix = erased.slice(base.length);
  if (!base || !/^[\p{ID_Continue}.$]+$/u.test(base)) return null;
  if (PRIMITIVE.test(base) || base.includes('.')) return base + suffix;
  const imported = file.imports.get(base);
  if (imported) return imported + suffix;
  const local = file.packageName ? `${file.packageName}.${base}` : base;
  if (knownTypes.has(local)) return local + suffix;
  if (platformPackageHasType('java.lang', base) === true) return `java.lang.${base}${suffix}`;
  const candidates = file.wildcards.map((p) => `${p}.${base}`).filter((n) => knownTypes.has(n));
  if (candidates.length === 1) return candidates[0] + suffix;
  // Unknown wildcard imports/type variables are not evidence for a concrete type.
  return null;
}

export function dubboContractId(
  key: DubboServiceKey,
  method = '',
  parameters: string[] = [],
): string {
  // JSON tuple preserves case and avoids collisions between names, groups and versions.
  return `dubbo::${JSON.stringify([key.service, key.group, key.version, method, parameters])}`;
}

interface InterfaceEntry {
  file: JavaFile;
  type: JavaType;
  methods: JavaMethod[];
  unsupported: UnsupportedMethod[];
}
type InterfaceCatalog = Map<string, InterfaceEntry[]>;
type SiteSink = (
  key: DubboServiceKey,
  method: JavaMethod | null,
  role: 'provider' | 'consumer',
  name: string,
  line: number,
) => void;

function collectInterfaceMethods(
  file: JavaFile,
  type: JavaType,
  known: Set<string>,
): InterfaceEntry {
  const unsupported = [...type.unsupportedMethods];
  const methods = type.methods.flatMap((method) => {
    const parameters = method.parameters.map((p) => resolveJavaType(p, file, known));
    if (parameters.includes(null)) {
      unsupported.push({ name: method.name, arity: method.parameters.length, variadic: false });
      return [];
    }
    return [{ ...method, parameters: parameters as string[] }];
  });
  return { file, type, methods, unsupported };
}

function interfaceCatalog(files: JavaFile[], known: Set<string>): InterfaceCatalog {
  const interfaces: InterfaceCatalog = new Map();
  for (const file of files) {
    for (const type of file.types) {
      if (!type.isInterface || type.supers.length) continue;
      const service = file.packageName ? `${file.packageName}.${type.name}` : type.name;
      const entries = interfaces.get(service) ?? [];
      entries.push(collectInterfaceMethods(file, type, known));
      interfaces.set(service, entries);
    }
  }
  return interfaces;
}

function bindService(
  key: DubboServiceKey,
  file: JavaFile,
  known: Set<string>,
  interfaces: InterfaceCatalog,
) {
  const service = resolveJavaType(key.service, file, known);
  if (!service) return null;
  const declarations = interfaces.get(service);
  // Even identical simple names cannot disambiguate duplicate definitions across members.
  return declarations?.length === 1
    ? { key: { ...key, service }, declaration: declarations[0] }
    : null;
}

function providerSites(
  file: JavaFile,
  type: JavaType,
  known: Set<string>,
  interfaces: InterfaceCatalog,
  add: SiteSink,
): void {
  if (!type.provider) return;
  const binding = bindService(type.provider, file, known, interfaces);
  if (!binding || !type.supers.some((s) => resolveJavaType(s, file, known) === binding.key.service))
    return;
  for (const method of type.methods) {
    const parameters = method.parameters.map((p) => resolveJavaType(p, file, known));
    if (parameters.includes(null)) continue;
    const declared = binding.declaration.methods.find(
      (m) => m.name === method.name && JSON.stringify(m.parameters) === JSON.stringify(parameters),
    );
    if (declared) add(binding.key, declared, 'provider', method.name, method.line);
  }
  add(binding.key, null, 'provider', type.name, type.line);
}

function calledMethod(declaration: InterfaceEntry, name: string, arity: number): JavaMethod | null {
  const candidates = declaration.methods.filter(
    (m) => m.name === name && m.parameters.length === arity,
  );
  const ambiguous = declaration.unsupported.some(
    (m) => m.name === name && (m.variadic ? arity >= m.arity : arity === m.arity),
  );
  return candidates.length === 1 && !ambiguous ? candidates[0] : null;
}

function consumerSites(
  file: JavaFile,
  type: JavaType,
  known: Set<string>,
  interfaces: InterfaceCatalog,
  add: SiteSink,
): void {
  for (const reference of type.references) {
    const binding = bindService(reference, file, known, interfaces);
    const service = binding?.key.service;
    if (!service || resolveJavaType(reference.fieldType, file, known) !== service) continue;
    for (const call of type.calls.filter((c) => c.field === reference.field)) {
      const method = calledMethod(binding.declaration, call.method, call.arity);
      if (!method) continue;
      add(binding.key, method, 'consumer', call.caller, call.line);
      add(binding.key, null, 'consumer', call.caller, call.line);
    }
  }
}

function interfaceSites(
  used: Iterable<DubboServiceKey>,
  interfaces: InterfaceCatalog,
  output: Map<JavaFile, DubboSite[]>,
): void {
  for (const key of used) {
    const declaration = interfaces.get(key.service)?.[0];
    if (!declaration) continue;
    const sites = output.get(declaration.file);
    if (!sites) continue;
    for (const method of declaration.methods)
      sites.push({
        ...key,
        role: 'provider',
        filePath: declaration.file.filePath,
        name: method.name,
        line: method.line,
        method: method.name,
        parameters: method.parameters,
      });
    sites.push({
      ...key,
      role: 'provider',
      filePath: declaration.file.filePath,
      name: declaration.type.name,
      line: declaration.type.line,
      method: '',
      parameters: [],
    });
  }
}

export function buildDubboSites(files: JavaFile[]): Map<JavaFile, DubboSite[]> {
  const known = new Set(
    files.flatMap((f) =>
      f.types.map((t) => (f.packageName ? `${f.packageName}.${t.name}` : t.name)),
    ),
  );
  const interfaces = interfaceCatalog(files, known);
  const output = new Map(files.map((f) => [f, [] as DubboSite[]]));
  const used = new Map<string, DubboServiceKey>();
  for (const file of files) {
    for (const type of file.types) {
      const add: SiteSink = (key, method, role, name, line) => {
        output.get(file)?.push({
          ...key,
          filePath: file.filePath,
          role,
          name,
          line,
          method: method?.name ?? '',
          parameters: method?.parameters ?? [],
        });
        used.set(dubboContractId(key), key);
      };
      providerSites(file, type, known, interfaces, add);
      consumerSites(file, type, known, interfaces, add);
    }
  }
  // Contract-only repositories participate through their actual interface/method symbols.
  interfaceSites(used.values(), interfaces, output);
  return output;
}
