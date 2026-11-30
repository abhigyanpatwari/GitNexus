import { generateId } from '../../../lib/utils.js';
import { pythonStringLiteral } from '../../ingestion/languages/python/string-literal.js';
import { decodeStringLiteral } from '../../ingestion/utils/ecmascript-literals.js';
import { buildPositionIndex, buildScopeTree, lookupLexicalName } from 'gitnexus-shared';
import { pythonProvider } from '../../ingestion/languages/python.js';
import { glob } from 'glob';
import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import Python from 'tree-sitter-python';
import { createIgnoreFilter } from '../../../config/ignore-service.js';
import { createTreeReleaser } from '../../tree-sitter/native-tree-release.js';
import { getTreeSitterBufferSize } from '../../ingestion/constants.js';
import { typescriptProvider } from '../../ingestion/languages/typescript.js';
import {
  bindingKey,
  createLexicalBindings,
  importBindingKey,
  patternBindingNames,
} from '../../ingestion/route-extractors/lexical-bindings.js';
import { extractParsedFile } from '../../ingestion/scope-extractor-bridge.js';
import { readSafe } from './fs-utils.js';
import type { CypherExecutor } from '../contract-extractor.js';
import type { ExtractedContract, RepoHandle } from '../types.js';

type Node = Parser.SyntaxNode;
interface Endpoint {
  eventName: string;
  operation: 'client.emit' | 'client.on' | 'server.emit' | 'server.on';
  origin?: string;
  namespace?: string;
}

// Only the default transport path and literal absolute HTTP(S) URLs are modeled.
function endpointUrl(value: string | null | undefined): URL | undefined {
  if (!value || !URL.canParse(value)) return;
  const url = new URL(value);
  if (
    ['https:', 'http:'].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  )
    return url;
}

export class SocketIOExtractor {
  constructor(private readonly servers: Record<string, string> = {}) {}

  async extract(
    _dbExecutor: CypherExecutor | null,
    repoPath: string,
    repo: RepoHandle,
  ): Promise<ExtractedContract[]> {
    const files = await glob('**/*.{ts,tsx,py}', {
      cwd: repoPath,
      nodir: true,
      ignore: await createIgnoreFilter(repoPath),
    });
    const parser = new Parser();
    const releaseTrees = createTreeReleaser();
    const contracts: ExtractedContract[] = [];

    for (const filePath of files) {
      const content = readSafe(repoPath, filePath);
      if (!content) continue;

      await releaseTrees();
      const isPython = filePath.endsWith('.py');
      const grammar = filePath.endsWith('.tsx') ? TypeScript.tsx : TypeScript.typescript;
      parser.setLanguage(isPython ? Python : grammar);
      const tree = parser.parse(content, undefined, {
        bufferSize: getTreeSitterBufferSize(content),
      });
      const endpoints = isPython
        ? findPythonSenderEvents(tree, content, filePath)
        : findTypeScriptEndpoints(
            tree,
            content,
            filePath,
            this.servers[`${repo.path}/${filePath}`],
          );
      const seen = new Set<string>();

      for (const { eventName, operation, origin, namespace } of endpoints) {
        const inbound = operation === 'client.emit' || operation === 'server.on';
        const role = operation.endsWith('.emit') ? 'provider' : 'consumer';
        const contractId =
          'socketio::' + JSON.stringify([inbound ? 'in' : 'out', origin, namespace, eventName]);
        const key = role + contractId;
        if (seen.has(key)) continue;
        seen.add(key);
        const symbolName = filePath.split('/').pop()!;

        contracts.push({
          contractId,
          type: 'socketio',
          role,
          symbolUid: generateId('File', filePath),
          symbolRef: { filePath, name: symbolName },
          symbolName,
          confidence: 0.8,
          meta: { eventName, operation, origin, namespace, extractionStrategy: 'tree_sitter' },
        });
      }
    }

    return contracts;
  }
}

// Undefined means the explicitly supplied namespace selection is dynamic.
function literalNamespaces(value: Node): Set<string> | undefined {
  const entries = value.type === 'list' || value.type === 'tuple'
    ? value.namedChildren.filter(child => child.type !== 'comment')
    : [value];
  const result = new Set<string>();
  for (const entry of entries) {
    const namespace = pythonStringLiteral(entry);
    if (namespace === undefined) return undefined;
    result.add(namespace);
  }
  return result;
}

function findPythonSenderEvents(tree: Parser.Tree, source: string, filePath: string): Endpoint[] {
  const root = tree.rootNode;
  const events: Endpoint[] = [];
  if (!source.includes('socketio')) return events;

  const parsed = extractParsedFile(pythonProvider, source, filePath, undefined, tree);
  if (!parsed) return events;
  const scopes = buildScopeTree(parsed.scopes);
  const positions = buildPositionIndex(parsed.scopes);

  const modules = new Set<string>();
  const constructors = new Set<string>();
  const clientTypes = new Set(['Client', 'AsyncClient']);
  for (const entry of parsed.parsedImports) {
    if (entry.targetRaw !== 'socketio') continue;
    if (entry.kind === 'namespace') modules.add(importBindingKey(parsed, entry));
    if ((entry.kind === 'named' || entry.kind === 'alias') && clientTypes.has(entry.importedName)) {
      constructors.add(importBindingKey(parsed, entry));
    }
  }

  const assignments = new Set<string>();
  for (const assignment of root.descendantsOfType('assignment')) {
    const target = assignment.childForFieldName('left');
    const value = assignment.childForFieldName('right');
    if (target?.type !== 'identifier' || value?.type !== 'call') continue;

    const ctor = value.childForFieldName('function');
    const qualified = ctor?.type === 'attribute';
    if (qualified && !clientTypes.has(ctor.childForFieldName('attribute')?.text ?? '')) continue;
    const ref = qualified ? ctor.childForFieldName('object') : ctor;
    if (ref?.type !== 'identifier') continue;

    const { row, column } = ref.startPosition;
    const scope = positions.atPosition(filePath, row + 1, column);
    if (!scope) continue;
    const owner = lookupLexicalName(
      scope,
      ref.text,
      { scopes },
      {
        purpose: 'value',
        position: { startLine: row + 1, startCol: column },
      },
    );
    if (!owner.scope || !owner.claims.length || !owner.claims.every((c) => c.kind === 'import'))
      continue;
    const imports = qualified ? modules : constructors;
    if (!imports.has(bindingKey(owner.scope.id, ref.text))) continue;
    const start = assignment.startPosition;
    assignments.add(`${start.row + 1}:${start.column}`);
  }

  function clientBinding(receiver: Node | null): string | undefined {
    if (receiver?.type !== 'identifier') return;
    const { row, column } = receiver.startPosition;
    const scope = positions.atPosition(filePath, row + 1, column);
    if (!scope) return;
    const owner = lookupLexicalName(
      scope,
      receiver.text,
      { scopes },
      {
        purpose: 'value',
        position: { startLine: row + 1, startCol: column },
      },
    );
    const isKnownClient =
      owner.claims.length > 0 &&
      owner.claims.every(
        (claim) =>
          claim.kind === 'binding' &&
          assignments.has(`${claim.range.startLine}:${claim.range.startCol}`),
      );
    if (isKnownClient && owner.scope) return bindingKey(owner.scope.id, receiver.text);
  }

  // A client that connects to multiple or dynamic origins has no exact deployment identity.
  type Connection = { origin?: string; namespaces?: Set<string> };
  const connections = new Map<string, Connection[]>();
  const sends: { client: string; eventName: string; namespace?: string }[] = [];
  for (const call of root.descendantsOfType('call')) {
    const method = call.childForFieldName('function');
    if (method?.type !== 'attribute') continue;
    const op = method.childForFieldName('attribute')?.text;
    if (op !== 'emit' && op !== 'connect') continue;
    const client = clientBinding(method.childForFieldName('object'));
    const args = call
      .childForFieldName('arguments')
      ?.namedChildren.filter((n) => n.type !== 'comment');
    if (!client || !args?.length) continue;
    if (op === 'connect') {
      const url = endpointUrl(pythonStringLiteral(args[0]));
      const simple = args
        .slice(1)
        .every(
          (a) =>
            a.type === 'keyword_argument' && a.childForFieldName('name')?.text === 'namespaces',
        );
      const selection = args.find(a => a.type === 'keyword_argument' &&
        a.childForFieldName('name')?.text === 'namespaces')?.childForFieldName('value');
      const explicit = selection != null && selection.type !== 'none';
      const namespaces = explicit ? literalNamespaces(selection) : undefined;
      const origin = simple && url?.pathname === '/' && (!explicit || namespaces)
        ? url.origin : undefined;
      const known = connections.get(client) ?? [];
      known.push({ origin, namespaces });
      connections.set(client, known);
      continue;
    }
    const eventName = pythonStringLiteral(args[0]);
    if (eventName === undefined) continue;
    const kw = args.find(
      (a) => a.type === 'keyword_argument' && a.childForFieldName('name')?.text === 'namespace',
    );
    const value = kw?.childForFieldName('value');
    const positional = args.filter((a) => a.type !== 'keyword_argument');
    if (
      args.some((a) => ['list_splat', 'dictionary_splat'].includes(a.type)) ||
      positional.length > 2
    )
      continue;
    const literal = value ? pythonStringLiteral(value) : undefined;
    const namespace = !value || value.type === 'none' || literal === '' ? '/' : literal;
    sends.push({ client, eventName, namespace });
  }
  for (const { client, eventName, namespace } of sends) {
    const known = connections.get(client) ?? [];
    const possible = known.filter(c => !c.namespaces || namespace === undefined || c.namespaces.has(namespace));
    if (known.length && !possible.length) continue;
    // A reconnect may change the origin or the available namespaces. Assign an
    // exact origin only when every observed connection supports this send.
    const origins = new Set(possible.map(c => c.origin));
    const origin = possible.length === known.length && origins.size === 1 ? possible[0].origin : undefined;
    events.push({ eventName, namespace, origin, operation: 'client.emit' });
  }
  return events;
}

function stringValue(node: Node | null | undefined): string | undefined {
  return node?.type === 'string' ? (decodeStringLiteral(node.text) ?? undefined) : undefined;
}

function findTypeScriptEndpoints(
  tree: Parser.Tree,
  source: string,
  file: string,
  origin?: string,
): Endpoint[] {
  if (!source.includes('socket.io')) return [];
  const parsed = extractParsedFile(typescriptProvider, source, file, undefined, tree);
  if (!parsed) return [];
  const bindings = createLexicalBindings(parsed, 0, tree.rootNode);
  const factories = new Map<string, 'client' | 'server'>();
  for (const entry of parsed.parsedImports) {
    if (
      !('localName' in entry && 'importedName' in entry) ||
      entry.kind === 'reexport' ||
      ('typeOnly' in entry && entry.typeOnly)
    )
      continue;
    if (entry.targetRaw === 'socket.io-client' && entry.importedName === 'io')
      factories.set(importBindingKey(parsed, entry), 'client');
    if (entry.targetRaw === 'socket.io' && entry.importedName === 'Server')
      factories.set(importBindingKey(parsed, entry), 'server');
  }
  if (!factories.size) return [];
  const root = tree.rootNode;
  const unstable = new Set<string>();
  const declarations = new Set<string>();
  for (const write of root.descendantsOfType([
    'assignment_expression',
    'augmented_assignment_expression',
    'for_in_statement',
    'update_expression',
    'variable_declarator',
  ])) {
    const declaration = write.type === 'variable_declarator';
    const target = write.childForFieldName(
      declaration ? 'name' : write.type === 'update_expression' ? 'argument' : 'left',
    );
    for (const name of patternBindingNames(target)) {
      const id = bindings.bindingId(name);
      if (!id) continue;
      if (!declaration || declarations.has(id)) unstable.add(id);
      if (declaration) declarations.add(id);
    }
  }
  function stable(node: Node | null | undefined, atUse = true): string | undefined {
    if (node?.type !== 'identifier') return;
    const id = bindings.bindingId(node, node.text, atUse);
    if (id && !unstable.has(id) && !bindings.ambiguous(id)) return id;
  }
  const clients = new Map<string, URL | undefined>();
  const servers = new Set<string>();
  let serverCount = 0;
  for (const decl of root.descendantsOfType('variable_declarator')) {
    const value = decl.childForFieldName('value');
    const factory = value?.childForFieldName(
      value.type === 'new_expression' ? 'constructor' : 'function',
    );
    const factoryId = stable(factory);
    if (!value || !factoryId) continue;
    const args = value.childForFieldName('arguments')?.namedChildren ?? [];
    const id = stable(decl.childForFieldName('name'), false);
    if (factories.get(factoryId) === 'server' && value.type === 'new_expression') {
      serverCount++;
      if (id && origin && args.length <= 1 && (!args[0] || args[0].type === 'number'))
        servers.add(id);
    }
    if (id && factories.get(factoryId) === 'client' && value.type === 'call_expression') {
      clients.set(id, args.length === 1 ? endpointUrl(stringValue(args[0])) : undefined);
    }
  }
  // The configuration identifies a server file. Multiple instances in it are ambiguous.
  if (serverCount !== 1) servers.clear();
  function serverNamespace(node: Node | null): string | undefined {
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

  const events: Endpoint[] = [];
  const peers = new Map<string, string>();
  // Tree-sitter visits the connection registration before calls in its callback.
  for (const call of root.descendantsOfType('call_expression')) {
    const method = call.childForFieldName('function');
    if (method?.type !== 'member_expression') continue;
    const op = method.childForFieldName('property')?.text;
    if (op !== 'on' && op !== 'emit') continue;
    const receiver = method.childForFieldName('object');
    const args =
      call.childForFieldName('arguments')?.namedChildren.filter((n) => n.type !== 'comment') ?? [];
    const eventName = stringValue(args[0]);
    if (eventName === undefined) continue;
    const namespace = serverNamespace(receiver);
    const id = stable(receiver);
    if (op === 'emit' && namespace) {
      events.push({ operation: 'server.emit', origin, namespace, eventName });
    } else if (op === 'on' && args[1]) {
      if (namespace && eventName === 'connection') {
        const fn = args[1];
        const param =
          fn.childForFieldName('parameter') ?? fn.childForFieldName('parameters')?.firstNamedChild;
        const peer = stable(param?.childForFieldName('pattern') ?? param, false);
        if (peer) peers.set(peer, namespace);
      } else if (id && peers.has(id)) {
        events.push({ operation: 'server.on', origin, namespace: peers.get(id), eventName });
      } else if (id && clients.has(id)) {
        const url = clients.get(id);
        events.push({
          operation: 'client.on',
          origin: url?.origin,
          namespace: url?.pathname,
          eventName,
        });
      }
    }
  }
  return events;
}
