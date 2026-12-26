import type { ParsedFile, Range, ReferenceSite, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';

export type MethodResultOrigin = 'receiver' | 'declaring-type' | 'super';
export type AcceptsMethodResultCall = (
  site: ReferenceSite,
  method: SymbolDefinition,
  callerFilePath: string,
  instanceBound: boolean,
) => boolean;

interface InferredMethodResult {
  readonly origin: MethodResultOrigin;
  readonly acceptsCall: AcceptsMethodResultCall;
}

// Facts belong to one resolution run and to the declaration selected for the invocation.
const byWorkspace = new WeakMap<ScopeResolutionIndexes, Map<string, InferredMethodResult>>();

export function registerInferredMethodResult(
  scopes: ScopeResolutionIndexes,
  methodId: string,
  origin: MethodResultOrigin,
  acceptsCall: AcceptsMethodResultCall,
): void {
  let methods = byWorkspace.get(scopes);
  if (!methods) {
    methods = new Map();
    byWorkspace.set(scopes, methods);
  }
  methods.set(methodId, { origin, acceptsCall });
}

/**
 * Which class a `declaring-type` result names for a method found on the owner
 * `declaringId` when the call goes through `receiverId`. A declaring owner that
 * is only copied into the classes that use it (a trait) names a different
 * class for each receiver; `undefined` declines the result.
 */
export type DeclaringTypeResolver = (declaringId: string, receiverId: string) => string | undefined;

const declaringTypeResolvers = new WeakMap<ScopeResolutionIndexes, DeclaringTypeResolver>();

export function registerDeclaringTypeResolver(
  scopes: ScopeResolutionIndexes,
  resolver: DeclaringTypeResolver,
): void {
  declaringTypeResolvers.set(scopes, resolver);
}

/** The class a `declaring-type` result names: the declaring owner itself unless a provider says otherwise. */
export function declaringTypeOf(
  scopes: ScopeResolutionIndexes,
  declaringId: string,
  receiverId: string,
): SymbolDefinition | undefined {
  const resolver = declaringTypeResolvers.get(scopes);
  const id = resolver ? resolver(declaringId, receiverId) : declaringId;
  return id === undefined ? undefined : scopes.defs.get(id);
}

// A provider that read the syntax proves which call produces a receiver whose first token is
// not the first token of its chain (grouping): `outer call range -> head call range`, per file.
const headsByWorkspace = new WeakMap<ScopeResolutionIndexes, Map<string, Range>>();

export function registerReceiverHead(
  scopes: ScopeResolutionIndexes,
  filePath: string,
  outerCall: Range,
  head: Range,
): void {
  let heads = headsByWorkspace.get(scopes);
  if (!heads) {
    heads = new Map();
    headsByWorkspace.set(scopes, heads);
  }
  heads.set(`${filePath}\0${sourceRangeKey(outerCall)}`, head);
}

function sameRange(a: Range, b: Range): boolean {
  return sourceRangeKey(a) === sourceRangeKey(b);
}

export function getInferredMethodResults(
  scopes: ScopeResolutionIndexes,
): ReadonlyMap<string, InferredMethodResult> | undefined {
  return byWorkspace.get(scopes);
}

export type MethodResultLookup = (
  method: SymbolDefinition,
  name: string,
  instanceBound?: boolean,
) => MethodResultOrigin | undefined;

function atOrBefore(line: number, col: number, endLine: number, endCol: number): boolean {
  return line < endLine || (line === endLine && col <= endCol);
}

/** A direct chain shares the receiver's start. An assignment has an enclosing value range. */
function isCallInReceiver(call: ReferenceSite, range: Range, outerSelector?: Range): boolean {
  const at = call.atRange;
  if (outerSelector) {
    const inner = call.nameRange;
    return (
      at.startLine === range.startLine &&
      at.startCol === range.startCol &&
      inner !== undefined &&
      atOrBefore(inner.endLine, inner.endCol, outerSelector.startLine, outerSelector.startCol)
    );
  }
  return (
    atOrBefore(range.startLine, range.startCol, at.startLine, at.startCol) &&
    atOrBefore(at.endLine, at.endCol, range.endLine, range.endCol)
  );
}

/** Only invocations in this receiver or assigned value may establish its method's result. */
export function inferredMethodResultsForFile(scopes: ScopeResolutionIndexes, parsed: ParsedFile) {
  const methods = getInferredMethodResults(scopes);
  if (!methods) return undefined;
  const byName = new Map<string, ReferenceSite[]>();
  const key = (scope: ScopeId, name: string) => `${scope}\0${name}`;
  for (const call of parsed.referenceSites) {
    if (call.kind !== 'call' || !call.explicitReceiver) continue;
    const id = key(call.inScope, call.name);
    const matches = byName.get(id);
    if (matches) matches.push(call);
    else byName.set(id, [call]);
  }
  return (
    scope: ScopeId,
    range: Range | undefined,
    outerSelector?: Range,
    onRejected?: () => void,
  ): MethodResultLookup | undefined => {
    if (!range) return undefined;
    return (method, name, instanceBound = true) => {
      const result = methods.get(method.nodeId);
      if (!result) return undefined;
      const named = byName.get(key(scope, name)) ?? [];
      let producers = named.filter((call) => isCallInReceiver(call, range, outerSelector));
      const head = outerSelector
        ? headsByWorkspace.get(scopes)?.get(`${parsed.filePath}\0${sourceRangeKey(range)}`)
        : undefined;
      // A receiver the provider proved to be wrapped (not shared start): its head call.
      if (producers.length === 0 && head) {
        producers = named.filter((call) => sameRange(call.atRange, head));
      }
      for (const call of producers) {
        if (!result.acceptsCall(call, method, parsed.filePath, instanceBound)) {
          onRejected?.();
          return undefined;
        }
      }
      return producers.length > 0 ? result.origin : undefined;
    };
  };
}
