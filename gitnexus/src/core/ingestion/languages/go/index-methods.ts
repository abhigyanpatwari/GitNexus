import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import type { GoArityMetadata } from './arity-metadata.js';
import { splitTopLevelGoList } from './generic-type-parameters.js';
import { goReceiverMethod, goStructHasNoEmbedding } from './index-constant.js';
import { goElementType, type GoIndexType } from './index-scalar.js';
import {
  compatibleGoTypes,
  type GoElementSpelling,
  type GoStructure,
  type GoTypeSite,
} from './index-structure.js';

type Route = Extract<ElementAccessRoute, { kind: 'index' }>;
interface Method {
  readonly signature: GoArityMetadata;
  readonly site?: GoTypeSite;
}

/** A method inherited from an embedded interface keeps its declaration scope. */
function* interfaceLayers(key: GoStructure, via: Route): Generator<GoStructure | undefined> {
  const pending = [key];
  const seen = new Set<string>();
  for (const next of pending) {
    yield next;
    for (const element of next.embedded ?? []) {
      const marker = `${next.site?.scope}:${next.site?.position?.startLine}:${next.site?.position?.startCol}:${element}`;
      if (seen.has(marker)) continue;
      seen.add(marker);
      const base = goElementType({ ...next, element }, via);
      if (base?.kind === 'interface') pending.push(base);
      else yield undefined;
    }
  }
}

export function goInterfaceNeedsMethod(key: GoStructure, via: Route): boolean {
  for (const layer of interfaceLayers(key, via)) if (layer?.needsMethod) return true;
  return false;
}

function interfaceMethod(
  source: GoStructure,
  name: string,
  via: Route,
): Method | false | undefined {
  let complete = true;
  for (const layer of interfaceLayers(source, via)) {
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
): Method | false | undefined {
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

function resultTypes(result: string | undefined): readonly string[] {
  if (!result) return [];
  return result.startsWith('(') && result.endsWith(')')
    ? splitTopLevelGoList(result.slice(1, -1))
    : [result];
}

function typesDiffer(
  left: readonly string[],
  right: readonly string[],
  actual: Method,
  required: Method,
  via: Route,
): boolean {
  if (left.length !== right.length) return true;
  const resolve = (shape: GoElementSpelling) => goElementType(shape, via);
  return left.some((text, i) => {
    const a = resolve({ element: text.replace(/^\.\.\./u, ''), site: actual.site });
    const b = resolve({
      element: right[i].replace(/^\.\.\./u, ''),
      site: required.site,
    });
    return a !== undefined && b !== undefined && !compatibleGoTypes(a, b, resolve, 1);
  });
}

function differentSignature(actual: Method, required: Method, via: Route): boolean {
  const a = actual.signature,
    b = required.signature;
  if (a.parameterCount === undefined || b.parameterCount === undefined) return false;
  if (a.parameterCount !== b.parameterCount) return true;
  if (
    a.requiredParameterCount !== undefined &&
    b.requiredParameterCount !== undefined &&
    a.requiredParameterCount !== b.requiredParameterCount
  )
    return true;
  if (typesDiffer(resultTypes(a.returnType), resultTypes(b.returnType), actual, required, via))
    return true;
  if (!a.parameterTypes || !b.parameterTypes) return false;
  return typesDiffer(a.parameterTypes, b.parameterTypes, actual, required, via);
}

export function goMissingRequiredMethod(
  key: GoStructure,
  operand: GoIndexType,
  via: Route,
): boolean {
  const pointer = operand.kind === 'pointer';
  const base = pointer ? goElementType(operand, via) : operand;
  if (!base) return false;
  for (const layer of interfaceLayers(key, via)) {
    for (const signature of layer?.methods ?? []) {
      const method = receiverMethod(base, pointer, signature.name, via);
      if (
        method === false ||
        (method && differentSignature(method, { signature, site: layer.site }, via))
      )
        return true;
    }
  }
  return false;
}
