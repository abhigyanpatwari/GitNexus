import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import {
  differentGoSignatures,
  goInterfaceLayers,
  type GoScopedSignature,
} from './index-signatures.js';
import { goReceiverMethod, goStructHasNoEmbedding } from './index-constant.js';
import { goElementType, type GoIndexType } from './index-scalar.js';
import { knownGoTypesDiffer, type GoElementSpelling, type GoStructure } from './index-structure.js';

type Route = Extract<ElementAccessRoute, { kind: 'index' }>;
export function goInterfaceNeedsMethod(key: GoStructure, via: Route): boolean {
  for (const layer of goInterfaceLayers(key, (type) => goElementType(type, via)))
    if (layer?.needsMethod) return true;
  return false;
}

function interfaceMethod(
  source: GoStructure,
  name: string,
  via: Route,
): GoScopedSignature | false | undefined {
  let complete = true;
  for (const layer of goInterfaceLayers(source, (type) => goElementType(type, via))) {
    const method = layer?.methods?.find((candidate) => candidate.name === name);
    if (method) return { signature: method, site: layer.site };
    if (layer?.needsMethod === undefined) complete = false;
  }
  return complete ? false : undefined;
}

function receiverMethod(
  base: GoIndexType,
  pointer: boolean,
  name: string,
  via: Route,
): GoScopedSignature | false | undefined {
  if (base.kind === 'interface') return interfaceMethod(base, name, via);
  const indexes = via.declarationContext?.indexes;
  const def = base.declaration;
  if (!indexes || !def) return;
  const method = goReceiverMethod(def, name, pointer, indexes);
  if (method)
    return { signature: method.def, site: { scope: method.scope, position: method.def.nameRange } };
  if (base.kind === 'struct' && !goStructHasNoEmbedding(def, indexes)) return;
  if (method === false) return false;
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
      const method = receiverMethod(base, pointer, signature.name, via);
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
