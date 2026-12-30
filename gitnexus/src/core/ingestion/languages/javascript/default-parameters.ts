import { rangesEqual } from 'gitnexus-shared/scope-resolution/scope-tree.js';
import type {
  CallableFlowFormalSite,
  ParsedFile,
  Range,
  Scope,
  TypeRef,
  ReferenceSite,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { initialValueReplaced } from '../../scope-resolution/passes/callable-value-flow.js';
import { publishedImportMember } from '../../scope-resolution/scope/published-namespace-member.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import { invocationMethods } from '../typescript/call-arguments.js';
import { publishedClassValue } from '../typescript/class-values.js';
import { copiedCallableSource, originalCallable } from '../typescript/callable-aliases.js';
import { declarationScope } from '../typescript/module-kind.js';

interface DefaultValue {
  owner: Scope;
  name: string;
  position: number;
  type: TypeRef;
  overridden?: boolean;
  deferredWrites?: Set<string>;
  escapedAt?: readonly [Range];
}

const inferredDefaults = new WeakMap<ScopeResolutionIndexes, WeakMap<TypeRef, DefaultValue>>();

// Require the exact unannotated formal. A body assignment and the type
// projected from an explicit JSDoc parameter are independent evidence.
function inferredDefault(formal: CallableFlowFormalSite, indexes: ScopeResolutionIndexes) {
  const { name, inScope, atRange } = formal.binding;
  const owner = indexes.scopeTree.getScope(inScope);
  const type = owner?.typeBindings.get(name);
  if (
    !owner ||
    !type ||
    type.source === 'parameter-annotation' ||
    !type.bindingRange ||
    !rangesEqual(type.bindingRange, atRange)
  )
    return;
  return { owner, name, position: formal.parameterIndex, type };
}

type Facts = ReturnType<typeof declarationScope>;

function suppliedTarget(
  call: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  facts: Facts,
  method: ReturnType<typeof invocationMethods>,
) {
  const receiver = call.explicitReceiver?.name;
  const claim = lookupNameClaim(call.inScope, receiver ?? call.name, indexes, {
    purpose: 'value',
    position: call.atRange,
  });
  if (receiver && INDIRECT_CALLS.has(call.name)) {
    const fn = originalCallable(claim.bindings);
    if (fn?.type === 'Function') return fn;
  }
  if (receiver) return publishedImportMember(claim, call.name, indexes, 'value') ?? method(call);
  const at = claim.typeBinding?.bindingRange;
  if (at && claim.scope && !claim.imports.length && facts?.valueAliases) {
    const copy = copiedCallableSource(claim.scope, at, facts, indexes, () => true);
    if (copy) return copy;
  }
  return originalCallable(claim.bindings);
}

// A different value may own the member, even when it satisfies the same
// structural type. Only omission, global undefined or the same constructor
// preserve a default's evidence at a supplied position.
function overridesDefault(
  value: DefaultValue,
  call: ReferenceSite,
  facts: Facts,
  indexes: ScopeResolutionIndexes,
) {
  if (call.kind !== 'call' || call.spreadArguments) return true;
  if (
    call.explicitReceiver &&
    INDIRECT_CALLS.has(call.name) &&
    value.owner.ownedDefs[0]?.type === 'Function'
  )
    return (call.arity ?? 0) > 1 || call.name === 'bind';
  if (call.arity !== undefined && call.arity <= value.position) return false;
  const actual = call.argumentDetails?.[value.position]?.lookup;
  if (actual?.kind === 'call' && value.type.source === 'constructor-inferred') {
    const ctor = publishedClassValue(call.inScope, actual.name, indexes, call.atRange);
    const { declaredAtScope, rawName, lookupPosition } = value.type;
    return (
      !ctor ||
      publishedClassValue(declaredAtScope, rawName, indexes, lookupPosition)?.nodeId !== ctor.nodeId
    );
  }
  const arg = facts?.callArguments?.[sourceRangeKey(call.atRange)]?.[value.position];
  return (
    !arg ||
    typeof arg === 'string' ||
    !('binding' in arg) ||
    arg.binding !== 'undefined' ||
    lookupNameClaim(call.inScope, 'undefined', indexes, {
      purpose: 'value',
      position: call.atRange,
    }).status !== 'absent'
  );
}

const INDIRECT_CALLS = new Set(['call', 'apply', 'bind']);

export function indexJsDefaults(files: readonly ParsedFile[], indexes: ScopeResolutionIndexes) {
  const defaults = new Map<string, DefaultValue[]>();
  const names = new Set<string>();
  const result = new WeakMap<TypeRef, DefaultValue>();
  const locals = new Map<string, Set<string>>();
  function collect(formal: CallableFlowFormalSite) {
    const value = inferredDefault(formal, indexes);
    if (!value) return;
    result.set(value.type, value);
    const parameters = locals.get(value.owner.filePath);
    if (parameters) parameters.add(value.name);
    else locals.set(value.owner.filePath, new Set([value.name]));
    const def = value.owner.ownedDefs.find(
      (d) => d.declarationRange && rangesEqual(d.declarationRange, formal.ownerRange),
    );
    if (!def) return;
    names.add(formal.ownerName);
    const existing = defaults.get(def.nodeId);
    if (existing) existing.push(value);
    else defaults.set(def.nodeId, [value]);
  }

  function changedValues(file: ParsedFile, names: ReadonlySet<string>) {
    for (const flow of file.callableFlowSites ?? []) {
      if (flow.kind !== 'copy' && flow.kind !== 'argument') continue;
      const { source } = flow;
      if (!names.has(source.name)) continue;
      const type = lookupNameClaim(source.inScope, source.name, indexes, {
        purpose: 'value',
        position: source.atRange,
      }).typeBinding;
      const value = type && result.get(type);
      if (!value) continue;
      // A later argument or alias can expose this value to mutation. A
      // prior, synchronous read still sees the original receiver.
      const first = value.escapedAt?.[0];
      const at = source.atRange;
      if (
        !first ||
        at.startLine < first.startLine ||
        (at.startLine === first.startLine && at.startCol < first.startCol)
      )
        value.escapedAt = [at];
    }
  }
  function writtenMember(write: ReferenceSite, receiver: string) {
    const type = lookupNameClaim(write.inScope, receiver, indexes, {
      purpose: 'value',
      position: write.atRange,
    }).typeBinding;
    const value = type && result.get(type);
    if (!value || value.owner.lookupPolicy?.callableWrites?.[receiver + '.' + write.name]) return;
    value.deferredWrites ??= new Set();
    value.deferredWrites.add(write.name);
  }
  function candidate(call: ReferenceSite, file: ParsedFile, facts: Facts) {
    if (call.kind === 'value-ref' || (call.kind === 'read' && call.inScope === file.moduleScope))
      return names.has(call.name);
    if (call.kind !== 'call' || !call.arity) return false;
    return (
      names.has(call.name) ||
      INDIRECT_CALLS.has(call.name) ||
      (call.callForm === 'free' &&
        (facts?.valueAliases || indexes.bindings.get(file.moduleScope)?.has(call.name)))
    );
  }
  function checkCalls(file: ParsedFile) {
    const facts = declarationScope(file.captureSideChannel);
    const method = invocationMethods(file, indexes);
    const parametersInFile = locals.get(file.filePath);
    if (parametersInFile) changedValues(file, parametersInFile);
    for (const call of file.referenceSites) {
      const receiver = call.explicitReceiver?.name;
      if (call.kind === 'write' && receiver && parametersInFile?.has(receiver))
        writtenMember(call, receiver);
      if (!candidate(call, file, facts)) continue;
      const target = suppliedTarget(call, indexes, facts, method);
      const parameters = target && defaults.get(target.nodeId);
      if (!parameters) continue;
      for (const value of parameters)
        value.overridden ||= overridesDefault(value, call, facts, indexes);
    }
  }

  for (const file of files) {
    for (const formal of file.callableFlowSites ?? [])
      if (formal.kind === 'formal') collect(formal);
  }
  if (!locals.size) return;
  inferredDefaults.set(indexes, result);
  for (const file of files) checkCalls(file);
}

export const suppressChangedDefault: NonNullable<ScopeResolver['suppressReceiverLookup']> = (
  type,
  { scopes, site },
) => {
  const value = inferredDefaults.get(scopes)?.get(type);
  if (!value) return false;
  if (value.overridden || value.deferredWrites?.has(site.name)) return true;
  const { owner, name } = value;
  if (value.escapedAt && initialValueReplaced(owner, value.escapedAt, site, scopes)) return true;
  const writes = owner.lookupPolicy?.callableWrites;
  if (!writes) return false;
  const changed = (key: string) =>
    Object.hasOwn(writes, key) && initialValueReplaced(owner, writes[key], site, scopes);
  return changed(name) || changed(name + '.' + site.name);
};
