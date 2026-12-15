import {
  makeScopeId,
  type IndexOperand,
  type Scope,
  type ScopeId,
  type SourcePosition,
  type TypeParameter,
} from 'gitnexus-shared';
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

const NON_INDEX_EXPRESSIONS = new Set([
  'true',
  'false',
  'null_literal',
  'string_literal',
  'class_literal',
  'array_creation_expression',
  'lambda_expression',
  'method_reference',
  'instanceof_expression',
]);

function oversizedInteger(node: SyntaxNode): boolean {
  const token = node.text.replaceAll('_', '');
  if (/[lL]$/.test(token)) return true;
  const decimal = node.type === 'decimal_integer_literal';
  let digits = token;
  if (node.type === 'octal_integer_literal') digits = '0o' + token.slice(1);
  // Very long inputs can contain leading zeroes; compare the significant width first.
  const significant = digits.replace(/^(?:0[xXbBoO])?0*/, '');
  if (significant.length > 32) return true;
  if (!significant) return false;
  const prefix = /^(0[xXbBoO])/.exec(digits)?.[1] ?? '';
  const bound = decimal ? 2147483647n : 0xffffffffn;
  const value = BigInt(prefix + significant);
  // Decimal 2147483648 is permitted only as the direct operand of unary minus.
  return (
    value > bound &&
    !(decimal && value === bound + 1n && node.parent?.childForFieldName('operator')?.type === '-')
  );
}

function stringFormatResult(node: SyntaxNode): boolean {
  return (
    node.type === 'method_invocation' &&
    node.childForFieldName('name')?.text === 'formatted' &&
    node.childForFieldName('object')?.type === 'string_literal'
  );
}

function enumFieldToken(node: SyntaxNode): string | undefined {
  if (node.type !== 'field_access') return;
  const owner = node.childForFieldName('object');
  const member = node.childForFieldName('field');
  if (owner?.type === 'identifier' && member?.type === 'identifier')
    return 'field.' + owner.text + '.' + member.text;
}

function incompatibleIndexExpression(node: SyntaxNode): boolean {
  if (NON_INDEX_EXPRESSIONS.has(node.type) || node.type.endsWith('_floating_point_literal'))
    return true;
  if (node.type.endsWith('_integer_literal')) return oversizedInteger(node);
  const type = node.childForFieldName('type');
  if (node.type === 'cast_expression')
    return type?.type === 'array_type' || NON_INDEX_PRIMITIVES.has(type?.text);
  if (node.type !== 'object_creation_expression' || !type) return false;
  // None of the four unboxable, final wrapper classes can have a subclass.
  return !INDEX_BOXES.has(type.text.replace(/^java\.lang\./, ''));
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
  if (!node) return undefined;
  if (node.type === 'identifier') return { kind: 'binding', value: node.text };
  if (node.type === 'cast_expression' || node.type === 'object_creation_expression') {
    const type = node.childForFieldName('type');
    if (type?.type === 'type_identifier' || type?.type === 'scoped_type_identifier')
      return { kind: 'literal', value: 'type.' + type.text };
  }
  const field = enumFieldToken(node);
  if (field) return { kind: 'literal', value: field };
  if (stringFormatResult(node) || incompatibleIndexExpression(node))
    return { kind: 'literal', value: 'invalid' };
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
  if (!context) return { name };
  let site: TypeSite = binding
    ? { scope: binding.declaredAtScope, position: binding.lookupPosition }
    : { scope: context.useSite.inScope, position: context.useSite.atRange };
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

function enumIndexField(value: string, context: IndexRoute['declarationContext']): boolean {
  if (!context || !value.startsWith('field.')) return false;
  const [, owner, member] = value.split('.');
  const { useSite, indexes } = context;
  const claim = lookupNameClaim(useSite.inScope, owner, indexes, {
    purpose: 'value',
    position: useSite.atRange,
  });
  if (claim.typeBinding || claim.bindings.some(({ def }) => def.type !== 'Enum')) return false;
  const resolved = lookupNameClaim(useSite.inScope, owner, indexes, {
    purpose: 'type',
    position: useSite.atRange,
  });
  const def = resolved.bindings[0]?.def;
  if (
    def?.type !== 'Enum' ||
    !def.declarationRange ||
    resolved.bindings.some((b) => b.def.nodeId !== def.nodeId)
  )
    return false;
  const scope = indexes.scopeTree.getScope(
    makeScopeId({ filePath: def.filePath, kind: 'Class', range: def.declarationRange }),
  );
  const type = scope?.typeBindings.get(member)?.rawName;
  return type === owner || type?.startsWith(owner + '$') === true;
}

export function invalidJavaIndex(via: IndexRoute): boolean {
  const operand = via.operand;
  if (operand === undefined) return false;
  // Both casts and constructor expressions resolve their written type at the use site.
  // Older capture caches use cast. for the same evidence.
  const typed = operand.kind === 'literal' && /^(?:type|cast)\./.test(operand.value);
  if (operand.kind === 'literal' && !typed)
    return operand.value === 'invalid' || enumIndexField(operand.value, via.declarationContext);
  const type = writtenIndexType(
    typed ? operand.value.slice(5) : operand.value,
    via.declarationContext,
  );
  if (!type?.name || type.name === 'var' || /[@/]/.test(type.name)) return false;
  const name = type.name.replace(/\s+/g, '');
  if (INDEX_PRIMITIVES.has(name)) return false;
  if (NON_INDEX_PRIMITIVES.has(name) || name.endsWith('[]') || name.includes('<')) return true;
  return nonIndexReference(name, type.site, via.declarationContext);
}
