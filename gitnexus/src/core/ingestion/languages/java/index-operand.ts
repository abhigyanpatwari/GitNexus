import type { IndexOperand, Scope, ScopeId, SourcePosition, TypeParameter } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import {
  bindsTypeParameter,
  isClassLike,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { getJavaPackageFact } from './package-facts.js';

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
const NON_INDEX_PRIMITIVES = new Set(['boolean', 'long', 'float', 'double']);
const INDEX_BOXES = new Set(['Byte', 'Short', 'Character', 'Integer']);
const INDEX_PRIMITIVES = new Set(['byte', 'short', 'char', 'int']);

interface TypeSite {
  readonly scope: ScopeId;
  readonly position?: SourcePosition;
}

/** JLS 15.10.3 applies unary numeric promotion to each array index. */
export function javaIndexOperand(subscript: SyntaxNode): IndexOperand | undefined {
  let node = subscript.childForFieldName('index');
  while (node?.type === 'parenthesized_expression' || node?.type === 'unary_expression') {
    if (node.childForFieldName('operator')?.type === '!')
      return { kind: 'literal', value: 'invalid' };
    node =
      node.childForFieldName('operand') ??
      node.namedChildren.find((child) => !child.isExtra) ??
      null;
  }
  if (node === null) return undefined;
  if (node.type === 'identifier') return { kind: 'binding', value: node.text };
  if (
    ['true', 'false', 'null_literal', 'string_literal'].includes(node.type) ||
    node.type.endsWith('_floating_point_literal') ||
    (node.type.endsWith('_integer_literal') && /[lL]$/.test(node.text))
  )
    return { kind: 'literal', value: 'invalid' };
  return undefined;
}

function declaredParameters(scope: Scope, name: string): readonly TypeParameter[] {
  const own =
    scope.typeParameters ??
    scope.ownedDefs
      .filter(
        ({ declarationRange }) =>
          declarationRange?.startLine === scope.range.startLine &&
          declarationRange.startCol === scope.range.startCol,
      )
      .flatMap((def) => def.typeParameters ?? []);
  return own.filter((parameter) => parameter.name === name);
}

function findIndexTypeParameter(
  name: string,
  site: TypeSite,
  indexes: ScopeResolutionIndexes,
): { parameter: TypeParameter; site: TypeSite } | 'class' | undefined {
  const classClaim = lookupNameClaim(site.scope, name, indexes, {
    purpose: 'type',
    position: site.position,
  });
  for (const id of [site.scope, ...indexes.scopeTree.getAncestors(site.scope)]) {
    const scope = indexes.scopeTree.getScope(id);
    if (!scope || scope.kind === 'Module') break;
    const matches = declaredParameters(scope, name);
    if (matches.length > 1) return undefined;
    if (matches.length === 1)
      return { parameter: matches[0], site: { scope: id, position: scope.range } };
    if (classClaim.scope?.id === id && classClaim.bindings.some(({ def }) => isClassLike(def.type)))
      return 'class';
  }
  return undefined;
}

function writtenIndexType(name: string, context: IndexRoute['declarationContext']) {
  const binding = context?.operandBinding;
  if (!binding || !context) return { name };
  let site: TypeSite = { scope: binding.declaredAtScope, position: binding.lookupPosition };
  const seen = new Set<TypeParameter>();
  while (bindsTypeParameter(site.scope, name, context.indexes)) {
    const decl = findIndexTypeParameter(name, site, context.indexes);
    if (decl === 'class') break;
    if (!decl || seen.has(decl.parameter)) return undefined;
    seen.add(decl.parameter);
    // The first Java bound is the class bound. An unbounded type parameter extends Object.
    name = decl.parameter.bound?.split('&', 1)[0]?.trim() ?? 'java.lang.Object';
    site = decl.site;
  }
  return { name, site };
}

function projectBox(name: string, site: TypeSite, indexes: ScopeResolutionIndexes): boolean {
  const claim = lookupNameClaim(site.scope, name, indexes, {
    purpose: 'type',
    position: site.position,
  });
  if (claim.status !== 'resolved' || claim.bindings.length === 0) return false;
  return claim.bindings.every(({ def }) => {
    const pkg = getJavaPackageFact(def.filePath);
    return isClassLike(def.type) && pkg?.status === 'known' && pkg.packageName !== 'java.lang';
  });
}

function nonIndexReference(
  name: string,
  site?: TypeSite,
  context?: IndexRoute['declarationContext'],
): boolean {
  if (name.includes('.'))
    return !name.startsWith('java.lang.') || !INDEX_BOXES.has(name.slice('java.lang.'.length));
  if (!site || !context) return false;
  // Java has no type aliases or user-defined unboxing. An ordinary simple name
  // must be one of the four platform wrappers for promotion to yield int.
  return !INDEX_BOXES.has(name) || projectBox(name, site, context.indexes);
}

export function invalidJavaIndex(via: IndexRoute): boolean {
  const operand = via.operand;
  if (operand === undefined) return false;
  if (operand.kind === 'literal') return operand.value === 'invalid';
  const type = writtenIndexType(operand.value, via.declarationContext);
  if (!type || !type.name || type.name === 'var' || /[@/]/.test(type.name)) return false;
  const name = type.name.replace(/\s+/g, '');
  if (INDEX_PRIMITIVES.has(name)) return false;
  if (NON_INDEX_PRIMITIVES.has(name) || name.endsWith('[]') || name.includes('<')) return true;
  return nonIndexReference(name, type.site, via.declarationContext);
}
