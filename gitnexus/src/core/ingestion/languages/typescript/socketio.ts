import type Parser from 'tree-sitter';
import type { ParsedFile } from 'gitnexus-shared';
import type { LanguageProvider } from '../../language-provider.js';
import {
  createLexicalBindings,
  importBindingKey,
  patternBindingNames,
  type LexicalBindings,
} from '../../route-extractors/lexical-bindings.js';
import { extractParsedFile } from '../../scope-extractor-bridge.js';
import { decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import { endpointUrl, type Endpoint } from '../../socketio-endpoint.js';

type Node = Parser.SyntaxNode;
type StableBinding = (node: Node | null | undefined, atUse?: boolean) => string | undefined;
function stringValue(node: Node | null | undefined): string | undefined {
  return node?.type === 'string' ? (decodeStringLiteral(node.text) ?? undefined) : undefined;
}

function importedFactories(parsed: ParsedFile) {
  const factories = new Map<string, 'client' | 'server' | 'httpFactory' | 'httpModule'>();
  for (const entry of parsed.parsedImports) {
    if (
      !('localName' in entry && 'importedName' in entry) ||
      entry.kind === 'reexport' ||
      ('typeOnly' in entry && entry.typeOnly)
    )
      continue;
    if (
      entry.targetRaw === 'socket.io-client' &&
      (entry.importedName === 'io' || entry.importedName === 'default')
    )
      factories.set(importBindingKey(parsed, entry), 'client');
    if (['http', 'https', 'node:http', 'node:https'].includes(entry.targetRaw)) {
      if (entry.importedName === 'createServer')
        factories.set(importBindingKey(parsed, entry), 'httpFactory');
      if (entry.importedName === 'default' || entry.importedName === '*')
        factories.set(importBindingKey(parsed, entry), 'httpModule');
    }
    if (entry.targetRaw === 'socket.io' && entry.importedName === 'Server')
      factories.set(importBindingKey(parsed, entry), 'server');
  }
  return factories;
}

function stableBindings(root: Node, bindings: LexicalBindings): StableBinding {
  const unstable = new Set<string>();
  const declarations = new Set<string>();
  const fields: Record<string, string> = {
    variable_declarator: 'name',
    update_expression: 'argument',
  };
  for (const write of root.descendantsOfType([
    'assignment_expression',
    'augmented_assignment_expression',
    'for_in_statement',
    'update_expression',
    'variable_declarator',
  ])) {
    const declaration = write.type === 'variable_declarator';
    const target = write.childForFieldName(fields[write.type] ?? 'left');
    for (const name of patternBindingNames(target)) {
      const id = bindings.bindingId(name);
      if (!id) continue;
      if (!declaration || declarations.has(id)) unstable.add(id);
      if (declaration) declarations.add(id);
    }
  }
  return function stable(node: Node | null | undefined, atUse = true): string | undefined {
    if (node?.type !== 'identifier') return;
    const id = bindings.bindingId(node, node.text, atUse);
    if (id && !unstable.has(id) && !bindings.ambiguous(id)) return id;
  };
}

const clientOptions = new Set([
  'auth',
  'reconnection',
  'reconnectionAttempts',
  'reconnectionDelay',
  'reconnectionDelayMax',
  'randomizationFactor',
  'timeout',
  'autoConnect',
  'withCredentials',
]);

function clientUrl(args: Node[]): URL | undefined {
  // These literal options leave the modeled deployment and transport path intact.
  // A spread, computed key or unknown options object could override the path.
  if (args.length === 2 && args[1].type === 'object') {
    const safe = args[1].namedChildren
      .filter((n) => n.type !== 'comment')
      .every((prop) => {
        const key = prop.childForFieldName('key');
        if (prop.type !== 'pair' || !key) return false;
        const name = key.type === 'property_identifier' ? key.text : stringValue(key);
        return name !== undefined && clientOptions.has(name);
      });
    if (!safe) return;
  } else if (args.length !== 1) return;
  return endpointUrl(stringValue(args[0]));
}

function factoryInitializer(decl: Node, stable: StableBinding) {
  const value = decl.childForFieldName('value');
  const factory = value?.childForFieldName(
    value.type === 'new_expression' ? 'constructor' : 'function',
  );
  const factoryId = stable(factory);
  if (!value || !factoryId) return;
  const args =
    value.childForFieldName('arguments')?.namedChildren.filter((n) => n.type !== 'comment') ?? [];
  const id = stable(decl.childForFieldName('name'), false);
  return { value, factoryId, args, id };
}

function socketInstances(
  root: Node,
  stable: StableBinding,
  factories: ReturnType<typeof importedFactories>,
  origin?: string,
) {
  const clients = new Map<string, URL | undefined>();
  const servers = new Set<string>();
  const httpServers = new Set<string>();
  let serverCount = 0;
  for (const decl of root.descendantsOfType('variable_declarator')) {
    const valueNode = decl.childForFieldName('value');
    const fn = valueNode?.childForFieldName('function');
    if (
      fn?.type === 'member_expression' &&
      fn.childForFieldName('property')?.text === 'createServer' &&
      factories.get(stable(fn.childForFieldName('object')) ?? '') === 'httpModule'
    ) {
      const binding = stable(decl.childForFieldName('name'), false);
      if (binding) httpServers.add(binding);
    }
    const instance = factoryInitializer(decl, stable);
    if (!instance) continue;
    const { value, factoryId, args, id } = instance;
    if (id && factories.get(factoryId) === 'httpFactory' && value.type === 'call_expression')
      httpServers.add(id);
    if (factories.get(factoryId) === 'server' && value.type === 'new_expression') {
      serverCount++;
      if (
        id &&
        origin &&
        (args.length === 0 ||
          (args.length === 1 &&
            (args[0].type === 'number' || httpServers.has(stable(args[0]) ?? ''))))
      )
        servers.add(id);
    }
    if (id && factories.get(factoryId) === 'client' && value.type === 'call_expression') {
      clients.set(id, clientUrl(args));
    }
  }
  // The configuration identifies a server file. Multiple instances in it are ambiguous.
  if (serverCount !== 1) servers.clear();
  return { clients, servers };
}

function serverNamespace(
  node: Node | null,
  servers: Set<string>,
  stable: StableBinding,
): string | undefined {
  if (servers.has(stable(node) ?? '')) return '/';
  if (node?.type !== 'call_expression') return;
  const method = node.childForFieldName('function');
  if (
    method?.type === 'member_expression' &&
    method.childForFieldName('property')?.text === 'of' &&
    servers.has(stable(method.childForFieldName('object')) ?? '')
  ) {
    const ns = stringValue(node.childForFieldName('arguments')?.firstNamedChild);
    if (ns?.startsWith('/')) return ns;
  }
}

function observedMethod(call: Node) {
  const method = call.childForFieldName('function');
  if (method?.type !== 'member_expression') return;
  const name = method.childForFieldName('property')?.text;
  const op = name === 'emitWithAck' ? 'emit' : name;
  if (op !== 'on' && op !== 'emit') return;
  const receiver = method.childForFieldName('object');
  const args =
    call.childForFieldName('arguments')?.namedChildren.filter((n) => n.type !== 'comment') ?? [];
  const eventName = stringValue(args[0]);
  if (eventName === undefined) return;
  return { op, receiver, args, eventName };
}

function collectEndpoints(
  root: Node,
  stable: StableBinding,
  { clients, servers }: ReturnType<typeof socketInstances>,
  origin?: string,
) {
  const events: Endpoint[] = [];
  const peers = new Map<string, string>();
  function endpointFor(
    method: NonNullable<ReturnType<typeof observedMethod>>,
  ): Endpoint | undefined {
    const { op, receiver, args, eventName } = method;
    let target = receiver;
    if (op === 'emit') {
      while (target?.type === 'call_expression') {
        const fn = target.childForFieldName('function');
        if (fn?.type !== 'member_expression' || fn.childForFieldName('property')?.text !== 'to')
          break;
        target = fn.childForFieldName('object');
      }
      if (
        target?.type === 'member_expression' &&
        target.childForFieldName('property')?.text === 'broadcast'
      ) {
        target = target.childForFieldName('object');
        if (!peers.has(stable(target) ?? '')) return;
      }
    }
    const namespace = serverNamespace(target, servers, stable);
    const id = stable(target);
    if (op === 'emit' && namespace)
      return { operation: 'server.emit', origin, namespace, eventName };
    if (op === 'on' && !args[1]) return;
    if (op === 'on' && namespace && eventName === 'connection') {
      const fn = args[1];
      const param =
        fn.childForFieldName('parameter') ?? fn.childForFieldName('parameters')?.firstNamedChild;
      const peer = stable(param?.childForFieldName('pattern') ?? param, false);
      if (peer) peers.set(peer, namespace);
      return;
    }
    if (!id) return;
    if (peers.has(id))
      return {
        operation: op === 'emit' ? 'server.emit' : 'server.on',
        origin,
        namespace: peers.get(id),
        eventName,
      };
    if (target === receiver && clients.has(id)) {
      const url = clients.get(id);
      return {
        operation: op === 'emit' ? 'client.emit' : 'client.on',
        origin: url?.origin,
        namespace: url?.pathname,
        eventName,
      };
    }
  }
  // Tree-sitter visits the connection registration before calls in its callback.
  for (const call of root.descendantsOfType('call_expression')) {
    const method = observedMethod(call);
    if (!method) continue;
    const endpoint = endpointFor(method);
    if (endpoint) events.push(endpoint);
  }
  return events;
}

export function findTypeScriptEndpoints(
  this: LanguageProvider,
  tree: Parser.Tree,
  source: string,
  file: string,
  origin?: string,
): Endpoint[] {
  if (!source.includes('socket.io')) return [];
  const parsed = extractParsedFile(this, source, file, undefined, tree);
  if (!parsed) return [];
  const bindings = createLexicalBindings(parsed, 0, tree.rootNode);
  const factories = importedFactories(parsed);
  if (!factories.size) return [];
  const root = tree.rootNode;
  const stable = stableBindings(root, bindings);
  const instances = socketInstances(root, stable, factories, origin);
  return collectEndpoints(root, stable, instances, origin);
}
