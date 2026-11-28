import { glob } from 'glob';
import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import Python from 'tree-sitter-python';
import { createIgnoreFilter } from '../../../config/ignore-service.js';
import { createTreeReleaser } from '../../tree-sitter/native-tree-release.js';
import { getTreeSitterBufferSize } from '../../ingestion/constants.js';
import { typescriptProvider } from '../../ingestion/languages/typescript.js';
import { createLexicalBindings, importBindingKey } from '../../ingestion/route-extractors/lexical-bindings.js';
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
        ? findPythonSenderEvents(tree.rootNode)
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

    const literal = event.firstNamedChild;
    if (event.namedChildCount === 1 && literal?.type === 'string_fragment') {
      events.add(literal.text);
    }
  }

  return events;
}

function findPythonSocketIoClients(root: import('tree-sitter').SyntaxNode): Set<string> {
  const modules = new Set<string>();
  const clients = new Set<string>();

  for (const statement of root.namedChildren) {
    if (statement.type === 'import_statement') {
      for (const item of statement.namedChildren) {
        if (item.text === 'socketio') modules.add('socketio');
        if (item.type === 'aliased_import' && item.childForFieldName('name')?.text === 'socketio') {
          const alias = item.childForFieldName('alias');
          if (alias) modules.add(alias.text);
        }
      }
      continue;
    }

    const assignment = statement.firstNamedChild;
    if (statement.type !== 'expression_statement' || assignment?.type !== 'assignment') continue;

    const target = assignment.childForFieldName('left');
    const value = assignment.childForFieldName('right');
    if (target?.type !== 'identifier') continue;

    clients.delete(target.text);
    if (value?.type !== 'call') continue;

    const constructor = value.childForFieldName('function');
    if (constructor?.type !== 'attribute') continue;

    const moduleName = constructor.childForFieldName('object')?.text;
    const className = constructor.childForFieldName('attribute')?.text;
    if (moduleName && modules.has(moduleName) && (className === 'AsyncClient' || className === 'Client')) {
      clients.add(target.text);
    }
  }

  return clients;
}


function isPythonParameter(node: import('tree-sitter').SyntaxNode, name: string): boolean {
  for (let child = node; child.parent; child = child.parent) {
    const scope = child.parent;
    if (scope.type !== 'function_definition' && scope.type !== 'lambda') continue;
    if (scope.childForFieldName('body')?.id !== child.id) continue;

    const parameters = scope.childForFieldName('parameters');
    for (const parameter of parameters?.namedChildren ?? []) {
      const binding = parameter.childForFieldName('name') ?? parameter.firstNamedChild ?? parameter;
      const identifier = binding.type === 'identifier' ? binding : binding.firstNamedChild;
      if (identifier?.type === 'identifier' && identifier.text === name) return true;
    }
  }
  return false;
}

function findPythonSenderEvents(root: import('tree-sitter').SyntaxNode): Set<string> {
  const clients = findPythonSocketIoClients(root);
  const events = new Set<string>();

  for (const call of root.descendantsOfType('call')) {
    const method = call.childForFieldName('function');
    if (method?.type !== 'attribute') continue;
    if (method.childForFieldName('attribute')?.text !== 'emit') continue;

    const receiver = method.childForFieldName('object');
    if (receiver?.type !== 'identifier' || !clients.has(receiver.text)) continue;
    if (isPythonParameter(call, receiver.text)) continue;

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
