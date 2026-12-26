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

type FactoryKind = 'client' | 'server' | 'httpFactory';

const httpExports = new Map<string, FactoryKind>([['createServer', 'httpFactory']]);
const socketPackages = new Map<string, Map<string, FactoryKind>>([
  [
    'socket.io-client',
    new Map([
      ['io', 'client'],
      ['default', 'client'],
    ]),
  ],
  ['socket.io', new Map([['Server', 'server']])],
]);
const factoryExports = new Map([
  ...socketPackages,
  ...['http', 'https', 'node:http', 'node:https'].map((name) => [name, httpExports] as const),
]);

interface ImportedFactory {
  /** What calling the binding itself creates. */
  kind?: FactoryKind;
  /** Exports reachable as members, when the binding is the whole module. */
  members?: ReadonlyMap<string, FactoryKind>;
}

function importedFactories(parsed: ParsedFile) {
  const factories = new Map<string, ImportedFactory>();
  for (const entry of parsed.parsedImports) {
    if (
      !('localName' in entry && 'importedName' in entry) ||
      entry.kind === 'reexport' ||
      ('typeOnly' in entry && entry.typeOnly)
    )
      continue;
    const exports = factoryExports.get(entry.targetRaw);
    if (!exports) continue;
    // CommonJS interop makes the module and its default export interchangeable.
    const isModule = entry.kind === 'namespace' || entry.importedName === 'default';
    factories.set(importBindingKey(parsed, entry), {
      kind: exports.get(isModule ? 'default' : entry.importedName),
      members: isModule ? exports : undefined,
    });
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

function argumentsOf(call: Node): Node[] {
  return (
    call.childForFieldName('arguments')?.namedChildren.filter((n) => n.type !== 'comment') ?? []
  );
}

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

function factoryKind(
  factory: Node | null | undefined,
  stable: StableBinding,
  factories: Factories,
) {
  if (factory?.type !== 'member_expression') return factories.get(stable(factory) ?? '')?.kind;
  const module = factories.get(stable(factory.childForFieldName('object')) ?? '');
  return module?.members?.get(factory.childForFieldName('property')?.text ?? '');
}

function factoryInitializer(decl: Node, stable: StableBinding, factories: Factories) {
  const value = decl.childForFieldName('value');
  const factory = value?.childForFieldName(
    value.type === 'new_expression' ? 'constructor' : 'function',
  );
  const kind = factoryKind(factory, stable, factories);
  if (!value || !kind) return;
  const args = argumentsOf(value);
  const id = stable(decl.childForFieldName('name'), false);
  return { value, kind, args, id };
}

type Factories = ReturnType<typeof importedFactories>;
type FactoryCall = NonNullable<ReturnType<typeof factoryInitializer>>;

/** A Server built with no argument, a port, or a known HTTP server uses the default path. */
function hasDefaultPath(args: Node[], httpServers: Set<string>, stable: StableBinding): boolean {
  if (args.length > 1) return false;
  return !args[0] || args[0].type === 'number' || httpServers.has(stable(args[0]) ?? '');
}

interface SocketInstances {
  clients: Map<string, URL | undefined>;
  servers: Set<string>;
  httpServers: Set<string>;
  serverCount: number;
}

function recordInstance(
  { value, kind, args, id }: FactoryCall,
  found: SocketInstances,
  stable: StableBinding,
  origin?: string,
) {
  if (value.type === 'new_expression') {
    if (kind !== 'server') return;
    found.serverCount++;
    if (id && origin && hasDefaultPath(args, found.httpServers, stable)) found.servers.add(id);
    return;
  }
  if (!id) return;
  if (kind === 'httpFactory') found.httpServers.add(id);
  if (kind === 'client') found.clients.set(id, clientUrl(args));
}

function socketInstances(root: Node, stable: StableBinding, factories: Factories, origin?: string) {
  const found: SocketInstances = {
    clients: new Map(),
    servers: new Set(),
    httpServers: new Set(),
    serverCount: 0,
  };
  for (const decl of root.descendantsOfType('variable_declarator')) {
    const instance = factoryInitializer(decl, stable, factories);
    if (instance) recordInstance(instance, found, stable, origin);
  }
  // The configuration identifies a server file. Multiple instances in it are ambiguous.
  if (found.serverCount !== 1) found.servers.clear();
  return { clients: found.clients, servers: found.servers };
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
    const ns = stringValue(argumentsOf(node)[0]);
    if (ns?.startsWith('/')) return ns;
  }
}

const socketMethods = new Map<string | undefined, 'on' | 'emit'>([
  ['on', 'on'],
  ['emit', 'emit'],
  ['emitWithAck', 'emit'],
]);

function observedMethod(call: Node) {
  const method = call.childForFieldName('function');
  if (method?.type !== 'member_expression') return;
  const op = socketMethods.get(method.childForFieldName('property')?.text);
  if (!op) return;
  const receiver = method.childForFieldName('object');
  const args = argumentsOf(call);
  const eventName = stringValue(args[0]);
  if (eventName === undefined) return;
  return { op, receiver, args, eventName };
}

type ObservedMethod = NonNullable<ReturnType<typeof observedMethod>>;

/** The socket behind `x.to('room').emit()` and `peer.broadcast.emit()`. */
function emitTarget(
  receiver: Node | null,
  peers: Map<string, string>,
  stable: StableBinding,
): Node | null {
  let target = receiver;
  while (target?.type === 'call_expression') {
    const fn = target.childForFieldName('function');
    if (fn?.type !== 'member_expression' || fn.childForFieldName('property')?.text !== 'to') break;
    target = fn.childForFieldName('object');
  }
  if (
    target?.type !== 'member_expression' ||
    target.childForFieldName('property')?.text !== 'broadcast'
  )
    return target;
  const sender = target.childForFieldName('object');
  return peers.has(stable(sender) ?? '') ? sender : null;
}

/** `server.on('connection', (peer) => …)` binds the peer socket to the namespace. */
function bindPeer(
  handler: Node,
  namespace: string,
  peers: Map<string, string>,
  stable: StableBinding,
) {
  const param =
    handler.childForFieldName('parameter') ??
    handler.childForFieldName('parameters')?.firstNamedChild;
  const peer = stable(param?.childForFieldName('pattern') ?? param, false);
  if (peer) peers.set(peer, namespace);
}

interface SocketContext extends ReturnType<typeof socketInstances> {
  stable: StableBinding;
  origin?: string;
  /** Sockets that a server's connection handler receives, by namespace. */
  peers: Map<string, string>;
}

function boundEndpoint(
  { op, eventName }: ObservedMethod,
  id: string,
  isReceiver: boolean,
  { clients, origin, peers }: SocketContext,
): Endpoint | undefined {
  if (peers.has(id))
    return { operation: `server.${op}`, origin, namespace: peers.get(id), eventName };
  if (!isReceiver || !clients.has(id)) return;
  const url = clients.get(id);
  return { operation: `client.${op}`, origin: url?.origin, namespace: url?.pathname, eventName };
}

function endpointFor(method: ObservedMethod, context: SocketContext): Endpoint | undefined {
  const { op, receiver, args, eventName } = method;
  const { servers, stable, origin, peers } = context;
  const target = op === 'emit' ? emitTarget(receiver, peers, stable) : receiver;
  const namespace = serverNamespace(target, servers, stable);
  if (op === 'emit' && namespace) return { operation: 'server.emit', origin, namespace, eventName };
  if (op === 'on' && !args[1]) return;
  if (op === 'on' && namespace && eventName === 'connection') {
    bindPeer(args[1], namespace, peers, stable);
    return;
  }
  const id = stable(target);
  return id ? boundEndpoint(method, id, target === receiver, context) : undefined;
}

function collectEndpoints(root: Node, context: SocketContext) {
  const events: Endpoint[] = [];
  // Tree-sitter visits the connection registration before calls in its callback.
  for (const call of root.descendantsOfType('call_expression')) {
    const method = observedMethod(call);
    const endpoint = method && endpointFor(method, context);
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
  if (![...socketPackages.keys()].some((name) => source.includes(name))) return [];
  const parsed = extractParsedFile(this, source, file, undefined, tree);
  if (!parsed) return [];
  const bindings = createLexicalBindings(parsed, 0, tree.rootNode);
  const factories = importedFactories(parsed);
  if (!factories.size) return [];
  const root = tree.rootNode;
  const stable = stableBindings(root, bindings);
  const instances = socketInstances(root, stable, factories, origin);
  return collectEndpoints(root, { ...instances, stable, origin, peers: new Map() });
}
