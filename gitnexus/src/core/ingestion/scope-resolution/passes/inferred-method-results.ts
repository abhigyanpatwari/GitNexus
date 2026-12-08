import type { ParsedFile, Range, ReferenceSite, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';

export type MethodResultOrigin = 'receiver' | 'declaring-type' | 'super';
export type AcceptsMethodResultCall = (
  site: ReferenceSite,
  method: SymbolDefinition,
  callerFilePath: string,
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

export function getInferredMethodResults(
  scopes: ScopeResolutionIndexes,
): ReadonlyMap<string, InferredMethodResult> | undefined {
  return byWorkspace.get(scopes);
}

export type MethodResultLookup = (
  method: SymbolDefinition,
  name: string,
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
    return (method, name) => {
      const result = methods.get(method.nodeId);
      if (!result) return undefined;
      let found = false;
      for (const call of byName.get(key(scope, name)) ?? []) {
        if (!isCallInReceiver(call, range, outerSelector)) continue;
        if (!result.acceptsCall(call, method, parsed.filePath)) {
          onRejected?.();
          return undefined;
        }
        found = true;
      }
      return found ? result.origin : undefined;
    };
  };
}
