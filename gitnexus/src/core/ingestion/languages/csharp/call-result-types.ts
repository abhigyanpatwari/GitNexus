import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import {
  bindsTypeParameter,
  findClassBindingInScope,
} from '../../scope-resolution/scope/walkers.js';
import {
  csharpArraySuffix,
  csharpScalarType,
  renderCsharpHeritageType,
} from './heritage-type-shape.js';
import { canonicalName } from './identifiers.js';
import type { Scope, SymbolDefinition, TypeRef } from 'gitnexus-shared';

const parameterPositions = new WeakMap<Scope, ReadonlyMap<string, number>>();

function namedParameterIndex(
  scope: Scope | undefined,
  name: string,
  count: number | undefined,
): number {
  if (!scope) return -1;
  let positions = parameterPositions.get(scope);
  if (!positions) {
    const parameters = [...scope.typeBindings].filter(
      ([, ref]) => ref.source === 'parameter-annotation',
    );
    parameters.sort(
      ([, a], [, b]) =>
        (a.bindingRange?.startLine ?? 0) - (b.bindingRange?.startLine ?? 0) ||
        (a.bindingRange?.startCol ?? 0) - (b.bindingRange?.startCol ?? 0),
    );
    positions = new Map(parameters.map(([parameter], index) => [canonicalName(parameter), index]));
    parameterPositions.set(scope, positions);
  }
  return positions.size === count ? (positions.get(name) ?? -1) : -1;
}

interface TupleResult {
  readonly root?: string;
  readonly elements: Map<string, readonly string[]>;
}
const tuples = new WeakMap<SymbolDefinition, TupleResult>();

function tupleElement(callee: SymbolDefinition, type: string, indices: string): string | undefined {
  let tuple = tuples.get(callee);
  if (!tuple) {
    const root = renderCsharpHeritageType(withoutTypeComments(type), undefined, false, {
      omitLabels: true,
      visit() {
        /* Only element types enter dispatch. */
      },
    });
    tuple = { root, elements: new Map() };
    tuples.set(callee, tuple);
  }
  let current = tuple.root;
  for (const index of indices.split('.')) {
    if (!current?.startsWith('(') || !current.endsWith(')')) return undefined;
    let elements = tuple.elements.get(current);
    if (!elements) {
      elements = typeApplicationArguments('<' + current.slice(1, -1) + '>') ?? [];
      tuple.elements.set(current, elements);
    }
    current = elements[Number(index)];
  }
  return current;
}

function constructedArgumentResult(
  callee: SymbolDefinition,
  returned: TypeRef,
  route: string,
): TypeRef | undefined {
  const formals = callee.typeParameters;
  if (!formals?.length) return returned;
  if (!formals.some((formal) => formal.name === returned.rawName))
    return csharpScalarType(returned.rawName) ? returned : undefined;
  if (
    formals.length !== 1 ||
    callee.parameterTypes?.length !== 1 ||
    callee.parameterTypes[0] !== returned.rawName
  )
    return undefined;
  const [type, scope] = JSON.parse(route) as [string, string];
  return { rawName: type, declaredAtScope: scope, source: 'constructor-inferred' };
}

interface OutputRoute {
  output: string | number;
  input?: string | number;
  constructed?: [string, string];
}

function outputRoute(route: string): OutputRoute {
  if (route.startsWith('{')) return JSON.parse(route) as OutputRoute;
  return {
    output: route.startsWith('named-out:')
      ? route.slice('named-out:'.length)
      : Number(route.slice('out:'.length)),
  };
}

function outputType(
  callee: SymbolDefinition,
  returned: TypeRef,
  scope: Scope | undefined,
  route: OutputRoute,
): TypeRef | undefined {
  const index = (key: string | number) =>
    typeof key === 'number' ? key : namedParameterIndex(scope, key, callee.parameterCount);
  const parameters = callee.declaredParameterTypes ?? callee.parameterTypes;
  const formal = parameters?.[index(route.output)];
  if (!formal?.startsWith('out ')) return undefined;
  const type = formal.slice(4);
  if (
    route.input !== undefined &&
    route.constructed &&
    callee.parameterCount === 2 &&
    callee.typeParameters?.length === 1 &&
    callee.typeParameters[0].name === type &&
    parameters?.[index(route.input)] === type
  ) {
    const [rawName, declaredAtScope] = route.constructed;
    return { rawName, declaredAtScope, source: 'constructor-inferred' };
  }
  // An unsubstituted formal remains a type parameter of its own callee.
  return { ...returned, rawName: csharpScalarType(type)?.name ?? type, declaredSpelling: type };
}

/** Each projection is applied only after the pipeline has selected the producing overload. */
export const csharpCallResultElementType: NonNullable<ScopeResolver['callResultElementType']> = (
  callee,
  returned,
  route,
  scopes,
) => {
  if (route.startsWith('[')) return constructedArgumentResult(callee, returned, route);
  if (!route.startsWith('tuple:'))
    return outputType(
      callee,
      returned,
      scopes.scopeTree.getScope(returned.declaredAtScope),
      outputRoute(route),
    );
  const type = tupleElement(callee, returned.rawName, route.slice('tuple:'.length));
  if (!type) return undefined;
  const scalar = csharpScalarType(type);
  return { ...returned, rawName: scalar?.name ?? type, declaredSpelling: type };
};

/** Keep the array receiver intact and resolve the contextual dynamic spelling in its declaring scope. */
export const csharpProjectedReceiverOwner: NonNullable<ScopeResolver['selectReceiverTypeOwner']> = (
  receiver,
  _site,
  scopes,
) => {
  if (receiver.rawName.endsWith(']') && csharpArraySuffix(receiver.rawName)) return null;
  if (
    receiver.source === 'assignment-inferred' &&
    receiver.declaredSpelling !== undefined &&
    csharpScalarType(receiver.declaredSpelling)?.name === receiver.rawName &&
    bindsTypeParameter(receiver.declaredAtScope, canonicalName(receiver.rawName), scopes)
  )
    return null;
  if (receiver.rawName !== 'dynamic' && receiver.declaredSpelling !== 'dynamic') return undefined;
  // A workspace type named dynamic makes even the unescaped spelling a static type in C#.
  const owner = findClassBindingInScope(receiver.declaredAtScope, 'dynamic', scopes, undefined, {
    purpose: 'type',
    position: receiver.lookupPosition,
  });
  if (owner) return owner;
  return receiver.rawName === 'dynamic' ? null : undefined;
};
