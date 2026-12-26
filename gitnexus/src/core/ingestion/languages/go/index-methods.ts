import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import {
  differentGoSignatures,
  goInterfaceLayers,
  type GoScopedSignature,
} from './index-signatures.js';
import { goIndexPackage, goReceiverMethod } from './index-constant.js';
import { goElementType, type GoIndexType } from './index-scalar.js';
import { knownGoTypesDiffer, type GoElementSpelling, type GoStructure } from './index-structure.js';

type Route = Extract<ElementAccessRoute, { kind: 'index' }>;
export function goInterfaceNeedsMethod(key: GoStructure, via: Route): boolean {
  for (const layer of goInterfaceLayers(key, (type) => goElementType(type, via)))
    if (layer?.needsMethod !== false) return true;
  return false;
}

type Selector = { name: string; owner?: string };

function methodPackage(site: GoStructure['site'], via: Route): string | undefined {
  const indexes = via.declarationContext?.indexes;
  if (site && indexes)
    return goIndexPackage(indexes.scopeTree.getScope(site.scope)?.filePath, indexes);
}

// Unexported names from another package neither implement nor shadow this selector.
function differentPackage(selector: Selector, owner?: string): boolean {
  return !!selector.owner && !!owner && selector.owner !== owner;
}

function interfaceMethod(
  source: GoStructure,
  selector: Selector,
  via: Route,
): GoScopedSignature | false | undefined {
  let complete = true;
  for (const layer of goInterfaceLayers(source, (type) => goElementType(type, via))) {
    const method = layer?.methods?.find((candidate) => candidate.name === selector.name);
    if (method && !differentPackage(selector, methodPackage(layer.site, via)))
      return { signature: method, site: layer.site };
    if (layer?.needsMethod === undefined) complete = false;
  }
  return complete ? false : undefined;
}

type MethodCandidate = GoScopedSignature | false;
type DirectLookup = MethodCandidate | 'absent' | undefined;
type Receiver = {
  type: GoIndexType | undefined;
  pointer: boolean;
  depth: number;
  spelling?: string;
};
type MethodVisit = { depth: number; repeated: boolean };

function declaredMethod(receiver: Receiver, selector: Selector, via: Route): DirectLookup {
  const { type, pointer } = receiver;
  const def = type?.declaration;
  if (!def) {
    if (!type?.identity || (type.kind === 'scalar' && type.identity === type.base)) return 'absent';
    return;
  }
  const indexes = via.declarationContext?.indexes;
  if (!indexes) return;
  if (selector.owner && differentPackage(selector, goIndexPackage(def.filePath, indexes)))
    return 'absent';
  const { name } = selector;
  const method = goReceiverMethod(def, name, true, indexes);
  if (method === undefined) return;
  if (method === false) return 'absent';
  // A directly declared pointer method shadows deeper selectors even on a value.
  if (!pointer && !goReceiverMethod(def, name, false, indexes)) return false;
  return { signature: method.def, site: { scope: method.scope, position: method.def.nameRange } };
}

function embeddedReceiver(
  element: string,
  parent: Receiver,
  site: GoStructure['site'],
  via: Route,
): Receiver {
  const type = goElementType({ site, element }, via);
  const spelling = `${site?.scope}:${site?.position?.startLine}:${site?.position?.startCol}:${element}`;
  const depth = parent.depth + 1;
  if (type?.kind === 'pointer')
    return { type: goElementType(type, via), pointer: true, depth, spelling };
  return { type, pointer: parent.pointer, depth, spelling };
}

function methodAtReceiver(
  receiver: Receiver,
  selector: Selector,
  via: Route,
  pending: Receiver[],
): DirectLookup {
  const { type } = receiver;
  if (!type) return;
  if (type.kind === 'interface') {
    const method = interfaceMethod(type, selector, via);
    return method === false ? 'absent' : method;
  }
  const fields = type.kind === 'struct' ? type.fields?.() : undefined;
  if (
    type.kind === 'struct' &&
    !differentPackage(selector, type.fieldPackage) &&
    fields?.some((field) => field.name === selector.name)
  )
    return false;
  const direct = declaredMethod(receiver, selector, via);
  if (direct !== 'absent' || type.kind !== 'struct') return direct;
  if (!fields) return;
  for (const field of fields) {
    if (!field.embedded) continue;
    pending.push(embeddedReceiver(field.type, receiver, type.site, via));
  }
  return 'absent';
}

function skipMethodVisit(receiver: Receiver, seen: Map<string, MethodVisit>): boolean {
  const identity = receiver.type?.identity ?? receiver.spelling;
  if (!identity) return false;
  const key = (receiver.pointer ? '*' : '') + identity;
  const prior = seen.get(key);
  if (!prior) {
    seen.set(key, { depth: receiver.depth, repeated: false });
    return false;
  }
  // Two paths at the first depth suffice to detect ambiguity, including in a diamond.
  if (prior.depth < receiver.depth || prior.repeated) return true;
  prior.repeated = true;
  return false;
}

/** Go promotes a selector at its shallowest depth. Two paths at the same depth are ambiguous. */
function receiverMethod(
  base: GoIndexType,
  pointer: boolean,
  selector: Selector,
  via: Route,
): GoScopedSignature | false | undefined {
  const pending: Receiver[] = [{ type: base, pointer, depth: 0 }];
  const seen = new Map<string, MethodVisit>();
  let match: MethodCandidate | undefined;
  let matchDepth = Number.POSITIVE_INFINITY;
  for (const receiver of pending) {
    if (receiver.depth > matchDepth) break;
    if (skipMethodVisit(receiver, seen)) continue;
    const candidate = methodAtReceiver(receiver, selector, via, pending);
    if (candidate === undefined) return;
    if (candidate === 'absent') continue;
    if (match !== undefined) return false;
    match = candidate;
    matchDepth = receiver.depth;
  }
  return match ?? false;
}

export function goMissingRequiredMethod(
  key: GoStructure,
  operand: GoIndexType,
  via: Route,
): boolean {
  const pointer = operand.kind === 'pointer';
  const base = pointer ? goElementType(operand, via) : operand;
  if (!base) return false;
  const resolve = (shape: GoElementSpelling) => goElementType(shape, via);
  for (const layer of goInterfaceLayers(key, resolve)) {
    for (const signature of layer?.methods ?? []) {
      const { name } = signature;
      const owner = /^\p{Lu}/u.test(name) ? undefined : methodPackage(layer.site, via);
      const method = receiverMethod(base, pointer, { name, owner }, via);
      if (
        method === false ||
        (method &&
          differentGoSignatures(method, { signature, site: layer.site }, (left, right) =>
            knownGoTypesDiffer(left, right, resolve, 1),
          ))
      )
        return true;
    }
  }
  return false;
}
