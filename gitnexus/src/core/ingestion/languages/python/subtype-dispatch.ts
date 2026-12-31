import type { ParsedFile, ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import {
  findClassBindingInScope,
  findReceiverTypeBinding,
} from '../../scope-resolution/scope/walkers.js';
import { invocationFacts } from './invocation.js';
import { lookupOwnedMembersByOwner } from '../../model/owned-members-lookup.js';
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
import {
  KEYWORD_ONLY,
  POSITIONAL_ONLY,
  POSITIONAL_OR_KEYWORD,
  pythonCallBinds,
  pythonSignatureOf,
  type PythonCallShape,
  type PythonParameterTuple,
  type PythonSignature,
} from './call-binding.js';

type PositionTuple = readonly [line: number, column: number];
// A position alone is the original receiver-return encoding. Other results
// travel with the same declaration provenance and call-shape evidence.
type MethodResultTuple =
  | PositionTuple
  | readonly [number, number, Exclude<MethodResultOrigin, 'receiver'>];
type CallShapeTuple = readonly [line: number, column: number, positionalCount: number];
type ChainedArguments = readonly [
  line: number,
  column: number,
  count: number,
  ...keywords: string[],
];
type CapacityTuple = readonly [line: number, column: number, capacity: number];
type KeywordCallTuple = readonly [
  line: number,
  column: number,
  positionalCount: number,
  keywords: readonly string[],
];
type SignatureTuple = readonly [line: number, column: number, signature: PythonSignature];
type LineMapper = (line: number) => number;

/**
 * Python-private argument evidence for subtype dispatch and inferred method results.
 * They stay opaque on `ParsedFile.captureSideChannel`; the public reference and
 * definition schemas intentionally do not gain Python argument-binding fields.
 */
export interface PythonSubtypeDispatchSideChannel {
  readonly kind: 'python-subtype-dispatch';
  readonly ordinaryClasses?: readonly PositionTuple[];
  readonly simplePositionalCalls: readonly CallShapeTuple[];
  readonly memberPositionalCalls?: readonly CallShapeTuple[];
  readonly chainedArguments?: readonly ChainedArguments[];
  readonly receiverReturnMethods?: readonly MethodResultTuple[];
  readonly positionalCapacities: readonly CapacityTuple[];
  /** Calls that pass keywords. A call that passes none is in `simplePositionalCalls`. */
  readonly keywordCalls?: readonly KeywordCallTuple[];
  readonly signatures?: readonly SignatureTuple[];
}

const ordinaryClassesByFile = new Map<string, Set<string>>();
const simplePositionalCallsByFile = new Map<string, Map<string, number>>();
const memberPositionalCallsByFile = new Map<string, Map<string, number>>();
const receiverReturnMethodsByFile = new Map<string, Map<string, MethodResultOrigin>>();
const chainedArgumentsByFile = new Map<string, Map<string, ChainedArguments>>();
const chainedArgumentsBySite = new WeakMap<ReferenceSite, ChainedArguments>();
const positionalCapacitiesByFile = new Map<string, Map<string, number>>();
const keywordCallsByFile = new Map<string, Map<string, PythonCallShape>>();
const signaturesByFile = new Map<string, Map<string, PythonSignature>>();

/** Shared by every Python capture side channel so capture and replay key
 * positions identically. */
export const positionKey = (line: number, column: number): string => `${line}:${column}`;

const nodePosition = (node: SyntaxNode, mapLine?: LineMapper): PositionTuple => {
  const line = node.startPosition.row + 1;
  return [mapLine?.(line) ?? line, node.startPosition.column];
};

/** Reset one file before a fresh capture or a worker snapshot restore. */
export function beginPythonSubtypeDispatchCapture(filePath: string): void {
  ordinaryClassesByFile.delete(filePath);
  simplePositionalCallsByFile.delete(filePath);
  memberPositionalCallsByFile.delete(filePath);
  chainedArgumentsByFile.delete(filePath);
  receiverReturnMethodsByFile.delete(filePath);
  positionalCapacitiesByFile.delete(filePath);
  keywordCallsByFile.delete(filePath);
  signaturesByFile.delete(filePath);
}

/** Only simple class declarations supply evidence for the builtin union operator. */
export function recordPythonUnionClass(
  filePath: string,
  node: SyntaxNode,
  mapLine?: LineMapper,
): void {
  if (node.parent?.type === 'decorated_definition') return;
  const bases = node.childForFieldName('superclasses');
  if (
    bases?.namedChildren.some(
      (base) => base && !['identifier', 'attribute', 'comment'].includes(base.type),
    )
  )
    return;
  const [line, column] = nodePosition(node, mapLine);
  let classes = ordinaryClassesByFile.get(filePath);
  if (!classes) {
    classes = new Set();
    ordinaryClassesByFile.set(filePath, classes);
  }
  classes.add(positionKey(line, column));
}

export function pythonOrdinaryUnionClass(def: SymbolDefinition): boolean {
  const position = definitionIdPosition(def.nodeId, def.filePath);
  if (!position) return false;
  return (
    ordinaryClassesByFile.get(def.filePath)?.has(positionKey(position.line, position.column)) ===
    true
  );
}

function storeChainedArguments(filePath: string, fact: ChainedArguments): void {
  recordFor(chainedArgumentsByFile, filePath, positionKey(fact[0], fact[1]), fact);
}

/** Fixed argument lists on a chained producer can prove its invocation inapplicable. */
export function recordPythonChainedArguments(
  filePath: string,
  selector: SyntaxNode,
  mapLine?: LineMapper,
): void {
  const [line, column] = nodePosition(selector, mapLine);
  const call = invocationFacts(filePath)?.calls[positionKey(line, column)];
  // super() in a classmethod leaves an ordinary instance method unbound.
  if (!call || (call.constructedOwner === 'super' && call.superOwner !== 'instance')) return;
  const count = call.positional + call.keywords.length;
  storeChainedArguments(filePath, [line, column, count, ...call.keywords]);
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

function recordFor<T>(files: Map<string, Map<string, T>>, filePath: string, key: string, value: T) {
  let entries = files.get(filePath);
  if (entries === undefined) {
    entries = new Map();
    files.set(filePath, entries);
  }
  entries.set(key, value);
}

/**
 * Record a member call that passes keyword arguments, for the union receiver's
 * argument binding. It is keyed by the member name, not by the call: chained
 * calls such as `x.a(k=1).b(z=2)` start at the same position.
 */
export function recordPythonKeywordCall(
  filePath: string,
  selector: SyntaxNode,
  shape: PythonCallShape,
  mapLine?: LineMapper,
): void {
  const [line, column] = nodePosition(selector, mapLine);
  recordFor(keywordCallsByFile, filePath, positionKey(line, column), shape);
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
  if (origin) recordFor(receiverReturnMethodsByFile, filePath, positionKey(line, column), origin);
  const signature = pythonSignatureOf(fnNode);
  if (signature !== undefined) {
    recordFor(signaturesByFile, filePath, positionKey(line, column), signature);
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

/** One entry per key that is a position, built from the position and the stored value. */
function positioned<V, T>(
  entries: Iterable<readonly [string, V]> | undefined,
  entry: (position: PositionTuple, value: V) => T,
): T[] {
  const out: T[] = [];
  for (const [key, value] of entries ?? []) {
    const position = parsePositionKey(key);
    if (position !== undefined) out.push(entry(position, value));
  }
  return out;
}

/** The keys that are positions. */
function positions(keys: Iterable<string> | undefined): PositionTuple[] {
  const out: PositionTuple[] = [];
  for (const key of keys ?? []) {
    const position = parsePositionKey(key);
    if (position !== undefined) out.push(position);
  }
  return out;
}

/** Snapshot one worker file into structured-clone-safe plain data. */
export function collectPythonSubtypeDispatchSideChannel(
  filePath: string,
): PythonSubtypeDispatchSideChannel | undefined {
  const counts = (files: Map<string, Map<string, number>>): CallShapeTuple[] =>
    positioned(
      files.get(filePath),
      ([line, column], count): CallShapeTuple => [line, column, count],
    );
  const callSites = counts(simplePositionalCallsByFile);
  const memberCalls = counts(memberPositionalCallsByFile);
  const capacities = counts(positionalCapacitiesByFile);
  const chainedArguments = [...(chainedArgumentsByFile.get(filePath)?.values() ?? [])];
  const receiverReturnMethods = positioned(
    receiverReturnMethodsByFile.get(filePath),
    (position, origin): MethodResultTuple =>
      origin === 'receiver' ? position : [...position, origin],
  );
  const ordinaryClasses = positions(ordinaryClassesByFile.get(filePath));
  const keywordCalls = positioned(
    keywordCallsByFile.get(filePath),
    (position, shape): KeywordCallTuple => [...position, shape.positional, shape.keywords],
  );
  const signatures = positioned(
    signaturesByFile.get(filePath),
    (position, signature): SignatureTuple => [...position, signature],
  );
  // Member call counts alone do not make a snapshot, as before.
  const recorded = [
    callSites,
    capacities,
    chainedArguments,
    receiverReturnMethods,
    ordinaryClasses,
    keywordCalls,
    signatures,
  ];
  if (recorded.every((list) => list.length === 0)) return undefined;
  return {
    kind: 'python-subtype-dispatch',
    ordinaryClasses,
    simplePositionalCalls: callSites,
    ...(receiverReturnMethods.length ? { receiverReturnMethods } : {}),
    ...(memberCalls.length > 0 ? { memberPositionalCalls: memberCalls } : {}),
    ...(chainedArguments.length ? { chainedArguments } : {}),
    positionalCapacities: capacities,
    ...(keywordCalls.length > 0 ? { keywordCalls } : {}),
    ...(signatures.length > 0 ? { signatures } : {}),
  };
}

function restoreOrdinaryUnionClasses(filePath: string, positions: unknown): void {
  if (!Array.isArray(positions)) return;
  const classes = new Set<string>();
  for (const position of positions) {
    if (Array.isArray(position) && validPosition(position)) {
      classes.add(positionKey(position[0], position[1]));
    }
  }
  ordinaryClassesByFile.set(filePath, classes);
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

  restoreOrdinaryUnionClasses(parsed.filePath, data.ordinaryClasses);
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
  if (Array.isArray(data.chainedArguments)) {
    for (const fact of data.chainedArguments) {
      if (validChainedArguments(fact)) storeChainedArguments(parsed.filePath, fact);
    }
  }
  restoreMethodResults(parsed.filePath, data.receiverReturnMethods);
  restoreCounts(data.positionalCapacities, positionalCapacitiesByFile);
  restoreBindingFacts(parsed.filePath, data);
}

const isCount = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0;

function validParameter(value: unknown): value is PythonParameterTuple {
  return (
    Array.isArray(value) &&
    typeof value[0] === 'string' &&
    (value[1] === POSITIONAL_ONLY ||
      value[1] === POSITIONAL_OR_KEYWORD ||
      value[1] === KEYWORD_ONLY) &&
    (value[2] === 0 || value[2] === 1)
  );
}

function validSignature(value: unknown): value is PythonSignature {
  const signature = value as Partial<PythonSignature> | null;
  return (
    typeof signature === 'object' &&
    signature !== null &&
    (signature.receiver === undefined || typeof signature.receiver === 'string') &&
    Array.isArray(signature.params) &&
    signature.params.every(validParameter) &&
    typeof signature.varArgs === 'boolean' &&
    typeof signature.varKeywords === 'boolean'
  );
}

/** A restored entry is untrusted: only an array of the tuple's length has fields to read. */
const fieldsOf = (entry: unknown, length: number): readonly unknown[] =>
  Array.isArray(entry) && entry.length === length ? entry : [];

/** Restore keyword calls and signatures, dropping any entry that is not well formed. */
function restoreBindingFacts(filePath: string, data: PythonSubtypeDispatchSideChannel): void {
  for (const entry of Array.isArray(data.keywordCalls) ? data.keywordCalls : []) {
    const [line, column, positional, keywords] = fieldsOf(entry, 4);
    if (
      typeof line === 'number' &&
      typeof column === 'number' &&
      validPosition([line, column]) &&
      isCount(positional) &&
      Array.isArray(keywords) &&
      keywords.every((name) => typeof name === 'string')
    ) {
      recordFor(keywordCallsByFile, filePath, positionKey(line, column), { positional, keywords });
    }
  }
  for (const entry of Array.isArray(data.signatures) ? data.signatures : []) {
    const [line, column, signature] = fieldsOf(entry, 3);
    if (
      typeof line === 'number' &&
      typeof column === 'number' &&
      validPosition([line, column]) &&
      validSignature(signature)
    ) {
      recordFor(signaturesByFile, filePath, positionKey(line, column), signature);
    }
  }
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

function validChainedArguments(value: unknown): value is ChainedArguments {
  return (
    Array.isArray(value) &&
    validCallShape(value.slice(0, 3)) &&
    value.length <= value[2] + 3 &&
    value.slice(3).every((name) => typeof name === 'string' && name.length > 0)
  );
}

function validCallShape(value: readonly number[]): value is CallShapeTuple {
  return (
    value.length === 3 &&
    validPosition(value.slice(0, 2)) &&
    Number.isInteger(value[2]) &&
    value[2]! >= 0
  );
}

export function pythonSubtypeCallPositionalCount(
  filePath: string,
  range: { readonly startLine: number; readonly startCol: number },
): number | undefined {
  return simplePositionalCallsByFile
    .get(filePath)
    ?.get(positionKey(range.startLine, range.startCol));
}

/**
 * Whether the call's arguments bind to the candidate's parameters the way the
 * interpreter binds them: positional, keyword, keyword-only, defaults, `*args`
 * and `**kwargs`. `unknown` when the call or the callee shape was not captured.
 */
export function pythonCallBindsToMember(
  callerFilePath: string,
  site: Pick<ReferenceSite, 'nameRange'>,
  candidate: SymbolDefinition,
): 'compatible' | 'incompatible' | 'unknown' {
  const at = site.nameRange;
  const declaredAt = definitionIdPosition(candidate.nodeId, candidate.filePath);
  if (at === undefined || declaredAt === undefined) return 'unknown';
  const key = positionKey(at.startLine, at.startCol);
  const positional = memberPositionalCallsByFile.get(callerFilePath)?.get(key);
  const call =
    keywordCallsByFile.get(callerFilePath)?.get(key) ??
    (positional === undefined ? undefined : { positional, keywords: [] });
  const signature = signaturesByFile
    .get(candidate.filePath)
    ?.get(positionKey(declaredAt.line, declaredAt.column));
  if (call === undefined || signature === undefined) return 'unknown';
  return pythonCallBinds(signature, call) ? 'compatible' : 'incompatible';
}

/** Capture-time declaration provenance is independent of attribute or free-name bindings. */
function pythonMethodResultOrigin(method: SymbolDefinition): MethodResultOrigin | undefined {
  if (method.type !== 'Method') return undefined;
  const at = definitionIdPosition(method.nodeId, method.filePath);
  if (at === undefined) return undefined;
  return receiverReturnMethodsByFile.get(method.filePath)?.get(positionKey(at.line, at.column));
}

function indexChainedArguments(file: ParsedFile): void {
  for (const site of file.referenceSites ?? []) {
    if (site.kind !== 'call' || !site.nameRange) continue;
    const at = site.nameRange;
    const fact = chainedArgumentsByFile
      .get(file.filePath)
      ?.get(positionKey(at.startLine, at.startCol));
    if (fact) chainedArgumentsBySite.set(site, fact);
    else chainedArgumentsBySite.delete(site);
  }
}

/** Snapshot call evidence for this resolution run, then register only proven method declarations. */
export function registerPythonImplicitMethodResults(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
): void {
  const calls = new Map<string, Map<string, number>>();
  for (const file of files) {
    indexChainedArguments(file);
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
        (site, _method, callerFilePath, instanceBound) => {
          const at = site.nameRange;
          if (!instanceBound || !at) return false;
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

/** Restrict rejection to access through an instance: Class.method(instance) has a different signature. */
function boundProducerReceiver(
  owner: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): boolean {
  const receiver = site.explicitReceiver?.name;
  if (!receiver) return false;
  const open = receiver.indexOf('(');
  if (open !== -1 && receiver.endsWith(')')) {
    const callee = receiver.slice(0, open).trim();
    if (callee === 'super') return true;
    return (
      findClassBindingInScope(site.inScope, callee, scopes, undefined, {
        purpose: 'value',
        position: site.atRange,
        uniqueQualifiedNameFallback: false,
      })?.nodeId === owner.nodeId
    );
  }
  const binding = findReceiverTypeBinding(site.inScope, receiver, scopes, {
    position: site.atRange,
  });
  if (!binding || binding.declaredSpelling !== undefined) return false;
  return INSTANCE_BINDINGS.has(binding.source);
}

const INSTANCE_BINDINGS = new Set(['constructor-inferred', 'annotation', 'parameter-annotation']);

function chainedArgumentRejection(
  method: SymbolDefinition,
  args: ChainedArguments,
): string | undefined {
  const at = definitionIdPosition(method.nodeId, method.filePath);
  if (!at) return undefined;
  const signature = signaturesByFile.get(method.filePath)?.get(positionKey(at.line, at.column));
  if (!signature) return undefined;
  const [, , count, ...keywords] = args;
  // Invocation capture normalizes identifiers the way the interpreter does.
  const bound = keywords.length
    ? {
        ...signature,
        receiver: signature.receiver?.normalize('NFKC'),
        params: signature.params.map(
          ([name, kind, required]): PythonParameterTuple => [
            name.normalize('NFKC'),
            kind,
            required,
          ],
        ),
      }
    : signature;
  if (!pythonCallBinds(bound, { positional: count - keywords.length, keywords })) {
    return 'The arguments do not bind to the selected method signature.';
  }
}

/** An impossible producer cannot contribute a CALLS edge or type the next call. */
export const resolvePythonChainedMember: ScopeResolver['resolveReceiverMember'] = (
  owner,
  name,
  site,
  scopes,
  model,
  excludeMember,
) => {
  const args = chainedArgumentsBySite.get(site);
  if (!args || !boundProducerReceiver(owner, site, scopes)) return undefined;
  for (const id of new Set([owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)])) {
    const members = lookupOwnedMembersByOwner(model, id, name);
    const [method] = members;
    if (!method) continue;
    if (members.length !== 1 || method.type !== 'Method' || excludeMember?.(method))
      return undefined;
    if (!method.untypedReturnKind && !/^super\s*\(/u.test(site.explicitReceiver?.name ?? ''))
      return undefined;
    const detail = chainedArgumentRejection(method, args);
    return detail ? { kind: 'inapplicable', candidateIds: [method.nodeId], detail } : undefined;
  }
};
