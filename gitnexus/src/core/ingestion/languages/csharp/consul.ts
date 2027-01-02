import type Parser from 'tree-sitter';
import { parse, type ParseError } from 'jsonc-parser';
import type { ConsulEndpoint as Endpoint, DiscoveryClients } from '../../language-provider.js';
import { canonicalName } from './identifiers.js';
import { splitUsingDirective } from './import-decomposer.js';

type Node = Parser.SyntaxNode;

type ClientKind =
  | 'consul'
  | 'qualifiedConsul'
  | 'discovery'
  | 'factory'
  | 'services'
  | 'configuration';

function declaredType(node: Node): string {
  let type = node.childForFieldName('type');
  if (type?.type === 'nullable_type') type = type.childForFieldName('type');
  return (type?.text ?? '')
    .replace(/^global::/, '')
    .split('.')
    .map((part) => canonicalName(part.trim()))
    .join('.');
}

function clientKind(node: Node): ClientKind | undefined {
  const type = declaredType(node);
  if (type === 'Consul.IConsulClient' || type === 'Consul.ConsulClient') return 'qualifiedConsul';
  if (type === 'IConfiguration' || type === 'Microsoft.Extensions.Configuration.IConfiguration')
    return 'configuration';
  if (type === 'IHttpClientFactory' || type === 'System.Net.Http.IHttpClientFactory')
    return 'factory';
  if (
    type === 'IServiceCollection' ||
    type === 'Microsoft.Extensions.DependencyInjection.IServiceCollection'
  )
    return 'services';
  if (type === 'IServiceDiscovery') return 'discovery';
  if (type === 'IConsulClient' || type === 'ConsulClient') return 'consul';
}

type Binding = { client?: ClientKind; constant?: string };

function scopeBindings(scope: Node): Map<string, Binding> {
  const bindings = new Map<string, Binding>();
  const parameters = scope.childForFieldName('parameters');
  if (parameters?.type === 'implicit_parameter') bindings.set(canonicalName(parameters.text), {});
  for (const parameter of parameters?.namedChildren ?? []) {
    const name = parameter.childForFieldName('name');
    if (name) bindings.set(canonicalName(name.text), { client: clientKind(parameter) });
  }

  if (scope.type === 'foreach_statement') {
    const left = scope.childForFieldName('left');
    if (left) bindings.set(canonicalName(left.text), { client: clientKind(scope) });
  }
  if (scope.type === 'catch_clause') {
    const name = scope.namedChildren
      .find((c) => c.type === 'catch_declaration')
      ?.childForFieldName('name');
    if (name) bindings.set(canonicalName(name.text), {});
  }

  if (
    !['block', 'declaration_list', 'for_statement', 'using_statement', 'switch_section'].includes(
      scope.type,
    )
  )
    return bindings;
  for (const statement of scope.namedChildren) {
    let declaration: Node | undefined;
    if (
      statement.type === 'field_declaration' ||
      statement.type === 'local_declaration_statement'
    ) {
      declaration = statement.namedChildren.find((child) => child.type === 'variable_declaration');
    } else if (statement.type === 'variable_declaration') {
      declaration = statement;
    }
    if (!declaration) continue;
    const constant =
      declaration.childForFieldName('type')?.text === 'string' &&
      statement.namedChildren.some((child) => child.type === 'modifier' && child.text === 'const');
    for (const variable of declaration.namedChildren) {
      if (variable.type !== 'variable_declarator') continue;
      const name = variable.childForFieldName('name');
      if (!name) continue;
      bindings.set(canonicalName(name.text), {
        client: clientKind(declaration),
        constant: constant ? literalName(variable.lastNamedChild) : undefined,
      });
    }
  }
  return bindings;
}

// Resolve both clients and constants at the use site. An unknown inner binding
// still hides the outer one, while callbacks can capture unshadowed names.
function bindingResolver(root: Node) {
  // A pattern in an if condition can outlive the if. Switch patterns, however,
  // belong to just one case or expression arm. Stop at callback boundaries.
  const patterns = new Map<number, Map<string, Binding>>();
  for (const pattern of root.descendantsOfType([
    'declaration_pattern',
    'recursive_pattern',
    'declaration_expression',
  ])) {
    const name = pattern.childForFieldName('name');
    if (!name) continue;
    for (let owner = pattern.parent; owner; owner = owner.parent) {
      if (
        [
          'block',
          'for_statement',
          'while_statement',
          'switch_section',
          'switch_expression_arm',
          'lambda_expression',
          'anonymous_method_expression',
          'local_function_statement',
          'method_declaration',
        ].includes(owner.type)
      ) {
        let bindings = patterns.get(owner.id);
        if (!bindings) {
          bindings = new Map<string, Binding>();
          patterns.set(owner.id, bindings);
        }
        bindings.set(canonicalName(name.text), { client: clientKind(pattern) });
        break;
      }
    }
  }
  const scopes = new Map<number, Map<string, Binding>>();
  return (reference: Node, className?: string): Binding | undefined => {
    const explicit =
      reference.type === 'member_access_expression' &&
      reference.childForFieldName('expression')?.type === 'this';
    const identifier = explicit ? reference.childForFieldName('name') : reference;
    if (identifier?.type !== 'identifier') return;
    const name = canonicalName(identifier.text);

    for (let scope = reference.parent; scope; scope = scope.parent) {
      if ((explicit || className) && scope.type !== 'declaration_list') continue;
      if (className) {
        const owner = scope.parent;
        if (
          owner?.type !== 'class_declaration' ||
          canonicalName(owner.childForFieldName('name')?.text ?? '') !== className
        )
          return;
      }
      const pattern = patterns.get(scope.id)?.get(name);
      if (pattern) return pattern;
      if (
        scope.type === 'foreach_statement' &&
        (scope.childForFieldName('right')?.endIndex ?? 0) >= reference.endIndex
      )
        continue;
      if (
        ![
          'declaration_list',
          'block',
          'for_statement',
          'foreach_statement',
          'catch_clause',
          'switch_section',
          'using_statement',
        ].includes(scope.type) &&
        !scope.childForFieldName('parameters')
      )
        continue;
      let bindings = scopes.get(scope.id);
      if (!bindings) {
        bindings = scopeBindings(scope);
        scopes.set(scope.id, bindings);
      }
      if (bindings.has(name)) return bindings.get(name);
      if (scope.type === 'declaration_list') {
        if (explicit || className) return;
        // Primary constructor parameters are siblings of the body, not fields.
        const parameters = scope.parent?.namedChildren.find(
          (child) => child.type === 'parameter_list',
        );
        const parameter = parameters?.namedChildren.find(
          (child) => canonicalName(child.childForFieldName('name')?.text ?? '') === name,
        );
        return parameter ? { client: clientKind(parameter) } : undefined;
      }
    }
  };
}

function literalName(value: Node | null): string | undefined {
  if (!value || value.hasError) return;
  if (value.type === 'verbatim_string_literal') {
    const text = value.text.slice(2, -1).replaceAll('""', '"');
    return text.trim() ? text : undefined;
  }
  if (value.type === 'raw_string_literal') {
    const text = value.namedChildren.find((child) => child.type === 'raw_string_content')?.text;
    if (!text?.trim()) return;
    // A multiline raw literal can spell one service name on its own indented line.
    if (/[\r\n]/.test(text)) {
      const match = /^[ \t]*\r?\n([^\r\n]+)\r?\n([ \t]*)$/.exec(text);
      if (!match || !match[1].startsWith(match[2])) return;
      return match[1].slice(match[2].length);
    }
    return text;
  }
  if (value.type !== 'string_literal' || value.namedChildCount !== 1) return;
  const part = value.firstNamedChild;
  if (part?.type === 'string_literal_content' && part.text.trim()) return part.text;
}

const serviceNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export const csharpConsulConfig = {
  filename: 'appsettings.json',
  projectGlob: '**/*.csproj',
  readSettings(content: string): ReadonlyMap<string, string> {
    const settings = new Map<string, string>();
    const errors: ParseError[] = [];
    const config = parse(content, errors, { allowTrailingComma: true });
    if (errors.length || !config || typeof config !== 'object') return settings;
    // Only admit logical service names from the discovery section. Do not
    // propagate arbitrary application configuration into contract metadata.
    for (const [section, values] of Object.entries(config)) {
      if (
        section.toLowerCase() !== 'serviceurls' ||
        !values ||
        typeof values !== 'object' ||
        Array.isArray(values)
      )
        continue;
      for (const [key, value] of Object.entries(values)) {
        if (typeof value === 'string' && serviceNamePattern.test(value)) {
          settings.set(`serviceurls:${key.toLowerCase()}`, value);
        }
      }
    }
    return settings;
  },
};

function valueResolver(
  binding: ReturnType<typeof bindingResolver>,
  settings?: ReadonlyMap<string, string>,
) {
  return (value: Node | null): string | undefined => {
    if (!value) return;
    if (value.type === 'element_access_expression') {
      const receiver = value.childForFieldName('expression');
      const subscript = value.childForFieldName('subscript');
      if (
        !receiver ||
        subscript?.namedChildCount !== 1 ||
        binding(receiver)?.client !== 'configuration'
      )
        return;
      const key = literalName(subscript.firstNamedChild?.firstNamedChild ?? null);
      return key ? settings?.get(key.toLowerCase()) : undefined;
    }
    if (value.type === 'member_access_expression') {
      const owner = value.childForFieldName('expression');
      const member = value.childForFieldName('name');
      // A local named like the class makes this an instance access.
      if (owner?.type !== 'identifier' || member?.type !== 'identifier' || binding(owner)) return;
      return binding(member, canonicalName(owner.text))?.constant;
    }
    if (value.type !== 'identifier') return literalName(value);
    return binding(value)?.constant;
  };
}

function registrationName(
  value: Node,
  resolve: ReturnType<typeof valueResolver>,
): string | undefined {
  if (value.type !== 'object_creation_expression') return;
  const type = declaredType(value);
  if (type !== 'AgentServiceRegistration' && type !== 'Consul.AgentServiceRegistration') return;
  const fields = value.childForFieldName('initializer')?.namedChildren ?? [];
  const name = fields.find((field) => field.childForFieldName('left')?.text === 'Name');
  return resolve(name?.childForFieldName('right') ?? null);
}

function serviceArgument(call: Node, ...names: string[]): Node | null {
  const args = call
    .childForFieldName('arguments')
    ?.namedChildren.filter((c) => c.type === 'argument');
  if (!args?.length) return null;
  const argument = args[0].childForFieldName('name')
    ? args.find((arg) => names.includes(arg.childForFieldName('name')?.text ?? ''))
    : args[0];
  if (!argument) return null;
  const name = argument.childForFieldName('name');
  return (
    argument.namedChildren.find((child) => child.id !== name?.id && child.type !== 'comment') ??
    null
  );
}

function discoveryRegistration(
  target: Node,
  resolveClient: (node: Node) => ClientKind | undefined,
  resolve: ReturnType<typeof valueResolver>,
): string | undefined {
  if (target.type !== 'invocation_expression') return;
  const registration = target.childForFieldName('function');
  if (!registration) return;
  const name = registration.childForFieldName('name');
  const method = name?.type === 'generic_name' ? name.firstNamedChild : name;
  if (method?.text !== 'AddHttpClient') return;
  const services = registration.childForFieldName('expression');
  if (!services || resolveClient(services) !== 'services') return;
  return resolve(serviceArgument(target, 'name'));
}

export function csharpConsulEndpoints(tree: Parser.Tree, clients?: DiscoveryClients): Endpoint[] {
  const root = tree.rootNode;
  const importScopes = new Set<number>();
  for (const directive of root.descendantsOfType('using_directive')) {
    const spec = splitUsingDirective(directive);
    if (spec?.['@import.kind']?.text !== 'namespace' || spec['@import.source']?.text !== 'Consul')
      continue;
    const scope = directive.parent;
    if (!scope) continue;
    importScopes.add(scope.id);
    if (scope.id === root.id && clients?.imports && spec['@import.global'])
      clients.imports.global = true;
  }

  function hasConsulImport(call: Node): boolean {
    for (let scope = call.parent; scope; scope = scope.parent) {
      if (importScopes.has(scope.id)) return true;
    }
    return false;
  }

  const binding = bindingResolver(root);
  const resolveClient = (node: Node) => binding(node)?.client;
  const resolve = valueResolver(binding, clients?.settings);
  const endpoints: Endpoint[] = [];
  for (const call of root.descendantsOfType('invocation_expression')) {
    if (call.hasError) continue;
    const method = call.childForFieldName('function');
    if (method?.type !== 'member_access_expression') continue;
    const operation = method.childForFieldName('name')?.text;
    const target = method.childForFieldName('expression');
    if (!target) continue;

    if (clients && operation === 'AddServiceDiscovery') {
      const name = discoveryRegistration(target, resolveClient, resolve);
      if (name) clients.registrations.add(name);
      continue;
    }
    if (clients && operation === 'CreateClient' && resolveClient(target) === 'factory') {
      const name = resolve(serviceArgument(call, 'name'));
      if (name) clients.lookups.add(name);
      continue;
    }

    // Wrappers hide the Consul import. Require the typed interface and method together.
    const discovery = operation === 'GetServiceUrlAsync';
    const group = target.childForFieldName('name')?.text;
    const lookup =
      (group === 'Health' || group === 'Catalog') &&
      (operation === 'Service' || operation === 'ServiceAsync');
    const kv = group === 'KV' && operation === 'Get';
    const register = group === 'Agent' && operation === 'ServiceRegister';
    let needsGlobalImport = false;
    if (discovery) {
      if (resolveClient(target) !== 'discovery') continue;
    } else {
      if (!lookup && !register && !kv) continue;
      const receiver = target.childForFieldName('expression');
      const kind = receiver && resolveClient(receiver);
      if (kind !== 'consul' && kind !== 'qualifiedConsul') continue;
      needsGlobalImport = kind === 'consul' && !hasConsulImport(call);
    }

    const value = kv
      ? serviceArgument(call, 'key')
      : register
        ? serviceArgument(call, 'service', 'registration')
        : serviceArgument(call, 'service', 'serviceName', 'name');
    if (!value) continue;
    let serviceName = register ? registrationName(value, resolve) : resolve(value);
    if (kv) {
      if (!serviceName?.startsWith('services/')) continue;
      serviceName = serviceName.slice('services/'.length);
      if (!serviceNamePattern.test(serviceName)) continue;
    }
    if (!serviceName) continue;
    const endpoint: Endpoint = { serviceName, role: register ? 'provider' : 'consumer' };
    if (!needsGlobalImport) endpoints.push(endpoint);
    else clients?.imports?.pending.push(endpoint);
  }
  return endpoints;
}
