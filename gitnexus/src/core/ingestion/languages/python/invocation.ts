import type { ParsedFile, ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';
import { producerTypeRef } from '../../scope-resolution/passes/imported-return-types.js';
import {
  findClassBindingInScope,
  findReceiverTypeBinding,
  lookupBindingsAt,
} from '../../scope-resolution/scope/walkers.js';
import { definitionIdPosition } from '../../scope-resolution/utils/definition-id.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  decoratorNames,
  isBuiltinDescriptor,
  mayRunBefore,
  pythonValueBindingsInScope,
} from './builtin-descriptors.js';
import {
  classifyPythonBoundReceiver,
  hasPythonProvenCallShape,
  isPythonStaticLikeMethod,
  nonStaticReceiverKind,
} from './receiver-binding.js';

type Receiver = 'instance' | 'class' | 'none' | 'property';
interface Signature {
  readonly receiver: Receiver;
  readonly returnsInstance?: true;
  readonly plainInstanceOwner?: true;
  readonly parameters: readonly string[];
  readonly required: readonly string[];
  readonly positionalLimit?: number;
}
interface Arguments {
  readonly positional: number;
  readonly keywords: readonly string[];
  readonly namedOwner?: string;
  readonly constructedOwner?: string;
  readonly superOwner?: 'instance' | 'class';
}
export interface PythonInvocationFacts {
  readonly calls: Record<string, Arguments>;
  readonly declarations: Record<string, Signature>;
}
const files = new Map<string, PythonInvocationFacts>();
const invocationByRun = new WeakMap<
  ScopeResolutionIndexes,
  ReadonlyMap<string, PythonInvocationFacts>
>();

/** Keep a run's call-site evidence with its own scope indexes. Paths may be shared
 * by simultaneous analyses of independent repositories. */
export function registerInvocationFacts(
  parsedFiles: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
): void {
  const snapshot = new Map<string, PythonInvocationFacts>();
  for (const file of parsedFiles) {
    const data = file.captureSideChannel as
      | { kind?: string; invocation?: PythonInvocationFacts }
      | undefined;
    if (data?.kind === 'python-capture' && data.invocation)
      snapshot.set(file.filePath, data.invocation);
  }
  invocationByRun.set(scopes, snapshot);
}

export function setInvocationFacts(path: string, facts?: PythonInvocationFacts): void {
  if (facts?.calls && facts.declarations) files.set(path, facts);
  else files.delete(path);
}

export function invocationFacts(path: string): PythonInvocationFacts | undefined {
  return files.get(path);
}

function factsFor(path: string): PythonInvocationFacts {
  let facts = files.get(path);
  if (!facts) {
    facts = { calls: {}, declarations: {} };
    files.set(path, facts);
  }
  return facts;
}

function position(node: SyntaxNode, mapLine?: (line: number) => number): string {
  const { row, column } = node.startPosition;
  return `${mapLine?.(row + 1) ?? row + 1}:${column}`;
}

function receiverKind(fn: SyntaxNode, method: boolean): Receiver | undefined {
  const [decorator, ...others] = decoratorNames(fn);
  if (method && decorator && !others.length && isBuiltinDescriptor(fn, decorator, 'property'))
    return 'property';
  if (!hasPythonProvenCallShape(fn)) return undefined;
  if (!method || (decorator !== 'classmethod' && isPythonStaticLikeMethod(fn))) return 'none';
  return nonStaticReceiverKind(fn, decorator === 'classmethod');
}

/** A plain class constructs its own instances and uses standard method and property lookup. */
function plainPropertyOwner(fn: SyntaxNode): boolean {
  const wrapper = fn.parent?.type === 'decorated_definition' ? fn.parent : fn;
  const body = wrapper?.parent;
  const owner = body?.parent;
  if (
    !wrapper ||
    !body ||
    owner?.type !== 'class_definition' ||
    owner.childForFieldName('superclasses') ||
    owner.parent?.type === 'decorated_definition'
  )
    return false;
  // Assignments can replace the getter or __call__, and custom attribute
  // access can bypass the descriptor. Keep only a plain method suite.
  return body.namedChildren.every((member) => {
    const declaration = member.id === wrapper.id ? fn : member;
    if (declaration.type === 'comment') return true;
    if (declaration.type !== 'function_definition') return false;
    const name = declaration.childForFieldName('name')?.text.normalize('NFKC');
    return name !== '__getattribute__' && name !== '__new__';
  });
}

function directlyReturnsInstance(fn: SyntaxNode, name: string | undefined): boolean {
  if (!plainPropertyOwner(fn) || fn.children.some((node) => node.type === 'async')) return false;
  const statements = fn
    .childForFieldName('body')
    ?.namedChildren.filter((node) => node.type !== 'comment');
  if (statements?.length !== 1 || statements[0]?.type !== 'return_statement') return false;
  const value = statements[0].firstNamedChild;
  return value?.type === 'identifier' && value.text.normalize('NFKC') === name?.normalize('NFKC');
}

/** Only simple fixed parameter lists prove that a call cannot enter the function.
 * Positional-only and variadic signatures stay with the ordinary resolver. */
export function recordInvocationDeclaration(
  path: string,
  fn: SyntaxNode,
  method: boolean,
  mapLine?: (line: number) => number,
): void {
  const receiver = receiverKind(fn, method);
  const nodes = fn
    .childForFieldName('parameters')
    ?.namedChildren.filter((node) => node.type !== 'comment');
  if (!receiver || !nodes) return;
  const parameters: string[] = [];
  const required: string[] = [];
  const separator = nodes.findIndex((node) => node.type === 'keyword_separator');
  for (const node of nodes) {
    if (node.type === 'keyword_separator') continue;
    const name =
      node.type === 'identifier' ? node : (node.childForFieldName('name') ?? node.firstNamedChild);
    if (name?.type !== 'identifier' || !simpleParameters.has(node.type)) return;
    const identifier = name.text.normalize('NFKC');
    parameters.push(identifier);
    if (!node.childForFieldName('value')) required.push(identifier);
  }
  factsFor(path).declarations[position(fn, mapLine)] = {
    receiver,
    parameters,
    required,
    ...(separator >= 0 && { positionalLimit: separator }),
    ...(receiver === 'instance' && plainPropertyOwner(fn) ? { plainInstanceOwner: true } : {}),
    ...(receiver === 'property' && directlyReturnsInstance(fn, parameters[0])
      ? { returnsInstance: true }
      : {}),
  };
}

const simpleParameters = new Set([
  'identifier',
  'typed_parameter',
  'default_parameter',
  'typed_default_parameter',
]);

/** Zero-argument super uses the first argument of the running frame, and so does
 * `super(C, name)` when `name` is that argument. */
function superOwnerOf(call: SyntaxNode): Arguments['superOwner'] {
  const args = call.childForFieldName('arguments')?.namedChildren ?? [];
  if (args.length === 0) return frameReceiverKind(call, undefined);
  const receiver = args[1];
  return args.length === 2 && receiver?.type === 'identifier'
    ? frameReceiverKind(call, receiver.text)
    : undefined;
}

/** A rebound parameter or a nested frame cannot establish instance or class access. */
function frameReceiverKind(call: SyntaxNode, name: string | undefined): Arguments['superOwner'] {
  const frame = call.closest([
    'function_definition',
    'lambda',
    'class_definition',
    'generator_expression',
  ]);
  if (frame?.type !== 'function_definition' || !hasPythonProvenCallShape(frame)) return undefined;
  const body = frame.childForFieldName('body');
  if (!body || call.startIndex < body.startIndex) return undefined;
  const receiver = classifyPythonBoundReceiver(frame);
  if (
    !receiver ||
    (name !== undefined && name.normalize('NFKC') !== receiver.name.normalize('NFKC'))
  )
    return undefined;
  const rebound = pythonValueBindingsInScope(frame, receiver.name).some(
    (node) => node.startIndex >= body.startIndex && mayRunBefore(node, call, frame),
  );
  return rebound ? undefined : receiver.kind;
}

function receiverEvidence(
  call: SyntaxNode,
): Pick<Arguments, 'namedOwner' | 'constructedOwner' | 'superOwner'> {
  const owner = call.childForFieldName('function')?.childForFieldName('object');
  if (owner?.type === 'identifier') return { namedOwner: owner.text };
  if (owner?.type === 'call') {
    const constructor = owner.childForFieldName('function');
    if (constructor?.type === 'identifier') {
      if (constructor.text.normalize('NFKC') === 'super')
        return { constructedOwner: 'super', superOwner: superOwnerOf(owner) };
      return { constructedOwner: constructor.text };
    }
  }
  return {};
}

export function recordInvocationArguments(
  path: string,
  call: SyntaxNode,
  selector: SyntaxNode | undefined,
  args: readonly SyntaxNode[],
  mapLine?: (line: number) => number,
): void {
  if (!selector) return;
  const keywords: string[] = [];
  for (const argument of args) {
    if (argument.type === 'list_splat' || argument.type === 'dictionary_splat') return;
    if (argument.type === 'keyword_argument') {
      const name = argument.childForFieldName('name');
      if (!name) return;
      keywords.push(name.text.normalize('NFKC'));
    }
  }
  factsFor(path).calls[position(selector, mapLine)] = {
    positional: args.length - keywords.length,
    keywords,
    ...receiverEvidence(call),
  };
}

function bindsClass(
  site: ReferenceSite,
  name: string | undefined,
  scopes: ScopeResolutionIndexes,
): boolean | undefined {
  if (!name) return undefined;
  const start = site.lookupScope ?? site.inScope;
  for (const id of [start, ...scopes.scopeTree.getAncestors(start)]) {
    const candidates = lookupBindingsAt(id, name, scopes);
    if (candidates.length) return candidates.every((item) => item.def.type === 'Class');
    const scope = scopes.scopeTree.getScope(id);
    if (scope?.lexicalNames?.has(name) || scope?.typeBindings.has(name)) return false;
  }
  return undefined;
}

function accepts(signature: Signature, args: Arguments, injected: number): boolean {
  const positional = injected + args.positional;
  if (positional > (signature.positionalLimit ?? signature.parameters.length)) return false;
  const bound = new Set(signature.parameters.slice(0, positional));
  const parameterNames = new Set(signature.parameters);
  for (const name of args.keywords) {
    if (bound.has(name) || !parameterNames.has(name)) return false;
    bound.add(name);
  }
  return signature.required.every((name) => bound.has(name));
}

function possibleReceivers(
  signature: Signature,
  args: Arguments,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  target: SymbolDefinition,
): readonly number[] {
  if (signature.receiver === 'none') return [0];
  if (signature.receiver === 'class') return [1];
  if (args.superOwner && bindsClass(site, 'super', scopes) === undefined) {
    return args.superOwner === 'instance' ? [1] : [0];
  }
  if (bindsClass(site, args.namedOwner, scopes)) return [0];
  if (bindsClass(site, args.constructedOwner, scopes)) return [1];
  const owner = target.ownerId && scopes.defs.get(target.ownerId);
  if (
    signature.plainInstanceOwner &&
    owner &&
    receiverEvidenceKind(owner, args, site, scopes) === 'constructed'
  )
    return [1];
  // A parameter or a factory result can hold either a class or an instance.
  return [0, 1];
}

function signatureOf(
  target: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): Signature | undefined {
  const at = definitionIdPosition(target.nodeId, target.filePath);
  return (
    at && invocationByRun.get(scopes)?.get(target.filePath)?.declarations[`${at.line}:${at.column}`]
  );
}

function argumentsAt(
  site: ReferenceSite,
  callerFilePath: string,
  scopes: ScopeResolutionIndexes,
): Arguments | undefined {
  const at = site.nameRange;
  return (
    at && invocationByRun.get(scopes)?.get(callerFilePath)?.calls[`${at.startLine}:${at.startCol}`]
  );
}

function methodInHierarchy(
  ownerId: string,
  name: string,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): SymbolDefinition | undefined {
  for (const id of [ownerId, ...scopes.methodDispatch.mroFor(ownerId)]) {
    if (model.fields.lookupAllByOwner(id, name).length) return undefined;
    const methods = model.methods.lookupAllByOwner(id, name);
    if (methods.length) return methods.length === 1 ? methods[0] : undefined;
  }
  return undefined;
}

const subtypesByRun = new WeakMap<ScopeResolutionIndexes, Map<string, string[]>>();
function knownSubtypes(owner: string, scopes: ScopeResolutionIndexes): readonly string[] {
  let children = subtypesByRun.get(scopes);
  if (!children) {
    children = new Map<string, string[]>();
    for (const [child, ancestors] of scopes.methodDispatch.mroByOwnerDefId) {
      for (const parent of ancestors) {
        const existing = children.get(parent);
        if (existing) existing.push(child);
        else children.set(parent, [child]);
      }
    }
    subtypesByRun.set(scopes, children);
  }
  return children.get(owner) ?? [];
}

const instanceBindingSources = new Set([
  'annotation',
  'parameter-annotation',
  'constructor-inferred',
]);

function receiverEvidenceKind(
  owner: SymbolDefinition,
  args: Arguments,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): 'constructed' | 'declared' | undefined {
  if (args.constructedOwner) {
    const type = findClassBindingInScope(
      site.lookupScope ?? site.inScope,
      args.constructedOwner,
      scopes,
      undefined,
      { position: site.atRange, purpose: 'value' },
    );
    return type?.nodeId === owner.nodeId ? 'constructed' : undefined;
  }
  if (!args.namedOwner) return undefined;
  const binding = findReceiverTypeBinding(site.inScope, args.namedOwner, scopes, {
    position: site.atRange,
  });
  if (
    !binding ||
    (binding.declaredSpelling && binding.declaredSpelling !== binding.rawName) ||
    !instanceBindingSources.has(binding.source)
  )
    return undefined;
  const type = findClassBindingInScope(
    binding.declaredAtScope,
    binding.rawName,
    scopes,
    undefined,
    { position: binding.lookupPosition },
  );
  if (type?.nodeId !== owner.nodeId) return undefined;
  return binding.source === 'constructor-inferred' ? 'constructed' : 'declared';
}

function declaresMember(
  owner: string,
  name: string,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): boolean {
  return [owner, ...scopes.methodDispatch.mroFor(owner)].some(
    (id) =>
      model.methods.lookupAllByOwner(id, name).length > 0 ||
      model.fields.lookupAllByOwner(id, name).length > 0,
  );
}

function confirmsPropertyDispatch(
  ownerId: string,
  memberName: string,
  selected: { getter: string; invocation: string },
  evidence: 'constructed' | 'declared',
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): boolean {
  if (declaresMember(ownerId, '__getattribute__', scopes, model)) return false;
  if (evidence === 'constructed') return !declaresMember(ownerId, '__new__', scopes, model);
  return knownSubtypes(ownerId, scopes).every(
    (child) =>
      !declaresMember(child, '__getattribute__', scopes, model) &&
      methodInHierarchy(child, memberName, scopes, model)?.nodeId === selected.getter &&
      methodInHierarchy(child, '__call__', scopes, model)?.nodeId === selected.invocation,
  );
}

/** Indexing calls the type's special method with one positional argument.
 * Resolve the annotation in the method's scope, even on an imported class. */
export function resolvePythonSubscript(
  owner: SymbolDefinition,
  name: string,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  const definition = methodInHierarchy(owner.nodeId, name, scopes, model);
  if (!definition) return;
  const signature = signatureOf(definition, scopes);
  if (!signature || signature.receiver === 'property') return;
  // __getitem__ is looked up on the type. A staticmethod gets only the
  // key. Instance and class descriptors each bind one extra argument.
  const injected = signature.receiver === 'none' ? 0 : 1;
  if (!accepts(signature, { positional: 1, keywords: [] }, injected)) return;
  const result = producerTypeRef(definition.nodeId, scopes);
  if (result?.source !== 'return-annotation') return;
  return {
    kind: 'resolved',
    definition,
    resultType: {
      spelling: result.declaredSpelling ?? result.rawName,
      scope: result.declaredAtScope,
    },
  };
}

/** A call through a builtin property invokes its returned object. If a known
 * subtype could change either lookup, a declared receiver cannot prove it. */
export function resolvePythonPropertyInvocation(
  owner: SymbolDefinition,
  memberName: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  if (site.kind !== 'call') return undefined;
  const getter = methodInHierarchy(owner.nodeId, memberName, scopes, model);
  const property = getter && signatureOf(getter, scopes);
  if (
    !getter ||
    !property?.returnsInstance ||
    !accepts(property, { positional: 0, keywords: [] }, 1)
  )
    return undefined;
  const file = scopes.scopeTree.getScope(site.inScope)?.filePath;
  const args = file && argumentsAt(site, file, scopes);
  if (!args) return undefined;
  const evidence = receiverEvidenceKind(owner, args, site, scopes);
  if (!evidence) return undefined;
  const invocation = methodInHierarchy(owner.nodeId, '__call__', scopes, model);
  const signature = invocation && signatureOf(invocation, scopes);
  if (!invocation || signature?.receiver !== 'instance') return undefined;
  if (
    !confirmsPropertyDispatch(
      owner.nodeId,
      memberName,
      { getter: getter.nodeId, invocation: invocation.nodeId },
      evidence,
      scopes,
      model,
    )
  )
    return undefined;
  if (!accepts(signature, args, 1))
    return { kind: 'inapplicable', candidateIds: [invocation.nodeId] };
  return { kind: 'resolved', definition: invocation };
}

/** A descriptor read invokes its getter while evaluating the receiver. The
 * explicit CALL invokes the returned object. Missing capture facts are inconclusive. */
export function pythonInvocationRejection(
  target: SymbolDefinition,
  site: ReferenceSite,
  callerFilePath: string,
  scopes: ScopeResolutionIndexes,
): 'unknown' | 'inapplicable' | undefined {
  const signature = signatureOf(target, scopes);
  const args = argumentsAt(site, callerFilePath, scopes);
  if (!signature || !args) return undefined;
  if (signature.receiver === 'property') return 'unknown';
  const possibilities = possibleReceivers(signature, args, site, scopes, target);
  return possibilities.some((count) => accepts(signature, args, count))
    ? undefined
    : 'inapplicable';
}
