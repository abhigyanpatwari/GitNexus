import { makeScopeId, type ScopeId, type SourcePosition, type TypeRef } from 'gitnexus-shared';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { indexAccessRoute } from '../../scope-resolution/passes/index-access.js';
import { goConstantInitializer } from './index-constant.js';
import { GO_BUILTIN_INT, GO_INDEX_SCALAR, goIndexType, selectGoName } from './index-scalar.js';

const TYPE_DECLARATIONS = new Set(['Class', 'Typedef', 'TypeAlias', 'Struct', 'Interface']);
const INT_RESULT_BUILTINS = new Set(['len', 'cap', 'copy']);
export const GO_PREDECLARED_VALUES = new Set(['true', 'false', 'nil']);

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
type Context = NonNullable<IndexRoute['declarationContext']>;
type Site = { scope: ScopeId; position?: SourcePosition };
type Operand = NonNullable<IndexRoute['operand']>;

function typedRoute(type: string, site: Site, route: IndexRoute): IndexRoute {
  const ctx = route.declarationContext;
  if (!ctx) return { ...route, operand: undefined };
  const operandBinding: TypeRef = {
    source: 'annotation',
    rawName: type,
    declaredAtScope: site.scope,
    lookupPosition: site.position,
  };
  return {
    ...route,
    operand: { kind: 'type', value: type },
    declarationContext: { ...ctx, operandBinding },
  };
}

function useSite(ctx: Context): Site {
  return { scope: ctx.useSite.inScope, position: ctx.useSite.atRange };
}

export function writtenGoType(type: string, route: IndexRoute): IndexRoute {
  const ctx = route.declarationContext;
  return ctx ? typedRoute(type, useSite(ctx), route) : { ...route, operand: undefined };
}

/** A call on a type name is a conversion. A function result is anchored at the function signature. */
export function calledGoOperand(name: string, route: IndexRoute): IndexRoute {
  const ctx = route.declarationContext;
  if (!ctx) return { ...route, operand: undefined };
  const site = useSite(ctx);
  const selected = selectGoName(name, site, ctx.indexes, 'value');
  if (selected === 'predeclared') {
    if (INT_RESULT_BUILTINS.has(name)) return typedRoute(GO_BUILTIN_INT, site, route);
    if (GO_INDEX_SCALAR.test(name) || name === 'any' || name === 'error')
      return typedRoute(name, site, route);
    return { ...route, operand: undefined };
  }
  if (!selected) return { ...route, operand: undefined };
  const { def } = selected;
  if (TYPE_DECLARATIONS.has(def.type)) return typedRoute(name, site, route);
  if (def.type !== 'Function' || !def.returnType || !def.declarationRange)
    return { ...route, operand: undefined };
  return typedRoute(
    def.returnType,
    {
      scope: makeScopeId({ filePath: def.filePath, range: def.declarationRange, kind: 'Function' }),
      position: def.nameRange,
    },
    route,
  );
}

/** Keep arbitrary expressions open. Go constants and function values have declaration evidence. */
export function namedGoOperand(
  name: string,
  route: IndexRoute,
  literal: (text: string) => Operand | undefined,
): IndexRoute {
  const ctx = route.declarationContext;
  if (!ctx) return { ...route, operand: undefined };
  const site = useSite(ctx);
  const selected = selectGoName(name, site, ctx.indexes, 'value');
  if (!selected || selected === 'predeclared') return { ...route, operand: undefined };
  const { def, scope } = selected;
  if (def.type === 'Function') return typedRoute('func()', site, route);
  if (def.type !== 'Const' && def.type !== 'Variable') return { ...route, operand: undefined };
  if (def.declaredType)
    return typedRoute(def.declaredType, { scope, position: def.nameRange }, route);
  const initializer = goConstantInitializer(def, ctx.indexes);
  const operand = initializer && literal(initializer.text);
  return operand ? { ...route, operand } : { ...route, operand: undefined };
}

export function signedGoOperand(
  name: string,
  route: IndexRoute,
  literal: (text: string) => Operand | undefined,
): IndexRoute {
  const ctx = route.declarationContext;
  if (!ctx) return { ...route, operand: undefined };
  if (
    GO_PREDECLARED_VALUES.has(name) &&
    selectGoName(name, useSite(ctx), ctx.indexes, 'value') === 'predeclared'
  )
    return { ...route, operand: { kind: 'literal', value: 'invalid' } };
  const binding = indexAccessRoute({ kind: 'binding', value: name }, ctx.useSite, ctx.indexes, {
    declaredAtScope: ctx.scope,
    lookupPosition: ctx.position,
  });
  const bound = binding.operand ? binding : namedGoOperand(name, route, literal);
  const operand = bound.operand;
  if (operand?.kind !== 'type') return { ...route, operand };
  const type = goIndexType(operand.value, bound, 'operand');
  if (!type) return { ...route, operand: undefined };
  return type.kind === 'scalar' && type.base !== 'bool' && type.base !== 'string'
    ? { ...route, operand: bound.operand, declarationContext: bound.declarationContext }
    : { ...route, operand: { kind: 'literal', value: 'invalid' } };
}
