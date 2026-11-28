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
import { bindingKey, createLexicalBindings, importBindingKey } from '../../ingestion/route-extractors/lexical-bindings.js';
import { extractParsedFile } from '../../ingestion/scope-extractor-bridge.js';
import { readSafe } from './fs-utils.js';
import type { CypherExecutor } from '../contract-extractor.js';
import type { ExtractedContract, RepoHandle } from '../types.js';

export class SocketIOExtractor {
  async extract(
    _dbExecutor: CypherExecutor | null,
    repoPath: string,
    _repo: RepoHandle,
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
      const tree = parser.parse(content, undefined, { bufferSize: getTreeSitterBufferSize(content) });
      const events = isPython
        ? findPythonSenderEvents(tree, content, filePath)
        : findSocketIoListenerEvents(tree, content, filePath);
      const symbolName = isPython ? 'emit' : 'socket.on';

      for (const eventName of events) {
        contracts.push({
          contractId: `socketio::${eventName}`,
          type: 'socketio',
          role: isPython ? 'provider' : 'consumer',
          symbolUid: '',
          symbolRef: { filePath, name: symbolName },
          symbolName,
          confidence: 0.8,
          meta: { eventName, extractionStrategy: 'tree_sitter' },
        });
      }
    }

    return contracts;
  }
}

function findSocketIoListenerEvents(tree: Parser.Tree, content: string, filePath: string): Set<string> {
  const events = new Set<string>();
  if (!content.includes('socket.io-client')) return events;

  const parsed = extractParsedFile(typescriptProvider, content, filePath, undefined, tree);
  if (!parsed) return events;
  const factories = new Set<string>();
  for (const imported of parsed.parsedImports) {
    if (
      'importedName' in imported &&
      'localName' in imported &&
      imported.kind !== 'reexport' &&
      imported.targetRaw === 'socket.io-client' &&
      imported.importedName === 'io' &&
      !('typeOnly' in imported && imported.typeOnly)
    ) {
      factories.add(importBindingKey(parsed, imported));
    }
  }
  if (!factories.size) return events;

  const bindings = createLexicalBindings(parsed, 0, tree.rootNode);
  const clients = new Set<string>();
  for (const declaration of tree.rootNode.descendantsOfType('variable_declarator')) {
    if (declaration.parent?.firstChild?.text !== 'const') continue;
    const name = declaration.childForFieldName('name');
    const value = declaration.childForFieldName('value');
    if (name?.type !== 'identifier' || value?.type !== 'call_expression') continue;
    const factory = value.childForFieldName('function');
    if (factory?.type !== 'identifier') continue;
    const factoryId = bindings.bindingId(factory, factory.text, true);
    if (!factoryId || !factories.has(factoryId)) continue;
    const clientId = bindings.bindingId(name);
    if (clientId && !bindings.ambiguous(clientId)) clients.add(clientId);
  }

  for (const call of tree.rootNode.descendantsOfType('call_expression')) {
    const method = call.childForFieldName('function');
    if (method?.type !== 'member_expression') continue;
    if (method.childForFieldName('property')?.text !== 'on') continue;
    const receiver = method.childForFieldName('object');
    if (receiver?.type !== 'identifier') continue;
    const clientId = bindings.bindingId(receiver, receiver.text, true);
    if (!clientId || !clients.has(clientId)) continue;

    const args = call.childForFieldName('arguments');
    const event = args?.firstNamedChild;
    if (event?.type !== 'string' || !event.nextNamedSibling) continue;

    const eventName = decodeStringLiteral(event.text);
    if (eventName !== null) events.add(eventName);
  }

  return events;
}

function findPythonSenderEvents(tree: Parser.Tree, source: string, filePath: string): Set<string> {
  const root = tree.rootNode;
  const events = new Set<string>();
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
    const owner = lookupLexicalName(scope, ref.text, { scopes }, {
      purpose: 'value', position: { startLine: row + 1, startCol: column },
    });
    if (!owner.scope || !owner.claims.length || !owner.claims.every(c => c.kind === 'import')) continue;
    const imports = qualified ? modules : constructors;
    if (!imports.has(bindingKey(owner.scope.id, ref.text))) continue;
    const start = assignment.startPosition;
    assignments.add(`${start.row + 1}:${start.column}`);
  }

  for (const call of root.descendantsOfType('call')) {
    const method = call.childForFieldName('function');
    if (method?.type !== 'attribute') continue;
    if (method.childForFieldName('attribute')?.text !== 'emit') continue;

    const receiver = method.childForFieldName('object');
    if (receiver?.type !== 'identifier') continue;
    const { row, column } = receiver.startPosition;
    const scope = positions.atPosition(filePath, row + 1, column);
    if (!scope) continue;
    const owner = lookupLexicalName(scope, receiver.text, { scopes }, {
      purpose: 'value', position: { startLine: row + 1, startCol: column },
    });
    const isKnownClient = owner.claims.length > 0 && owner.claims.every(claim =>
      claim.kind === 'binding' && assignments.has(`${claim.range.startLine}:${claim.range.startCol}`)
    );
    if (!isKnownClient) continue;

    const event = call.childForFieldName('arguments')?.firstNamedChild;
    if (event?.type !== 'string' || event.namedChildCount !== 3) continue;

    const [start, content, end] = event.namedChildren;
    if (start.type !== 'string_start' || end.type !== 'string_end') continue;
    if (!['"', "'"].includes(start.text)) continue;
    if (content.type !== 'string_content' || content.namedChildCount !== 0) continue;

    events.add(content.text);
  }

  return events;
}
