/**
 * Static Laravel queue and event destination evidence (PHP-owned).
 */
import type { Range } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { walkNamedTree } from '../../utils/ast-helpers.js';
import { asciiLowerCase, type PhpNameContext } from './qualified-function.js';
import { normalizeQualifiedName } from '../../utils/qualified-name.js';
import {
  LARAVEL_EVENT_BROKER,
  laravelEventAddress,
  laravelQueueBroker,
  normalizeLaravelAppRoot,
  type LaravelDestinationSite,
} from '../../frameworks/laravel/destinations.js';
import { connectionIsProvenAsync, type LaravelQueueAppConfig } from './laravel-queue-config.js';
import {
  computePhpNamespaceImportBlocks,
  decodeSafePhpString,
  normalizeLaravelFqn,
  phpNameContextAt,
  resolvePhpClassConstantFqn,
  resolvePhpTypeName,
  type PhpNamespaceImportBlock,
} from './laravel-app-roots.js';
import {
  computePhpNamespaceScopes,
  declaredPhpFunctionFqns,
  matchPhpGlobalFunction,
} from './laravel-view-calls.js';

export const EVENT_FACADE_FQN = 'Illuminate.Support.Facades.Event';
export const EVENT_SERVICE_PROVIDER_BASE =
  'Illuminate.Foundation.Support.Providers.EventServiceProvider';
export const SHOULD_QUEUE_FQN = 'Illuminate.Contracts.Queue.ShouldQueue';
export const QUEUEABLE_TRAIT_FQN = 'Illuminate.Bus.Queueable';
export const DISPATCHABLE_TRAIT_FQN = 'Illuminate.Foundation.Bus.Dispatchable';

export type LaravelDestinationCapture = LaravelDestinationSite & {
  readonly appRoot?: string;
  readonly connection?: string;
  readonly shadowedBy?: readonly string[];
};

export interface LaravelJobHandlerCapture {
  readonly appRoot: string;
  readonly jobFqn: string;
  readonly filePath: string;
  readonly ownerScopeId: string;
  readonly ownerRange: Range;
}

export interface LaravelListenerHandleCapture {
  readonly appRoot: string;
  readonly classFqn: string;
  readonly filePath: string;
  readonly ownerRange: Range;
}

export interface LaravelClassBaseEdge {
  readonly childFqn: string;
  readonly baseFqn: string;
}

export interface LaravelDeclaredClass {
  readonly lowerFqn: string;
  readonly classFqn: string;
}

export interface LaravelAppExtractionContext {
  readonly appRoot: string;
  readonly queueConfig: LaravelQueueAppConfig;
  readonly registeredProviders: ReadonlySet<string>;
  /** Optional normalized (`normalizeLaravelFqn`) job class FQNs known in this app root. */
  readonly knownJobFqns?: ReadonlySet<string>;
  /** Optional ASCII-lowercased backslash function FQNs declared in this app root. */
  readonly declaredFunctions?: ReadonlySet<string>;
}

function classFqn(decl: SyntaxNode, blocks: readonly PhpNamespaceImportBlock[]): string | null {
  const nameNode = decl.childForFieldName('name');
  if (nameNode === null) return null;
  const ctx = phpNameContextAt(decl, blocks);
  const fqn = resolvePhpTypeName(nameNode.text.replace(/^\\+/, ''), ctx);
  return fqn ?? null;
}

function fqnMatchesExact(resolved: string | null, wantFqn: string): boolean {
  if (resolved === null) return false;
  return normalizeLaravelFqn(resolved) === normalizeLaravelFqn(wantFqn);
}

function objectCreationClass(node: SyntaxNode, ctx: PhpNameContext): string | null {
  if (node.type !== 'object_creation_expression') return null;
  const typeNode = node.childForFieldName('type') ?? node.namedChildren[0];
  if (typeNode === null || typeNode === undefined) return null;
  if (typeNode.type !== 'qualified_name' && typeNode.type !== 'name') return null;
  return resolvePhpTypeName(typeNode.text, ctx);
}

function eventClassFromExpr(expr: SyntaxNode | null, ctx: PhpNameContext): string | null {
  if (expr === null) return null;
  if (expr.type === 'object_creation_expression') return objectCreationClass(expr, ctx);
  return resolvePhpClassConstantFqn(expr, ctx);
}

function singleCallArgumentExpr(call: SyntaxNode, expectedParamName?: string): SyntaxNode | null {
  const args = call.childForFieldName('arguments');
  if (args === null || args === undefined) return null;
  const items = args.namedChildren.filter((c) => c !== null && c.type !== 'comment');
  if (items.length !== 1) return null;
  const first = items[0];
  if (first === undefined || first.type !== 'argument') return null;
  if (
    first.children.some((c) => c.type === '...') ||
    first.namedChildren.some((c) => c.type === 'variadic_unpacking')
  ) {
    return null;
  }
  const paramNameNode = first.childForFieldName('name');
  if (
    expectedParamName !== undefined &&
    paramNameNode !== null &&
    paramNameNode.text !== expectedParamName
  ) {
    return null;
  }
  return (
    first.childForFieldName('value') ??
    [...first.namedChildren]
      .reverse()
      .find((c) => c !== null && c.type !== 'comment' && c !== paramNameNode) ??
    null
  );
}

function firstPositionalOrNamedArgExpr(
  call: SyntaxNode,
  expectedParamName: string,
): SyntaxNode | null {
  const args = call.childForFieldName('arguments');
  if (args === null || args === undefined) return null;
  const items = args.namedChildren.filter((c) => c !== null && c.type !== 'comment');
  if (items.length === 0) return null;
  for (const item of items) {
    if (item.type !== 'argument') return null;
    if (
      item.children.some((c) => c.type === '...') ||
      item.namedChildren.some((c) => c.type === 'variadic_unpacking')
    ) {
      return null;
    }
  }
  const named = items.find((a) => a.childForFieldName('name')?.text === expectedParamName);
  const firstItem = items[0];
  const target =
    named ??
    (firstItem !== undefined && firstItem.childForFieldName('name') === null
      ? firstItem
      : undefined);
  if (target === undefined) return null;
  const paramNameNode = target.childForFieldName('name');
  return (
    target.childForFieldName('value') ??
    [...target.namedChildren]
      .reverse()
      .find((c) => c !== null && c.type !== 'comment' && c !== paramNameNode) ??
    null
  );
}

interface FluentDispatchBindings {
  readonly ok: boolean;
  readonly onQueue: string | null;
  readonly onConnection: string | null;
}

/**
 * Last effective `onQueue` / `onConnection` after the dispatch call; any
 * non-literal, variadic/unpacked, wrong-arity, or mismatched-named-argument call
 * invalidates the entire chain.
 */
function fluentBindingsFromChain(dispatchCall: SyntaxNode): FluentDispatchBindings {
  let onQueue: string | null = null;
  let onConnection: string | null = null;
  let prev: SyntaxNode = dispatchCall;
  let current: SyntaxNode | null = dispatchCall.parent;
  while (
    current !== null &&
    (current.type === 'member_call_expression' ||
      current.type === 'nullsafe_member_call_expression')
  ) {
    const receiver = current.childForFieldName('object') ?? current.namedChildren[0];
    if (receiver === null || receiver.id !== prev.id) break;
    const nameNode = current.childForFieldName('name');
    const methodLower = asciiLowerCase(nameNode?.text ?? '');
    if (methodLower === 'onqueue') {
      const lit = decodeSafePhpString(singleCallArgumentExpr(current, 'queue'));
      if (lit === null) return { ok: false, onQueue: null, onConnection: null };
      onQueue = lit;
    } else if (methodLower === 'onconnection') {
      const lit = decodeSafePhpString(singleCallArgumentExpr(current, 'connection'));
      if (lit === null) return { ok: false, onQueue: null, onConnection: null };
      onConnection = lit;
    }
    prev = current;
    current = current.parent;
  }
  return { ok: true, onQueue, onConnection };
}

function enclosingCallableRange(node: SyntaxNode): Range | undefined {
  let current: SyntaxNode | null = node.parent;
  while (current !== null) {
    if (current.type === 'method_declaration' || current.type === 'function_declaration') {
      return ownerRangeForCallable(current);
    }
    current = current.parent;
  }
  return undefined;
}

function directHandleMethod(decl: SyntaxNode): SyntaxNode | undefined {
  return classBodyMembers(decl).find((m) => {
    if (m.type !== 'method_declaration') return false;
    const n = m.childForFieldName('name');
    return n !== null && asciiLowerCase(n.text) === 'handle';
  });
}

function handleMethodRangeForClassFqn(
  root: SyntaxNode,
  listenerFqn: string,
  blocks: readonly PhpNamespaceImportBlock[],
): Range | undefined {
  for (const decl of root.descendantsOfType(['class_declaration'])) {
    const fqn = classFqn(decl, blocks);
    if (fqn === null || !fqnMatchesExact(fqn, listenerFqn)) continue;
    const handle = directHandleMethod(decl);
    if (handle !== undefined) return ownerRangeForCallable(handle);
    return ownerRangeForCallable(decl);
  }
  return undefined;
}

function isSyncDispatchMethod(name: string): boolean {
  const lower = asciiLowerCase(name);
  return (
    lower === 'dispatchsync' ||
    lower === 'dispatch_sync' ||
    lower === 'dispatchnow' ||
    lower === 'dispatch_now'
  );
}

function jobClassFromDispatch(call: SyntaxNode, ctx: PhpNameContext): string | null {
  if (call.type !== 'scoped_call_expression') return null;
  const scope = call.childForFieldName('scope') ?? call.namedChildren[0];
  const name = call.childForFieldName('name');
  if (name === null || isSyncDispatchMethod(name.text)) return null;
  const methodLower = asciiLowerCase(name.text);
  if (methodLower !== 'dispatch' && methodLower !== 'dispatchafterresponse') return null;
  if (scope === null) return null;
  if (scope.type === 'qualified_name' || scope.type === 'name') {
    return resolvePhpTypeName(scope.text, ctx);
  }
  return null;
}

function classBodyMembers(decl: SyntaxNode): SyntaxNode[] {
  const body = decl.namedChildren.find((c) => c?.type === 'declaration_list');
  if (body !== null && body !== undefined) return body.namedChildren.filter((c) => c !== null);
  return decl.namedChildren.filter((c) => c !== null);
}

function resolvedBaseClassFqn(decl: SyntaxNode, ctx: PhpNameContext): string | null {
  for (const child of decl.namedChildren) {
    if (child === null || child.type !== 'base_clause') continue;
    const nameNode = child.firstNamedChild;
    if (nameNode === null) return null;
    if (nameNode.type !== 'qualified_name' && nameNode.type !== 'name') return null;
    return resolvePhpTypeName(nameNode.text, ctx);
  }
  return null;
}

function traitFqnsFromBodyMember(member: SyntaxNode, ctx: PhpNameContext): string[] {
  if (member.type === 'use_declaration') {
    const out: string[] = [];
    for (const child of member.namedChildren) {
      if (child === null || (child.type !== 'qualified_name' && child.type !== 'name')) continue;
      const resolved = resolvePhpTypeName(child.text, ctx);
      if (resolved !== null) out.push(resolved);
    }
    return out;
  }
  if (member.type !== 'trait_use_declaration') return [];
  const out: string[] = [];
  for (const clause of member.namedChildren) {
    if (clause === null || clause.type !== 'trait_use_clause') continue;
    const resolved = resolvePhpTypeName(clause.text, ctx);
    if (resolved !== null) out.push(resolved);
  }
  return out;
}

function classUsesTraitFqn(decl: SyntaxNode, wantFqn: string, ctx: PhpNameContext): boolean {
  for (const child of classBodyMembers(decl)) {
    if (child === null) continue;
    for (const resolved of traitFqnsFromBodyMember(child, ctx)) {
      if (fqnMatchesExact(resolved, wantFqn)) return true;
    }
  }
  return false;
}

function classImplementsFqn(decl: SyntaxNode, wantFqn: string, ctx: PhpNameContext): boolean {
  const implementsClause =
    decl.childForFieldName('interfaces') ??
    decl.namedChildren.find((c) => c?.type === 'class_interface_clause');
  if (implementsClause === null || implementsClause === undefined) return false;
  for (const child of implementsClause.namedChildren) {
    if (child === null) continue;
    if (child.type !== 'qualified_name' && child.type !== 'name') continue;
    if (fqnMatchesExact(resolvePhpTypeName(child.text, ctx), wantFqn)) return true;
  }
  return false;
}

function isQueueJobClass(decl: SyntaxNode, ctx: PhpNameContext): boolean {
  if (classImplementsFqn(decl, SHOULD_QUEUE_FQN, ctx)) return true;
  return (
    classUsesTraitFqn(decl, QUEUEABLE_TRAIT_FQN, ctx) &&
    classUsesTraitFqn(decl, DISPATCHABLE_TRAIT_FQN, ctx)
  );
}

function isRegisteredEventServiceProvider(
  decl: SyntaxNode,
  blocks: readonly PhpNamespaceImportBlock[],
  registered: ReadonlySet<string>,
  ctx: PhpNameContext,
): boolean {
  const fqn = classFqn(decl, blocks);
  if (fqn === null) return false;
  if (!registered.has(normalizeLaravelFqn(fqn))) return false;
  const base = resolvedBaseClassFqn(decl, ctx);
  return fqnMatchesExact(base, EVENT_SERVICE_PROVIDER_BASE);
}

function listenArrayFromClass(decl: SyntaxNode): SyntaxNode | null {
  for (const member of classBodyMembers(decl)) {
    if (member.type === 'property_declaration') {
      const element = member.descendantsOfType('property_element')[0];
      const varNode = element?.childForFieldName('name');
      const propName = varNode?.text.replace(/^\$/, '');
      if (propName === 'listen') {
        const value = element?.childForFieldName('default_value');
        return value?.type === 'array_creation_expression' ? value : null;
      }
    }
  }
  return null;
}

function parseListenMap(
  arrayNode: SyntaxNode | null,
  ctx: PhpNameContext,
): { eventFqn: string; listeners: string[] }[] {
  if (arrayNode === null) return [];
  const out: { eventFqn: string; listeners: string[] }[] = [];
  for (const el of arrayNode.namedChildren) {
    if (el === null || el.type !== 'array_element_initializer') continue;
    const keyNode = el.childForFieldName('key') ?? el.firstNamedChild;
    const eventFqn = eventClassFromExpr(keyNode, ctx);
    if (eventFqn === null) continue;
    const valueNode =
      el.childForFieldName('value') ?? el.namedChildren.find((c) => c !== null && c !== keyNode);
    if (valueNode?.type !== 'array_creation_expression') continue;
    const listeners: string[] = [];
    for (const sub of valueNode.namedChildren) {
      if (sub === null || sub.type !== 'array_element_initializer') continue;
      const listenerExpr = sub.childForFieldName('value') ?? sub.firstNamedChild;
      const listener =
        listenerExpr === null || listenerExpr === undefined
          ? null
          : eventClassFromExpr(listenerExpr, ctx);
      if (listener !== null) listeners.push(listener);
    }
    if (listeners.length > 0) out.push({ eventFqn, listeners });
  }
  return out;
}

function ownerRangeForCallable(decl: SyntaxNode): Range {
  return {
    startLine: decl.startPosition.row + 1,
    startCol: decl.startPosition.column,
    endLine: decl.endPosition.row + 1,
    endCol: decl.endPosition.column,
  };
}

function resolvesEventFacade(scope: SyntaxNode, ctx: PhpNameContext): boolean {
  if (scope.type !== 'qualified_name' && scope.type !== 'name') return false;
  return fqnMatchesExact(resolvePhpTypeName(scope.text, ctx), EVENT_FACADE_FQN);
}

export interface LaravelDestinationExtraction {
  readonly sites: readonly LaravelDestinationCapture[];
  readonly jobHandlers: readonly LaravelJobHandlerCapture[];
  readonly listenerHandles: readonly LaravelListenerHandleCapture[];
  readonly declaredJobFqns: readonly string[];
  readonly declaredClasses: readonly LaravelDeclaredClass[];
  readonly classBases: readonly LaravelClassBaseEdge[];
  readonly declaredFunctions: readonly string[];
}

export function extractLaravelDestinationFacts(
  root: SyntaxNode,
  filePath: string,
  ctx: LaravelAppExtractionContext,
): LaravelDestinationExtraction {
  const blocks = computePhpNamespaceImportBlocks(root);
  const viewScopes = computePhpNamespaceScopes(root);
  const declaredFunctions = declaredPhpFunctionFqns(viewScopes);
  const appRoot = normalizeLaravelAppRoot(ctx.appRoot);
  const { queueConfig, registeredProviders, knownJobFqns, declaredFunctions: knownFnSet } = ctx;

  const sites: LaravelDestinationCapture[] = [];
  const jobHandlers: LaravelJobHandlerCapture[] = [];
  const listenerHandles: LaravelListenerHandleCapture[] = [];
  const declaredJobFqns: string[] = [];
  const declaredClasses: LaravelDeclaredClass[] = [];
  const classBases: LaravelClassBaseEdge[] = [];
  const recordedDispatchRoots = new Set<string>();
  const ctxAt = (node: SyntaxNode) => phpNameContextAt(node, blocks);

  const recordJobPublish = (
    rootDispatch: SyntaxNode,
    jobFqn: string,
    queueName: string,
    connection: string,
  ): void => {
    if (knownJobFqns !== undefined && !knownJobFqns.has(normalizeLaravelFqn(jobFqn))) return;
    if (!connectionIsProvenAsync(connection, queueConfig)) return;
    const rootKey = `${rootDispatch.startPosition.row}:${rootDispatch.startPosition.column}`;
    if (recordedDispatchRoots.has(rootKey)) return;
    recordedDispatchRoots.add(rootKey);
    sites.push({
      role: 'producer',
      filePath,
      appRoot,
      connection,
      ownerScopeId: `${filePath}:job-publish:${rootDispatch.startPosition.row}`,
      ownerRange: enclosingCallableRange(rootDispatch),
      broker: laravelQueueBroker(appRoot, connection),
      address: queueName,
      edgeReason: `laravel-queue:publish:${normalizeQualifiedName(jobFqn)}`,
    });
  };

  walkNamedTree(root, (node) => {
    const localCtx = ctxAt(node);
    if (node.type === 'function_call_expression') {
      const name =
        node.childForFieldName('function') ??
        node.childForFieldName('name') ??
        node.namedChildren.find((c) => c?.type === 'name');
      if (name !== null) {
        const raw = name.text.trim();
        if (raw.startsWith('\\') || !raw.includes('\\')) {
          const globalMatch = matchPhpGlobalFunction(name, 'event', viewScopes, knownFnSet);
          if (globalMatch !== null) {
            const eventFqn = eventClassFromExpr(
              firstPositionalOrNamedArgExpr(node, 'event'),
              localCtx,
            );
            if (eventFqn !== null) {
              sites.push({
                role: 'producer',
                filePath,
                appRoot,
                ownerScopeId: `${filePath}:event:${node.startPosition.row}`,
                ownerRange: enclosingCallableRange(node),
                broker: LARAVEL_EVENT_BROKER,
                address: laravelEventAddress(appRoot, normalizeQualifiedName(eventFqn)),
                edgeReason: 'laravel-event:dispatch',
                shadowedBy: globalMatch.shadowedBy,
              });
            }
          }
        }
      }
    }

    if (node.type === 'scoped_call_expression') {
      const jobFqn = jobClassFromDispatch(node, localCtx);
      if (jobFqn !== null) {
        const fluent = fluentBindingsFromChain(node);
        if (fluent.ok && fluent.onQueue !== null) {
          const connection = fluent.onConnection ?? queueConfig.defaultConnection;
          if (connection !== null) recordJobPublish(node, jobFqn, fluent.onQueue, connection);
        }
      }

      const scope = node.childForFieldName('scope');
      const method = node.childForFieldName('name');
      if (
        scope !== null &&
        method !== null &&
        asciiLowerCase(method.text) === 'dispatch' &&
        resolvesEventFacade(scope, localCtx)
      ) {
        const eventFqn = eventClassFromExpr(firstPositionalOrNamedArgExpr(node, 'event'), localCtx);
        if (eventFqn !== null) {
          sites.push({
            role: 'producer',
            filePath,
            appRoot,
            ownerScopeId: `${filePath}:event-facade:${node.startPosition.row}`,
            ownerRange: enclosingCallableRange(node),
            broker: LARAVEL_EVENT_BROKER,
            address: laravelEventAddress(appRoot, normalizeQualifiedName(eventFqn)),
            edgeReason: 'laravel-event:facade-dispatch',
          });
        }
      }
    }
  });

  for (const decl of root.descendantsOfType(['class_declaration'])) {
    const localCtx = ctxAt(decl);
    const fqn = classFqn(decl, blocks);
    if (fqn === null) continue;
    const norm = normalizeQualifiedName(fqn);
    const lowerFqn = normalizeLaravelFqn(fqn);
    declaredClasses.push({ lowerFqn, classFqn: norm });
    const baseFqn = resolvedBaseClassFqn(decl, localCtx);
    if (baseFqn !== null) {
      classBases.push({ childFqn: lowerFqn, baseFqn: normalizeLaravelFqn(baseFqn) });
    }

    const isJob = isQueueJobClass(decl, localCtx);
    if (isJob) declaredJobFqns.push(lowerFqn);

    if (isRegisteredEventServiceProvider(decl, blocks, registeredProviders, localCtx)) {
      const listen = listenArrayFromClass(decl);
      if (listen !== null) {
        for (const entry of parseListenMap(listen, localCtx)) {
          const address = laravelEventAddress(appRoot, normalizeQualifiedName(entry.eventFqn));
          for (const listener of entry.listeners) {
            const listenerRange =
              handleMethodRangeForClassFqn(root, listener, blocks) ?? ownerRangeForCallable(decl);
            sites.push({
              role: 'consumer',
              filePath,
              appRoot,
              ownerScopeId: `${filePath}:${norm}:listen:${listener}`,
              ownerRange: listenerRange,
              broker: LARAVEL_EVENT_BROKER,
              address,
              edgeReason: `laravel-event:listen:${normalizeQualifiedName(listener)}`,
            });
          }
        }
      }
    }

    const handle = directHandleMethod(decl);
    if (handle === undefined) continue;
    listenerHandles.push({
      appRoot,
      classFqn: norm,
      filePath,
      ownerRange: ownerRangeForCallable(handle),
    });
    if (isJob) {
      jobHandlers.push({
        appRoot,
        jobFqn: norm,
        filePath,
        ownerScopeId: `${filePath}:${norm}:handle`,
        ownerRange: ownerRangeForCallable(handle),
      });
    }
  }

  return {
    sites,
    jobHandlers,
    listenerHandles,
    declaredJobFqns,
    declaredClasses,
    classBases,
    declaredFunctions,
  };
}

export function linkLaravelJobHandlers(
  sites: readonly LaravelDestinationCapture[],
  handlers: readonly LaravelJobHandlerCapture[],
  knownJobFqnsByRoot?: ReadonlyMap<string, ReadonlySet<string>>,
): LaravelDestinationCapture[] {
  const verifiedSites: LaravelDestinationCapture[] = [];
  const publishByDest = new Map<
    string,
    {
      broker: string;
      connection: string;
      queue: string;
      appRoot: string;
      jobFqn: string;
      jobKey: string;
    }
  >();

  for (const site of sites) {
    if (site.role !== 'producer' || !site.edgeReason.startsWith('laravel-queue:publish:')) {
      verifiedSites.push(site);
      continue;
    }
    const jobFqn = site.edgeReason.slice('laravel-queue:publish:'.length);
    const jobKey = normalizeLaravelFqn(jobFqn);
    const appRoot = normalizeLaravelAppRoot(site.appRoot ?? '');
    if (knownJobFqnsByRoot !== undefined) {
      const known = knownJobFqnsByRoot.get(appRoot);
      if (known === undefined || !known.has(jobKey)) continue;
    }
    verifiedSites.push(site);
    if (site.address === undefined) continue;
    const connection = site.connection ?? site.broker;
    publishByDest.set(`${appRoot}\0${jobKey}\0${connection}\0${site.address}`, {
      broker: site.broker,
      connection,
      queue: site.address,
      appRoot,
      jobFqn,
      jobKey,
    });
  }

  const linked: LaravelDestinationCapture[] = [...verifiedSites];
  for (const handler of handlers) {
    const handlerRoot = normalizeLaravelAppRoot(handler.appRoot);
    const handlerJobKey = normalizeLaravelFqn(handler.jobFqn);
    for (const publish of publishByDest.values()) {
      if (publish.appRoot !== handlerRoot || publish.jobKey !== handlerJobKey) continue;
      linked.push({
        role: 'consumer',
        filePath: handler.filePath,
        appRoot: handlerRoot,
        connection: publish.connection,
        ownerScopeId: handler.ownerScopeId,
        ownerRange: handler.ownerRange,
        broker: publish.broker,
        address: publish.queue,
        edgeReason: `laravel-queue:handle:${handler.jobFqn}:${publish.connection}:${publish.queue}`,
      });
    }
  }
  return linked;
}
