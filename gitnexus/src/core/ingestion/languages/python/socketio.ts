import type Parser from 'tree-sitter';
import {
  buildPositionIndex,
  buildScopeTree,
  lookupLexicalName,
  type ParsedFile,
} from 'gitnexus-shared';
import { pythonStringLiteral } from './string-literal.js';
import type { LanguageProvider } from '../../language-provider.js';
import { bindingKey, importBindingKey } from '../../route-extractors/lexical-bindings.js';
import { extractParsedFile } from '../../scope-extractor-bridge.js';
import { endpointUrl, type Endpoint } from '../../socketio-endpoint.js';

type Node = Parser.SyntaxNode;
type Connection = { origin?: string; namespaces?: Set<string> };
type Send = { client: string; eventName: string; namespace?: string };
const clientTypes = new Set(['Client', 'AsyncClient']);

// Undefined means the explicitly supplied namespace selection is dynamic.
function literalNamespaces(value: Node): Set<string> | undefined {
  const entries =
    value.type === 'list' || value.type === 'tuple'
      ? value.namedChildren.filter((child) => child.type !== 'comment')
      : [value];
  const result = new Set<string>();
  for (const entry of entries) {
    const namespace = pythonStringLiteral(entry);
    if (namespace === undefined) return undefined;
    result.add(namespace);
  }
  return result;
}

function clientImports(parsed: ParsedFile) {
  const modules = new Set<string>();
  const constructors = new Set<string>();
  for (const entry of parsed.parsedImports) {
    if (entry.targetRaw !== 'socketio') continue;
    if (entry.kind === 'namespace') modules.add(importBindingKey(parsed, entry));
    if ((entry.kind === 'named' || entry.kind === 'alias') && clientTypes.has(entry.importedName)) {
      constructors.add(importBindingKey(parsed, entry));
    }
  }

  return { modules, constructors };
}

function pythonClientResolver(parsed: ParsedFile, root: Node, filePath: string) {
  const scopes = buildScopeTree(parsed.scopes);
  const positions = buildPositionIndex(parsed.scopes);
  const { modules, constructors } = clientImports(parsed);
  function ownerOf(node: Node) {
    const { row, column } = node.startPosition;
    const scope = positions.atPosition(filePath, row + 1, column);
    if (scope)
      return lookupLexicalName(
        scope,
        node.text,
        { scopes },
        {
          purpose: 'value',
          position: { startLine: row + 1, startCol: column },
        },
      );
  }

  function isClientAssignment(assignment: Node): boolean {
    const target = assignment.childForFieldName('left');
    const value = assignment.childForFieldName('right');
    if (target?.type !== 'identifier' || value?.type !== 'call') return false;

    const ctor = value.childForFieldName('function');
    const qualified = ctor?.type === 'attribute';
    if (qualified && !clientTypes.has(ctor.childForFieldName('attribute')?.text ?? ''))
      return false;
    const ref = qualified ? ctor.childForFieldName('object') : ctor;
    if (ref?.type !== 'identifier') return false;

    const owner = ownerOf(ref);
    if (!owner?.scope || !owner.claims.length || !owner.claims.every((c) => c.kind === 'import'))
      return false;
    return (qualified ? modules : constructors).has(bindingKey(owner.scope.id, ref.text));
  }
  const assignments = new Set<string>();
  for (const assignment of root.descendantsOfType('assignment')) {
    if (!isClientAssignment(assignment)) continue;
    const start = assignment.startPosition;
    assignments.add(`${start.row + 1}:${start.column}`);
  }

  return function clientBinding(receiver: Node | null): string | undefined {
    if (receiver?.type !== 'identifier') return;
    const owner = ownerOf(receiver);
    if (!owner?.scope) return;
    const isKnownClient =
      owner.claims.length > 0 &&
      owner.claims.every(
        (claim) =>
          claim.kind === 'binding' &&
          assignments.has(`${claim.range.startLine}:${claim.range.startCol}`),
      );
    if (isKnownClient) return bindingKey(owner.scope.id, receiver.text);
  };
}

function readConnection(args: Node[]): Connection {
  const url = endpointUrl(pythonStringLiteral(keywordValue(args, 'url') ?? args[0]));
  const simple = args.every((a, i) =>
    a.type === 'keyword_argument'
      ? ['url', 'namespaces'].includes(a.childForFieldName('name')?.text ?? '')
      : i === 0,
  );
  const selection = keywordValue(args, 'namespaces');
  const explicit = selection != null && selection.type !== 'none';
  const namespaces = explicit ? literalNamespaces(selection) : undefined;
  const origin =
    simple && url?.pathname === '/' && (!explicit || namespaces) ? url.origin : undefined;
  return { origin, namespaces };
}

function keywordValue(args: Node[], name: string): Node | null | undefined {
  return args
    .find((a) => a.type === 'keyword_argument' && a.childForFieldName('name')?.text === name)
    ?.childForFieldName('value');
}

function readSend(client: string, args: Node[]): Send | undefined {
  const event = args[0].type === 'keyword_argument' ? keywordValue(args, 'event') : args[0];
  const eventName = event ? pythonStringLiteral(event) : undefined;
  if (eventName === undefined) return;
  const kw = keywordValue(args, 'namespace');
  const positional = args.filter((a) => a.type !== 'keyword_argument');
  if (
    args.some((a) => ['list_splat', 'dictionary_splat'].includes(a.type)) ||
    positional.length > 4 ||
    (positional.length >= 3 && kw)
  )
    return;
  const value = positional[2] ?? kw;
  const literal = value ? pythonStringLiteral(value) : undefined;
  const namespace = !value || value.type === 'none' || literal === '' ? '/' : literal;
  return { client, eventName, namespace };
}

function senderEndpoint({ eventName, namespace }: Send, known: Connection[]): Endpoint | undefined {
  const possible = known.filter(
    (c) => !c.namespaces || namespace === undefined || c.namespaces.has(namespace),
  );
  if (known.length && !possible.length) return;
  // A reconnect may change the origin or the available namespaces. Assign an
  // exact origin only when every observed connection supports this send.
  const origins = new Set(possible.map((c) => c.origin));
  const origin =
    possible.length === known.length && origins.size === 1 ? possible[0].origin : undefined;
  return { eventName, namespace, origin, operation: 'client.emit' };
}

function clientCall(call: Node, clientBinding: ReturnType<typeof pythonClientResolver>) {
  const method = call.childForFieldName('function');
  if (method?.type !== 'attribute') return;
  const op = method.childForFieldName('attribute')?.text;
  if (op !== 'emit' && op !== 'connect') return;
  const client = clientBinding(method.childForFieldName('object'));
  const args = call
    .childForFieldName('arguments')
    ?.namedChildren.filter((n) => n.type !== 'comment');
  if (!client || !args?.length) return;
  return { op, client, args };
}

export function findPythonSenderEvents(
  this: LanguageProvider,
  tree: Parser.Tree,
  source: string,
  filePath: string,
): Endpoint[] {
  const root = tree.rootNode;
  const events: Endpoint[] = [];
  if (!source.includes('socketio')) return events;

  const parsed = extractParsedFile(this, source, filePath, undefined, tree);
  if (!parsed) return events;
  const clientBinding = pythonClientResolver(parsed, root, filePath);
  const connections = new Map<string, Connection[]>();
  const sends: Send[] = [];
  for (const call of root.descendantsOfType('call')) {
    const observation = clientCall(call, clientBinding);
    if (!observation) continue;
    const { op, client, args } = observation;
    if (op === 'connect') {
      const known = connections.get(client) ?? [];
      known.push(readConnection(args));
      connections.set(client, known);
    } else {
      const send = readSend(client, args);
      if (send) sends.push(send);
    }
  }
  for (const send of sends) {
    const endpoint = senderEndpoint(send, connections.get(send.client) ?? []);
    if (endpoint) events.push(endpoint);
  }
  return events;
}
