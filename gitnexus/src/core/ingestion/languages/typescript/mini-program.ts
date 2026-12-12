import path from 'node:path';
import { EdgeConfidence } from 'gitnexus-shared';
import type { SyntaxNode } from 'tree-sitter';
import type { LexicalBindings } from '../../route-extractors/lexical-bindings.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import { generateId } from '../../../../lib/utils.js';
import { EnclosingCallableIndex } from '../../enclosing-callable.js';
import { decodeIdentifierEscapes } from '../../utils/ecmascript-literals.js';
import { isGlobalName, optionKey } from './request-options.js';

interface NamedSite {
  name: string;
  /** Zero-based, matching EnclosingCallableIndex and the graph's callable spans. */
  line: number;
}
type CallSite = NamedSite & { column: number };
export interface MiniProgramFacts {
  appMethods: NamedSite[];
  calls: CallSite[];
}

function globalCall(call: SyntaxNode | undefined | null, name: string, bindings: LexicalBindings) {
  return isGlobalName(call?.childForFieldName('function'), name, bindings);
}

function appCallback(field: SyntaxNode) {
  if (field.type === 'method_definition') return field;
  const value = field.childForFieldName('value');
  if (value?.type === 'function_expression' || value?.type === 'arrow_function') return value;
}

/** A request inside an App method may be nested in a platform callback. */
export function appMethodAt(call: SyntaxNode, bindings: LexicalBindings) {
  for (let node = call.parent; node; node = node.parent) {
    if (node.parent?.type === 'object' && globalCall(node.parent.parent?.parent, 'App', bindings))
      return appCallback(node);
  }
}

// Resolve overrides within one object before considering separate App registrations.
function registeredMethods(call: SyntaxNode, lineOffset: number) {
  const effective = new Map<string, NamedSite>();
  const settings = call
    .childForFieldName('arguments')
    ?.namedChildren.find((node) => node.type !== 'comment');
  if (settings?.type !== 'object') return effective.values();
  for (const field of settings.namedChildren) {
    if (field.type === 'comment') continue;
    const name = optionKey(field);
    const callback = appCallback(field);
    if (name === undefined) effective.clear();
    else if (callback) effective.set(name, { name, line: callback.startPosition.row + lineOffset });
    else effective.delete(name);
  }
  return effective.values();
}

export function miniProgramFacts(
  calls: readonly SyntaxNode[],
  bindings: LexicalBindings,
  initializer: (name: SyntaxNode) => SyntaxNode | undefined,
  lineOffset: number,
): MiniProgramFacts | undefined {
  const appMethods: NamedSite[] = [];
  const references: CallSite[] = [];
  let registered = false;
  for (const call of calls) {
    const fn = call.childForFieldName('function');
    if (globalCall(call, 'App', bindings)) {
      registered = true;
      appMethods.push(...registeredMethods(call, lineOffset));
      continue;
    }
    const receiver = fn?.childForFieldName('object');
    const name = fn?.childForFieldName('property');
    if (!receiver || name?.type !== 'property_identifier') continue;
    const value = receiver.type === 'identifier' ? initializer(receiver) : receiver;
    if (globalCall(value, 'getApp', bindings))
      references.push({
        name: decodeIdentifierEscapes(name.text),
        line: call.startPosition.row + lineOffset,
        column: call.startPosition.column,
      });
  }
  return registered || references.length ? { appMethods, calls: references } : undefined;
}

type AppMethods = Map<string, { file: string; line: number } | null>;

function indexMiniPrograms(files: readonly { filePath: string; facts: unknown }[]) {
  const apps = new Map<string, AppMethods>();
  const consumers = new Map<string, CallSite[]>();
  const siteFiles = new Set<string>();
  for (const { filePath, facts } of files) {
    const mini = (facts as { mini?: MiniProgramFacts }).mini;
    if (!mini) continue;
    siteFiles.add(filePath);
    if (mini.calls.length) consumers.set(filePath, mini.calls);
    if (!/^app\.(js|ts)$/.test(path.posix.basename(filePath))) continue;
    const dir = path.posix.dirname(filePath);
    const app = apps.get(dir) ?? new Map<string, { file: string; line: number } | null>();
    for (const site of mini.appMethods)
      app.set(site.name, app.has(site.name) ? null : { file: filePath, line: site.line });
    apps.set(dir, app);
  }
  return { apps, consumers, siteFiles };
}

function nearestApp(file: string, apps: ReadonlyMap<string, AppMethods>) {
  let dir = path.posix.dirname(file);
  while (!apps.has(dir)) {
    const parent = path.posix.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return apps.get(dir);
}

/** Bind getApp() to the nearest owning app entry in a multi-project checkout. */
export function linkMiniProgramCalls(
  graph: KnowledgeGraph,
  files: readonly { filePath: string; facts: unknown }[],
) {
  const { apps, consumers, siteFiles } = indexMiniPrograms(files);
  if (!consumers.size || !apps.size) return;
  const spans = new EnclosingCallableIndex(graph, siteFiles);
  for (const [file, calls] of consumers) {
    const app = nearestApp(file, apps);
    if (!app) continue;
    for (const call of calls) {
      const method = app.get(call.name);
      const targetId = method && spans.at(method.file, method.line);
      const sourceId = spans.at(file, call.line);
      if (!targetId || !sourceId || graph.getNode(targetId)?.properties.name !== call.name)
        continue;
      graph.addRelationship({
        id: generateId('CALLS', `${sourceId}->${targetId}@${call.line}:${call.column}`),
        sourceId,
        targetId,
        type: 'CALLS',
        reason: 'mini-program-app',
        confidence: EdgeConfidence.resolvedReference,
      });
    }
  }
}
