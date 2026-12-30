import type Parser from 'tree-sitter';
import { parse, type ParseError } from 'jsonc-parser';
import type { DiscoveryClients } from '../../language-provider.js';

type Node = Parser.SyntaxNode;
type Endpoint = { serviceName: string; role: 'consumer' | 'provider' };

type ClientKind = 'consul' | 'discovery' | 'factory' | 'services' | 'configuration';

function clientKind(node: Node): ClientKind | undefined {
  const type = node.childForFieldName('type')?.text;
  if (type === 'IConfiguration') return 'configuration';
  if (type === 'IHttpClientFactory') return 'factory';
  if (type === 'IServiceCollection') return 'services';
  if (type === 'IServiceDiscovery') return 'discovery';
  if (type === 'IConsulClient' || type === 'ConsulClient') return 'consul';
}

function clientFields(body: Node): Map<string, ClientKind> {
  const fields = new Map<string, ClientKind>();
  for (const field of body.namedChildren) {
    if (field.type !== 'field_declaration') continue;
    const declaration = field.namedChildren.find((child) => child.type === 'variable_declaration');
    if (!declaration) continue;
    const kind = clientKind(declaration);
    if (!kind) continue;
    for (const variable of declaration.namedChildren) {
      if (variable.type !== 'variable_declarator') continue;
      const name = variable.childForFieldName('name');
      if (name) fields.set(name.text, kind);
    }
  }
  return fields;
}

function clientResolver() {
  const fieldsByBody = new Map<number, Map<string, ClientKind>>();
  const localsByMethod = new Map<number, Set<string>>();

  return (receiver: Node): ClientKind | undefined => {
    const explicit =
      receiver.type === 'member_access_expression' &&
      receiver.childForFieldName('expression')?.type === 'this';
    const name = explicit ? receiver.childForFieldName('name')?.text : receiver.text;
    if (!name || (!explicit && receiver.type !== 'identifier')) return undefined;

    for (let scope = receiver.parent; scope; scope = scope.parent) {
      if (scope.type === 'declaration_list') {
        let fields = fieldsByBody.get(scope.id);
        if (!fields) {
          fields = clientFields(scope);
          fieldsByBody.set(scope.id, fields);
        }
        return fields.get(name);
      }
      if (explicit) continue;
      if (scope.type === 'lambda_expression' || scope.type === 'anonymous_method_expression')
        return undefined;
      const parameters = scope.childForFieldName('parameters');
      if (!parameters) continue;
      const parameter = parameters.namedChildren.find(
        (p) => p.childForFieldName('name')?.text === name,
      );
      if (parameter) return clientKind(parameter);

      // Conservatively skip ambiguous bare references, including nested locals.
      let locals = localsByMethod.get(scope.id);
      if (!locals) {
        locals = new Set<string>();
        for (const variable of scope.descendantsOfType([
          'variable_declarator',
          'declaration_pattern',
          'catch_declaration',
          'foreach_statement',
        ])) {
          const local = variable.childForFieldName('name') ?? variable.childForFieldName('left');
          if (local) locals.add(local.text);
        }
        localsByMethod.set(scope.id, locals);
      }
      if (locals.has(name)) return undefined;
    }
    return undefined;
  };
}

function literalName(value: Node | null): string | undefined {
  if (value?.type !== 'string_literal' || value.namedChildCount !== 1) return;
  const part = value.firstNamedChild;
  if (part?.type === 'string_literal_content' && part.text.trim()) return part.text;
}

const serviceNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export const csharpConsulConfig = {
  filename: 'appsettings.json',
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

function stringBindings(scope: Node) {
  const bindings = new Map<string, string | undefined>();
  for (const statement of scope.namedChildren) {
    if (statement.type !== 'field_declaration' && statement.type !== 'local_declaration_statement')
      continue;
    const declaration = statement.namedChildren.find(
      (child) => child.type === 'variable_declaration',
    );
    if (!declaration) continue;
    const constant =
      statement.namedChildren.some(
        (child) => child.type === 'modifier' && child.text === 'const',
      ) && declaration.childForFieldName('type')?.text === 'string';
    for (const variable of declaration.namedChildren) {
      if (variable.type !== 'variable_declarator') continue;
      const name = variable.childForFieldName('name')?.text;
      if (!name) continue;
      // A non-constant binding hides an outer constant of the same name.
      bindings.set(name, constant ? literalName(variable.lastNamedChild) : undefined);
    }
  }
  return bindings;
}

function valueResolver(
  resolveClient: ReturnType<typeof clientResolver>,
  settings?: ReadonlyMap<string, string>,
) {
  const scopes = new Map<number, ReturnType<typeof stringBindings>>();
  return (value: Node | null): string | undefined => {
    if (!value) return;
    if (value.type === 'element_access_expression') {
      const receiver = value.childForFieldName('expression');
      const subscript = value.childForFieldName('subscript');
      if (
        !receiver ||
        subscript?.namedChildCount !== 1 ||
        resolveClient(receiver) !== 'configuration'
      )
        return;
      const key = literalName(subscript.firstNamedChild?.firstNamedChild ?? null);
      return key ? settings?.get(key.toLowerCase()) : undefined;
    }
    if (value.type !== 'identifier') return literalName(value);
    const name = value.text;
    for (let scope = value.parent; scope; scope = scope.parent) {
      if (scope.type === 'block' || scope.type === 'declaration_list') {
        let bindings = scopes.get(scope.id);
        if (!bindings) {
          bindings = stringBindings(scope);
          scopes.set(scope.id, bindings);
        }
        if (bindings.has(name) || scope.type === 'declaration_list') return bindings.get(name);
      }
      if (scope.type === 'lambda_expression' || scope.type === 'anonymous_method_expression')
        return;
      if (
        scope
          .childForFieldName('parameters')
          ?.namedChildren.some((p) => p.childForFieldName('name')?.text === name)
      )
        return;
    }
  };
}

function registrationName(
  value: Node,
  resolve: ReturnType<typeof valueResolver>,
): string | undefined {
  if (value.type !== 'object_creation_expression') return;
  if (value.childForFieldName('type')?.text !== 'AgentServiceRegistration') return;
  const fields = value.childForFieldName('initializer')?.namedChildren ?? [];
  const name = fields.find((field) => field.childForFieldName('left')?.text === 'Name');
  return resolve(name?.childForFieldName('right') ?? null);
}

function firstArgument(call: Node): Node | null {
  const argument = call
    .childForFieldName('arguments')
    ?.namedChildren.find((child) => child.type === 'argument');
  return argument?.namedChildCount === 1 ? argument.firstNamedChild : null;
}

function discoveryRegistration(
  target: Node,
  resolveClient: ReturnType<typeof clientResolver>,
  resolve: ReturnType<typeof valueResolver>,
): string | undefined {
  if (target.type !== 'invocation_expression') return;
  const registration = target.childForFieldName('function');
  if (registration?.childForFieldName('name')?.text !== 'AddHttpClient') return;
  const services = registration.childForFieldName('expression');
  if (!services || resolveClient(services) !== 'services') return;
  return resolve(firstArgument(target));
}

export function csharpConsulEndpoints(tree: Parser.Tree, clients?: DiscoveryClients): Endpoint[] {
  const root = tree.rootNode;
  const imported = root
    .descendantsOfType('using_directive')
    .some(
      (directive) =>
        directive.namedChildCount === 1 && directive.firstNamedChild?.text === 'Consul',
    );

  const resolveClient = clientResolver();
  const resolve = valueResolver(resolveClient, clients?.settings);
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
      const name = resolve(firstArgument(call));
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
    if (discovery) {
      if (resolveClient(target) !== 'discovery') continue;
    } else {
      if (!imported || (!lookup && !register && !kv)) continue;
      const receiver = target.childForFieldName('expression');
      if (!receiver || resolveClient(receiver) !== 'consul') continue;
    }

    const value = firstArgument(call);
    if (!value) continue;
    let serviceName = register ? registrationName(value, resolve) : resolve(value);
    if (kv) {
      if (!serviceName?.startsWith('services/')) continue;
      serviceName = serviceName.slice('services/'.length);
      if (!serviceNamePattern.test(serviceName)) continue;
    }
    if (serviceName) endpoints.push({ serviceName, role: register ? 'provider' : 'consumer' });
  }
  return endpoints;
}
