import type { ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  registerInferredMethodResult,
  type MethodResultOrigin,
} from '../../scope-resolution/passes/inferred-method-results.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { computePythonArityMetadata } from './arity-metadata.js';
import { definitionIdPosition } from '../../scope-resolution/utils/definition-id.js';
import {
  classifyPythonBoundReceiver,
  hasPythonProvenCallShape,
  pythonImplicitMethodResult,
  isPythonStaticLikeMethod,
} from './receiver-binding.js';

type PositionTuple = readonly [line: number, column: number];
// A position alone is the original receiver-return encoding. Other results
// travel with the same declaration provenance and call-shape evidence.
type MethodResultTuple =
  | PositionTuple
  | readonly [number, number, Exclude<MethodResultOrigin, 'receiver'>];
type CallShapeTuple = readonly [line: number, column: number, positionalCount: number];
type CapacityTuple = readonly [line: number, column: number, capacity: number];
type LineMapper = (line: number) => number;

/**
 * Python-private argument evidence for subtype dispatch and inferred method results.
 * They stay opaque on `ParsedFile.captureSideChannel`; the public reference and
 * definition schemas intentionally do not gain Python argument-binding fields.
 */
export interface PythonSubtypeDispatchSideChannel {
  readonly kind: 'python-subtype-dispatch';
  readonly simplePositionalCalls: readonly CallShapeTuple[];
  readonly memberPositionalCalls?: readonly CallShapeTuple[];
  readonly receiverReturnMethods?: readonly MethodResultTuple[];
  readonly positionalCapacities: readonly CapacityTuple[];
}

const simplePositionalCallsByFile = new Map<string, Map<string, number>>();
const memberPositionalCallsByFile = new Map<string, Map<string, number>>();
const receiverReturnMethodsByFile = new Map<string, Map<string, MethodResultOrigin>>();
const positionalCapacitiesByFile = new Map<string, Map<string, number>>();

/** Shared by every Python capture side channel so capture and replay key
 * positions identically. */
export const positionKey = (line: number, column: number): string => `${line}:${column}`;

const nodePosition = (node: SyntaxNode, mapLine?: LineMapper): PositionTuple => {
  const line = node.startPosition.row + 1;
  return [mapLine?.(line) ?? line, node.startPosition.column];
};

/** Reset one file before a fresh capture or a worker snapshot restore. */
export function beginPythonSubtypeDispatchCapture(filePath: string): void {
  simplePositionalCallsByFile.delete(filePath);
  memberPositionalCallsByFile.delete(filePath);
  receiverReturnMethodsByFile.delete(filePath);
  positionalCapacitiesByFile.delete(filePath);
}

/** Record calls whose arguments are all ordinary positional expressions. */
export function recordPythonSimplePositionalCall(
  filePath: string,
  callNode: SyntaxNode,
  positionalCount: number,
  mapLine?: LineMapper,
  selector?: SyntaxNode,
): void {
  const record = (files: Map<string, Map<string, number>>, node: SyntaxNode) => {
    const [line, column] = nodePosition(node, mapLine);
    let sites = files.get(filePath);
    if (!sites) {
      sites = new Map();
      files.set(filePath, sites);
    }
    sites.set(positionKey(line, column), positionalCount);
  };
  record(simplePositionalCallsByFile, callNode);
  // Chained calls can start at the same column. Each selector has its own position.
  if (selector) record(memberPositionalCallsByFile, selector);
}

function parameterBindingNode(parameter: SyntaxNode): SyntaxNode {
  if (
    parameter.type === 'typed_parameter' ||
    parameter.type === 'default_parameter' ||
    parameter.type === 'typed_default_parameter'
  ) {
    return parameter.childForFieldName('name') ?? parameter.firstNamedChild ?? parameter;
  }
  return parameter;
}

function sameNodePosition(left: SyntaxNode, right: SyntaxNode): boolean {
  return (
    left.startPosition.row === right.startPosition.row &&
    left.startPosition.column === right.startPosition.column &&
    left.endPosition.row === right.endPosition.row &&
    left.endPosition.column === right.endPosition.column
  );
}

/**
 * Count parameters that can receive ordinary positional arguments after
 * Python's descriptor-bound receiver is removed. `*args` and any required
 * keyword-only parameter are deliberately unknown: this successor proves
 * fixed positional calls only.
 */
function positionalCapacity(fnNode: SyntaxNode): number | undefined {
  const parameters = fnNode.childForFieldName('parameters');
  if (parameters === null) return undefined;
  const receiver = classifyPythonBoundReceiver(fnNode)?.parameter;
  // Plain class functions still receive the instance even with no declared
  // receiver slot. Without that slot, a zero-argument call is not proven safe.
  if (receiver === undefined && !isPythonStaticLikeMethod(fnNode)) return undefined;
  let capacity = 0;
  let keywordOnly = false;

  for (const parameter of parameters.namedChildren) {
    if (parameter === null || parameter.type === 'comment') continue;
    if (receiver !== undefined && sameNodePosition(parameter, receiver)) continue;

    const binding = parameterBindingNode(parameter);
    if (binding.type === 'positional_separator') continue;
    if (binding.type === 'keyword_separator') {
      keywordOnly = true;
      continue;
    }
    if (binding.type === 'dictionary_splat_pattern') break;
    if (binding.type === 'list_splat_pattern') return undefined;
    if (
      binding.type !== 'identifier' &&
      parameter.type !== 'default_parameter' &&
      parameter.type !== 'typed_parameter' &&
      parameter.type !== 'typed_default_parameter'
    ) {
      return undefined;
    }
    if (keywordOnly) {
      if (parameter.type !== 'default_parameter' && parameter.type !== 'typed_default_parameter') {
        return undefined;
      }
      continue;
    }
    capacity++;
  }
  return capacity;
}

/** Record a method's exact fixed positional capacity when the AST proves it. */
export function recordPythonSubtypeMethodShape(
  filePath: string,
  fnNode: SyntaxNode,
  mapLine?: LineMapper,
): void {
  // An unknown decorator may replace the function or mark it abstract, so
  // its parameter list cannot prove a concrete subtype dispatch target.
  if (!hasPythonProvenCallShape(fnNode)) return;
  const [line, column] = nodePosition(fnNode, mapLine);
  const origin = pythonImplicitMethodResult(
    fnNode,
    (init) =>
      positionalCapacity(init) !== undefined &&
      computePythonArityMetadata(init).requiredParameterCount === 0,
  );
  if (origin) {
    let methods = receiverReturnMethodsByFile.get(filePath);
    if (!methods) {
      methods = new Map();
      receiverReturnMethodsByFile.set(filePath, methods);
    }
    methods.set(positionKey(line, column), origin);
  }
  const capacity = positionalCapacity(fnNode);
  if (capacity === undefined) return;
  let capacities = positionalCapacitiesByFile.get(filePath);
  if (capacities === undefined) {
    capacities = new Map<string, number>();
    positionalCapacitiesByFile.set(filePath, capacities);
  }
  capacities.set(positionKey(line, column), capacity);
}

function parsePositionKey(key: string): PositionTuple | undefined {
  const match = /^(\d+):(\d+)$/.exec(key);
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2])];
}

/** Snapshot one worker file into structured-clone-safe plain data. */
export function collectPythonSubtypeDispatchSideChannel(
  filePath: string,
): PythonSubtypeDispatchSideChannel | undefined {
  const snapshotCounts = (files: Map<string, Map<string, number>>): CallShapeTuple[] => {
    const entries: CallShapeTuple[] = [];
    for (const [key, count] of files.get(filePath) ?? []) {
      const position = parsePositionKey(key);
      if (position !== undefined) entries.push([position[0], position[1], count]);
    }
    return entries;
  };
  const callSites = snapshotCounts(simplePositionalCallsByFile);
  const memberCalls = snapshotCounts(memberPositionalCallsByFile);
  const capacities = snapshotCounts(positionalCapacitiesByFile);
  const receiverReturnMethods: MethodResultTuple[] = [];
  for (const [key, origin] of receiverReturnMethodsByFile.get(filePath) ?? []) {
    const position = parsePositionKey(key);
    if (position)
      receiverReturnMethods.push(origin === 'receiver' ? position : [...position, origin]);
  }
  if (!callSites.length && !capacities.length && !receiverReturnMethods.length) return undefined;
  return {
    kind: 'python-subtype-dispatch',
    simplePositionalCalls: callSites,
    ...(receiverReturnMethods.length ? { receiverReturnMethods } : {}),
    ...(memberCalls.length > 0 ? { memberPositionalCalls: memberCalls } : {}),
    positionalCapacities: capacities,
  };
}

/** Restore worker/cache facts without reparsing source on the main thread. */
export function applyPythonSubtypeDispatchSideChannel(parsed: ParsedFile): void {
  beginPythonSubtypeDispatchCapture(parsed.filePath);
  const data = parsed.captureSideChannel as PythonSubtypeDispatchSideChannel | undefined;
  if (
    data === undefined ||
    data === null ||
    typeof data !== 'object' ||
    data.kind !== 'python-subtype-dispatch' ||
    !Array.isArray(data.simplePositionalCalls) ||
    !Array.isArray(data.positionalCapacities)
  ) {
    return;
  }

  const restoreCounts = (
    entries: readonly CallShapeTuple[],
    files: Map<string, Map<string, number>>,
  ) => {
    const sites = new Map<string, number>();
    for (const position of entries) {
      if (Array.isArray(position) && validCallShape(position))
        sites.set(positionKey(position[0], position[1]), position[2]);
    }
    if (sites.size > 0) files.set(parsed.filePath, sites);
  };
  restoreCounts(data.simplePositionalCalls, simplePositionalCallsByFile);
  if (Array.isArray(data.memberPositionalCalls))
    restoreCounts(data.memberPositionalCalls, memberPositionalCallsByFile);
  restoreMethodResults(parsed.filePath, data.receiverReturnMethods);
  restoreCounts(data.positionalCapacities, positionalCapacitiesByFile);
}

function restoreMethodResults(filePath: string, entries?: readonly MethodResultTuple[]): void {
  if (!Array.isArray(entries)) return;
  const methods = new Map<string, MethodResultOrigin>();
  for (const entry of entries) {
    if (!Array.isArray(entry) || !validPosition(entry.slice(0, 2))) continue;
    const [line, column, origin] = entry;
    if (entry.length === 2) methods.set(positionKey(line, column), 'receiver');
    else if (entry.length === 3 && (origin === 'declaring-type' || origin === 'super')) {
      methods.set(positionKey(line, column), origin);
    }
  }
  if (methods.size) receiverReturnMethodsByFile.set(filePath, methods);
}

function validPosition(value: readonly number[]): value is PositionTuple {
  return (
    value.length === 2 &&
    Number.isInteger(value[0]) &&
    value[0]! > 0 &&
    Number.isInteger(value[1]) &&
    value[1]! >= 0
  );
}

function validCallShape(value: readonly number[]): value is CallShapeTuple {
  return validPosition(value.slice(0, 2)) && Number.isInteger(value[2]) && value[2]! >= 0;
}

export function pythonSubtypeCallPositionalCount(
  filePath: string,
  range: { readonly startLine: number; readonly startCol: number },
): number | undefined {
  return simplePositionalCallsByFile
    .get(filePath)
    ?.get(positionKey(range.startLine, range.startCol));
}

/** Capture-time declaration provenance is independent of attribute or free-name bindings. */
function pythonMethodResultOrigin(method: SymbolDefinition): MethodResultOrigin | undefined {
  if (method.type !== 'Method') return undefined;
  const at = definitionIdPosition(method.nodeId, method.filePath);
  if (at === undefined) return undefined;
  return receiverReturnMethodsByFile.get(method.filePath)?.get(positionKey(at.line, at.column));
}

/** Snapshot call evidence for this resolution run, then register only proven method declarations. */
export function registerPythonImplicitMethodResults(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
): void {
  const calls = new Map<string, Map<string, number>>();
  for (const file of files) {
    const sites = memberPositionalCallsByFile.get(file.filePath);
    if (sites) calls.set(file.filePath, sites);
    for (const method of file.localDefs) {
      const origin = pythonMethodResultOrigin(method);
      if (!origin) continue;
      const min = method.requiredParameterCount;
      const max = pythonSubtypePositionalCapacity(method);
      if (min === undefined || max === undefined) continue;
      registerInferredMethodResult(
        scopes,
        method.nodeId,
        origin,
        (site, _method, callerFilePath) => {
          const at = site.nameRange;
          if (!at) return false;
          const count = calls.get(callerFilePath)?.get(positionKey(at.startLine, at.startCol));
          return count !== undefined && count >= min && count <= max;
        },
      );
    }
  }
}

export function pythonSubtypePositionalCapacity(candidate: SymbolDefinition): number | undefined {
  const position = definitionIdPosition(candidate.nodeId, candidate.filePath);
  if (position === undefined) return undefined;
  return positionalCapacitiesByFile
    .get(candidate.filePath)
    ?.get(positionKey(position.line, position.column));
}
