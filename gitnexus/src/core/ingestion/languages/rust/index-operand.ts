import {
  closedRustKey,
  declaredRustIndexOutput,
  dynIndexShape,
  rejectsDeclaredRustIndex,
  rejectsLocalRustBorrow,
  rangeMemberIsUnrelated,
  rustIndexOwnerName,
  rustKeyTypeParameter,
  rustVariantKey,
  unitRustKey,
} from './index-implementations.js';
import {
  makeScopeId,
  type ImportEdge,
  type IndexOperand,
  type NameClaimResult,
  type ParsedFile,
  type Range,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { indexAccessRoute } from '../../scope-resolution/passes/index-access.js';
import { indexOnlyElementType } from '../../type-extractors/shared.js';
import { syntaxOffsets } from '../../utils/type-parameters.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  extractTemplateArguments,
  typeApplicationArguments,
} from '../../utils/template-arguments.js';

import { rustUnboundedIndex, standardRustExpression } from './index-expressions.js';

const INDEX_LITERAL_TYPES: Readonly<Record<string, string>> = {
  string_literal: '&str',
  raw_string_literal: '&str',
  char_literal: 'char',
  boolean_literal: 'bool',
  float_literal: 'f64',
};
const INTEGER_SUFFIX = /(?:[iu](?:8|16|32|64|128|size))$/;
const NON_USIZE =
  /^(?:[iu](?:8|16|32|64|128)|isize|f32|f64|char|bool|&str|<negative>|<non-index>)$/;
const STANDARD_COLLECTION =
  /^(?:(?:::)?(std|alloc)::(?:vec|collections)::)?(Vec|VecDeque|HashMap|BTreeMap)\s*</;
function rustReferent(written: string): string {
  if (!written.startsWith('&')) return written;
  let rest = written.slice(1).trimStart();
  const lifetime = /^'\w+/.exec(rest);
  if (lifetime) rest = rest.slice(lifetime[0].length).trimStart();
  return rest.replace(/^mut\b/, '').trimStart();
}

function isNegativeNumber(node: SyntaxNode): boolean {
  if (node.type !== 'unary_expression' || node.firstChild?.type !== '-') return false;
  const literal = node.firstNamedChild?.type;
  return literal === 'integer_literal' || literal === 'float_literal';
}

const LINT_LEVEL = /\b(allow|warn|expect|deny|forbid)\s*\(([^)]*)\)/g;
const RADIX_DIGITS: Readonly<Record<string, RegExp>> = {
  '0b': /^[01]+$/,
  '0o': /^[0-7]+$/,
  '0x': /^[\da-f]+$/i,
};
const MAX_USIZE = (1n << 64n) - 1n;

function lintAllows(attribute: SyntaxNode, lint: string): boolean | undefined {
  for (const match of attribute.text.matchAll(LINT_LEVEL)) {
    if (match[2].split(',').some((item) => item.trim() === lint))
      return match[1] !== 'deny' && match[1] !== 'forbid';
  }
}

function innerLint(node: SyntaxNode, lint: string): boolean | undefined {
  if (node.type !== 'source_file' && node.type !== 'block' && node.type !== 'declaration_list')
    return;
  let previous: boolean | undefined;
  for (let child = node.firstNamedChild; child; child = child.nextNamedSibling) {
    if (child.isExtra) continue;
    if (child.type !== 'inner_attribute_item') break;
    previous = lintAllows(child, lint) ?? previous;
  }
  return previous;
}

function permitsIndexLint(node: SyntaxNode, lint: string): boolean {
  for (let at: SyntaxNode | null = node; at; at = at.parent) {
    const inner = innerLint(at, lint);
    if (inner !== undefined) return inner;
    for (
      let prev = at.previousNamedSibling;
      prev?.type === 'attribute_item' || prev?.isExtra;
      prev = prev.previousNamedSibling
    ) {
      if (prev.type !== 'attribute_item') continue;
      const level = lintAllows(prev, lint);
      if (level !== undefined) return level;
    }
  }
  return false;
}

/** Bound conversion even for parser input containing thousands of digits. */
function unsignedMagnitude(spelling: string): bigint | undefined {
  const raw = spelling.replace(INTEGER_SUFFIX, '').replaceAll('_', '');
  const prefix = /^0[box]/.exec(raw)?.[0] ?? '';
  const digits = raw.slice(prefix.length);
  const valid = RADIX_DIGITS[prefix] ?? /^\d+$/;
  if (!valid.test(digits)) return;
  const significant = digits.replace(/^0+/, '') || '0';
  if (significant.length > 64) return MAX_USIZE + 1n;
  return BigInt(prefix + significant);
}

function integerIndex(node: SyntaxNode): string {
  const suffix = INTEGER_SUFFIX.exec(node.text)?.[0];
  if (suffix && suffix !== 'usize') return suffix;
  const value = unsignedMagnitude(node.text);
  const inferred = suffix ?? '<integer>';
  if (value === undefined) return inferred;
  if (value > MAX_USIZE)
    return permitsIndexLint(node, 'overflowing_literals') ? inferred : '<overflow>';
  // With the default unconditional_panic lint an out-of-bounds constant is an error.
  // Other explicit integer types have already returned above. Only a
  // usize or unsuffixed literal also needs an ordinal for array bounds.
  return permitsIndexLint(node, 'unconditional_panic')
    ? inferred
    : '<ordinal>.' + value + (suffix ?? '');
}

function borrowedOperand(node: SyntaxNode): string | undefined {
  const inner = node.childForFieldName('value');
  if (!inner) return;
  if (inner.type === 'identifier') return '<borrow>.' + inner.text;
  const literal = INDEX_LITERAL_TYPES[inner.type];
  if (literal) return '&' + literal;
  if (inner.type === 'integer_literal')
    return '&' + (INTEGER_SUFFIX.exec(inner.text)?.[0] ?? '<integer>');
}

function literalRustIndex(operand: SyntaxNode, subscript: SyntaxNode): string | undefined {
  switch (operand.type) {
    case 'call_expression': {
      const callee = operand.childForFieldName('function');
      return callee?.type === 'identifier' ? '<call>.' + callee.text : undefined;
    }
    case 'closure_expression':
      return '<closure>';
    case 'type_cast_expression': {
      const cast = operand.childForFieldName('type');
      return cast?.type === 'primitive_type' ? '<cast>.' + cast.text : undefined;
    }
    case 'reference_expression':
      return borrowedOperand(operand);
    case 'range_expression': {
      const field = subscript.parent?.childForFieldName('field');
      return field ? `<range>.${field.text}` : '<range>';
    }
    case 'integer_literal':
      return integerIndex(operand);
    default:
      return isNegativeNumber(operand) ? '<negative>' : INDEX_LITERAL_TYPES[operand.type];
  }
}

export function rustIndexOperand(subscript: SyntaxNode): IndexOperand | undefined {
  let operand = subscript.lastNamedChild;
  while (operand?.type === 'parenthesized_expression') operand = operand.firstNamedChild;
  if (!operand) return;
  if (operand.type === 'identifier') {
    const parameter = rustUnboundedIndex(operand);
    if (parameter) return { kind: 'literal', value: '<parameter>.' + parameter };
    return { kind: 'binding', value: operand.text };
  }
  const value =
    rustVariantKey(operand) ??
    standardRustExpression(operand) ??
    literalRustIndex(operand, subscript);
  if (value) return { kind: 'literal', value };
}

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
const wildcardRoots = new WeakMap<ScopeResolutionIndexes['scopeTree'], Map<ScopeId, Set<string>>>();
const STANDARD_ROOTS = new Set(['std', 'alloc', 'core']);

const standardIndexImports = new WeakMap<ImportEdge, string>();
const STANDARD_COLLECTION_PATH =
  /^(?:::)?(std|alloc)::(?:vec::Vec|collections::(?:VecDeque|BTreeMap|HashMap))$/;
const importPosition = (name: string, range: Range) =>
  `${name}@${range.startLine}:${range.startCol}`;

function standardImportRoots(parsed: ParsedFile): Map<string, string> {
  const standard = new Map<string, string>();
  for (const imp of parsed.parsedImports) {
    const root = STANDARD_COLLECTION_PATH.exec(imp.targetRaw)?.[1];
    if (imp.kind === 'named' && imp.atRange && root) {
      standard.set(importPosition(imp.localName, imp.atRange), root);
    }
  }
  return standard;
}

/** Linked globs already publish their actual names. An unresolved glob may
 * supply a different Vec or a primitive type alias at the declaration site. */
function unresolvedGlobs(parsed: ParsedFile): Map<string, Set<string>> {
  const roots = new Map<string, Set<string>>();
  for (const imp of parsed.parsedImports) {
    if (imp.kind !== 'wildcard' || !imp.atRange) continue;
    const key = importPosition('', imp.atRange);
    const names = roots.get(key) ?? new Set<string>();
    names.add(imp.targetRaw.replace(/^::/, '').split('::', 1)[0]);
    roots.set(key, names);
  }
  return roots;
}

function registerRustIndexImport(
  scope: ScopeId,
  edge: ImportEdge,
  standard: Map<string, string>,
  globs: Map<string, Set<string>>,
  byScope: Map<ScopeId, Set<string>>,
): void {
  if (!edge.atRange || edge.linkStatus !== 'unresolved') return;
  if (edge.kind !== 'wildcard-expanded') {
    const root = standard.get(importPosition(edge.localName, edge.atRange));
    if (root) standardIndexImports.set(edge, root);
    return;
  }
  const roots = globs.get(importPosition('', edge.atRange));
  if (!roots?.size) return;
  const visible = byScope.get(scope) ?? new Set<string>();
  for (const root of roots) visible.add(root);
  byScope.set(scope, visible);
}

export function registerRustIndexImports(parsed: ParsedFile, scopes: ScopeResolutionIndexes): void {
  const standard = standardImportRoots(parsed);
  const globs = unresolvedGlobs(parsed);
  if (!standard.size && !globs.size) return;
  const byScope = wildcardRoots.get(scopes.scopeTree) ?? new Map<ScopeId, Set<string>>();
  for (const scope of parsed.scopes) {
    for (const edge of scopes.imports.statementsAt(scope.id) ?? [])
      registerRustIndexImport(scope.id, edge, standard, globs, byScope);
  }
  if (byScope.size) wildcardRoots.set(scopes.scopeTree, byScope);
}

function foreignGlobAt(via: IndexRoute, start?: ScopeId): boolean {
  const context = via.declarationContext;
  if (!context) return false;
  const tree = context.indexes.scopeTree;
  const byScope = wildcardRoots.get(tree);
  if (!byScope) return false;
  for (let scope = tree.getScope(start ?? context.scope); scope; scope = tree.getParent(scope.id)) {
    for (const root of byScope.get(scope.id) ?? []) {
      if (!STANDARD_ROOTS.has(root) || via.hasDeclaration?.(root)) return true;
    }
    if (scope.kind === 'Namespace') break;
  }
  return false;
}

/** Workspace fallback can supply a namesake from a sibling inline module.
 * Only its declaring lexical scope (or an import) can make it visible here. */
function visibleRustType(
  def: SymbolDefinition,
  via: IndexRoute,
  kind: 'Block' | 'Class' | 'Function' = def.type === 'TypeAlias' ? 'Block' : 'Class',
): boolean {
  const ctx = via.declarationContext;
  if (!ctx || !def.declarationRange) return true;
  const tree = ctx.indexes.scopeTree;
  const own = makeScopeId({ filePath: def.filePath, range: def.declarationRange, kind });
  const host = tree.getParent(own);
  if (!host) return true;
  for (const start of [ctx.scope, ctx.useSite.inScope]) {
    for (let scope = tree.getScope(start); scope; scope = tree.getParent(scope.id)) {
      if (scope.id === host.id) return true;
      if (scope.kind === 'Namespace') break;
    }
  }
  return false;
}

function shadowsRustCollection(
  claim: NameClaimResult,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  if (!claim.imports.length)
    return !claim.bindings.length || claim.bindings.some(({ def }) => visibleRustType(def, via));
  if (claim.bindings.length) return true;
  return claim.imports.some((edge) => {
    const root = standardIndexImports.get(edge);
    return root === undefined || via.hasDeclaration?.(root);
  });
}

function isStandardCollection(
  match: RegExpExecArray,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  if (match[1]) return !via.hasDeclaration?.(match[1]);
  let explicitlyImported = false;
  const shadow = via.hasDeclaration?.(match[2], (claim) => {
    if (shadowsRustCollection(claim, via)) return true;
    if (claim.imports.length) explicitlyImported = true;
    return false;
  });
  return !shadow && (explicitlyImported || !foreignGlobAt(via));
}

function borrowsPrimitiveIndex(
  type: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  const ctx = via.declarationContext;
  if (type.startsWith('<borrow>.') && ctx) {
    const bound = indexAccessRoute(
      { kind: 'binding', value: type.slice('<borrow>.'.length) },
      ctx.useSite,
      ctx.indexes,
      {
        declaredAtScope: ctx.scope,
        lookupPosition: ctx.position,
      },
    );
    if (bound.operand?.kind !== 'type') return false;
    type = '&' + bound.operand.value;
  }
  if (!type.startsWith('&')) return false;
  const pointee = rustReferent(type);
  return (
    (pointee === 'usize' || pointee === '<integer>' || NON_USIZE.test(pointee)) &&
    !via.hasDeclaration?.(pointee)
  );
}

function incompatibleSequenceKey(type: string, via: IndexRoute): boolean {
  return (
    type === '<closure>' ||
    type === '<overflow>' ||
    NON_USIZE.test(type) ||
    borrowsPrimitiveIndex(type, via)
  );
}

function checkRangeMember(container: string, via: IndexRoute): void {
  const value = via.operand?.value;
  if (!value?.startsWith('<range>.')) return;
  const written = rustReferent(container.trim());
  const arr = boxedArray(written, via) ?? written;
  let element: string | undefined;
  if (arr.startsWith('[') && arr.endsWith(']')) element = rustArrayElement(arr);
  else {
    const standard = STANDARD_COLLECTION.exec(written);
    if (standard?.[2] === 'Vec' && isStandardCollection(standard, via))
      element = typeApplicationArguments(written)?.[0];
    else if (!builtinRustText(written, via)) return;
  }
  if (rangeMemberIsUnrelated(value.slice(8), element, via)) via.markMemberlessElement?.();
}

function builtinRustText(written: string, via: IndexRoute): boolean {
  return (
    written === 'str' ||
    (written === 'String' && !via.hasDeclaration?.('String') && !foreignGlobAt(via))
  );
}

/** Primitive keys borrow themselves. String additionally borrows str. An
 * application-defined key can implement Borrow for any of these types. */
function incompatibleBorrowedMapKey(key: string, operand: string, via: IndexRoute): boolean {
  if (!operand.startsWith('&') || via.hasDeclaration?.(key) || foreignGlobAt(via)) return false;
  if (key !== 'String' && key !== 'usize' && !NON_USIZE.test(key)) return false;
  const borrowed = operand.slice(1);
  if (borrowed === '<integer>') return !/^(?:[iu](?:8|16|32|64|128|size))$/.test(key);
  if (borrowed !== 'str' && borrowed !== 'usize' && !NON_USIZE.test(borrowed)) return false;
  return key !== borrowed && !((key === 'String' || key === '&str') && borrowed === 'str');
}

function boxedArray(written: string, via: IndexRoute): string | undefined {
  const box = /^(?:(?:::)?(std|alloc)::boxed::)?Box\s*</.exec(written);
  if (!box || via.hasDeclaration?.(box[1] ?? 'Box') || (!box[1] && foreignGlobAt(via))) return;
  const element = extractTemplateArguments(written)?.[0];
  if (element?.startsWith('[') && element.endsWith(']')) return element;
}

function unindexablePrimitiveKey(written: string, key: string, via: IndexRoute): boolean {
  const pointerOrTuple =
    written.startsWith('*const ') ||
    written.startsWith('*mut ') ||
    (written.startsWith('(') && written.includes(','));
  const text = builtinRustText(written, via);
  if (!pointerOrTuple && !text) return false;
  if (key.startsWith('<range>')) return pointerOrTuple;
  return (
    key === '<integer>' ||
    key === 'usize' ||
    key === '<overflow>' ||
    key === '<closure>' ||
    NON_USIZE.test(key) ||
    borrowsPrimitiveIndex(key, via)
  );
}

/** A function item and the value returned by calling it have different index types. */
function rustFunctionKey(name: string, via: IndexRoute, called: boolean): string | undefined {
  const ctx = via.declarationContext;
  if (!ctx) return;
  const { indexes, useSite } = ctx;
  const claim = lookupNameClaim(useSite.inScope, name, indexes, {
    purpose: 'value',
    position: useSite.atRange,
  });
  if (claim.status !== 'resolved') return;
  const def = claim.bindings[0]?.def;
  if (!def || claim.bindings.some((binding) => binding.def.nodeId !== def.nodeId)) return;
  if (def.type === 'Const' && !called && !claim.imports.length) {
    const visible = [useSite.inScope, ...indexes.scopeTree.getAncestors(useSite.inScope)].some(
      (id) => indexes.scopeTree.getScope(id)?.ownedDefs.some((item) => item.nodeId === def.nodeId),
    );
    if (
      visible &&
      def.declaredType &&
      (def.declaredType === 'usize' || NON_USIZE.test(def.declaredType)) &&
      !via.hasDeclaration?.(def.declaredType)
    )
      return def.declaredType;
    return;
  }
  if (def.type !== 'Function' || (!claim.imports.length && !visibleRustType(def, via, 'Function')))
    return;
  if (!called) return '<closure>';
  if (claim.imports.length) return;
  return rustReturnKey(def, name, via, indexes);
}

function rustReturnKey(
  def: SymbolDefinition,
  name: string,
  via: IndexRoute,
  indexes: ScopeResolutionIndexes,
): string | undefined {
  const fn =
    def.declarationRange &&
    indexes.scopeTree.getScope(
      makeScopeId({ filePath: def.filePath, kind: 'Function', range: def.declarationRange }),
    );
  // Function return annotations are hoisted to their declaration's enclosing scope.
  const binding = fn && indexes.scopeTree.getParent(fn.id)?.typeBindings.get(name);
  const spelling = def.returnType ?? binding?.declaredSpelling ?? binding?.rawName;
  if (spelling && NON_USIZE.test(spelling) && !via.hasDeclaration?.(spelling)) return spelling;
}

function rustOperandRoute(via: IndexRoute): IndexRoute {
  if (via.operand || !via.untypedBinding) return via;
  const untyped = via.untypedBinding();
  if (!untyped) return via;
  const value =
    rustFunctionKey(untyped.name, untyped.route, false) ?? unitRustKey(untyped.name, untyped.route);
  return value ? { ...untyped.route, operand: { kind: 'literal', value } } : via;
}

function standardValueVisible(name: string, via: IndexRoute): boolean {
  const ctx = via.declarationContext;
  if (!ctx || foreignGlobAt(via, ctx.useSite.inScope)) return false;
  const { indexes, useSite } = ctx;
  const claim = lookupNameClaim(useSite.inScope, name, indexes, {
    purpose: 'value',
    position: useSite.atRange,
  });
  if (claim.imports.length || claim.typeBinding) return false;
  const ids = new Set(claim.bindings.map(({ def }) => def.nodeId));
  for (const id of [useSite.inScope, ...indexes.scopeTree.getAncestors(useSite.inScope)]) {
    if (indexes.scopeTree.getScope(id)?.ownedDefs.some((def) => ids.has(def.nodeId))) return false;
  }
  return true;
}

function rustExpressionType(type: string, via: IndexRoute): string | undefined {
  if (type.startsWith('<neg>.')) return rustFunctionKey(type.slice(6), via, false);
  const [, root, member] = type.split('.');
  if (member === 'ptr') return via.hasDeclaration?.(root) ? undefined : '<non-index>';
  return standardValueVisible(root, via) ? '<non-index>' : undefined;
}

function rustKeyType(
  key: NonNullable<IndexRoute['operand']>,
  via: IndexRoute,
  use: 'builtin' | 'declared' = 'builtin',
): string | undefined {
  const type = key.value.trim();
  if (type.startsWith('<ordinal>.')) return INTEGER_SUFFIX.exec(type)?.[0] ?? '<integer>';
  // An unbounded K is not a built-in sequence index. A workspace Index<K>
  // implementation can still require that same generic parameter.
  if (type.startsWith('<parameter>.')) return use === 'declared' ? type : '<non-index>';
  if (key.kind === 'type' && rustKeyTypeParameter(type, via))
    return use === 'declared' ? '<parameter>.' + type : '<non-index>';
  if (type.startsWith('<standard>.') || type.startsWith('<neg>.'))
    return rustExpressionType(type, via);
  if (type.startsWith('<call>.')) return rustFunctionKey(type.slice('<call>.'.length), via, true);
  if (type.startsWith('<cast>.')) {
    const cast = type.slice('<cast>.'.length);
    return via.hasDeclaration?.(cast) ? undefined : cast;
  }
  if (
    key.kind === 'type' &&
    (via.hasDeclaration?.(type.replace(/^&/, '')) ||
      foreignGlobAt(via, via.declarationContext?.operandBinding?.declaredAtScope))
  )
    return;
  return type;
}

function rejectsNominalSequenceKey(written: string, type: string, via: IndexRoute): boolean {
  const nominal = type.startsWith('<unit>.') || type.startsWith('<variant>.');
  if (!nominal) return false;
  if (boxedArray(written, via)) return closedRustKey(type, via, 'Box');
  const standard = STANDARD_COLLECTION.exec(written);
  if (
    written.startsWith('[') ||
    written.startsWith('(') ||
    written.startsWith('*') ||
    written === 'String' ||
    (standard && isStandardCollection(standard, via))
  )
    return closedRustKey(type, via, standard?.[2] ?? written);
  return false;
}

function incompatibleRustKey(container: string, via: IndexRoute): boolean {
  const type = via.operand && rustKeyType(via.operand, via);
  if (!type) return false;
  // &[T], &mut [T], and a reference with an explicit lifetime still index a slice.
  const written = rustReferent(container.trim());
  if (unindexablePrimitiveKey(written, type, via)) return true;
  if (rejectsDeclaredRustIndex(written, type, via)) return true;
  if (rejectsNominalSequenceKey(written, type, via)) return true;
  const sequence = boxedArray(written, via) ?? written;
  if (sequence.startsWith('['))
    return constantOutOfBounds(sequence, via.operand?.value) || incompatibleSequenceKey(type, via);
  const match = STANDARD_COLLECTION.exec(written);
  if (!match || !isStandardCollection(match, via)) return false;
  if (match[2] === 'VecDeque' && type.startsWith('<range>')) return true;
  if (match[2] === 'Vec' || match[2] === 'VecDeque') return incompatibleSequenceKey(type, via);
  return rejectsStandardMapKey(written, type, via);
}

function rejectsStandardMapKey(written: string, type: string, via: IndexRoute): boolean {
  const declaredKey = typeApplicationArguments(written)?.[0];
  if (
    declaredKey &&
    (incompatibleBorrowedMapKey(declaredKey, type, via) ||
      rejectsLocalRustBorrow(declaredKey, type, via))
  )
    return true;
  // Standard maps index by a borrowed key. String literals are already &str;
  // a numeric, character or boolean value does not acquire a borrow here.
  return (
    type.startsWith('<range>') ||
    type === '<non-index>' ||
    type === '<closure>' ||
    type === '<overflow>' ||
    /^(?:<integer>|<negative>|[iu](?:8|16|32|64|128|size)|f32|f64|char|bool)$/.test(type)
  );
}

function dynIndexResult(type: string, via: IndexRoute): string | undefined {
  const written = rustReferent(type.trim());
  if (!written.startsWith('dyn ')) return;
  const shape = dynIndexShape(written, via);
  if (!shape || !via.operand) return;
  const value = rustKeyType(via.operand, via);
  if (value === shape.key || (shape.key === 'usize' && value === '<integer>')) return shape.output;
}

function rustIndexProjection(type: string, via: IndexRoute): string | null | undefined {
  const intrinsic = dynIndexResult(type, via) ?? rustSequenceProjection(type, via);
  if (intrinsic) return intrinsic;
  const written = rustReferent(type.trim());
  const match = STANDARD_COLLECTION.exec(written);
  if (match && (match[1] || isStandardCollection(match, via))) return;
  const owner = rustIndexOwnerName(written);
  if (!owner) return;
  const actual = via.operand && rustKeyType(via.operand, via, 'declared');
  const output = declaredRustIndexOutput(owner, written, actual, via);
  // A known workspace owner with no provable Output must not fall back
  // to a member of its first type argument in either projection path.
  if (output === null) via.markMemberlessElement?.();
  return output;
}

export function rustElementType(type: string, via: ElementAccessRoute): string | undefined {
  if (via.kind !== 'index') return undefined;
  via = rustOperandRoute(via);
  if (!via.operandChecked && incompatibleRustKey(type, via)) return via.rejectOperand?.();
  const result = rustIndexProjection(type, via);
  return result === undefined ? indexOnlyElementType(type, via) : (result ?? undefined);
}

function rustArrayElement(written: string): string {
  const content = written.slice(1, -1).trim();
  const at = arrayLengthSeparator(content);
  return at < 0 ? content : content.slice(0, at).trim();
}

function arrayLengthSeparator(content: string): number {
  let depth = 0;
  for (const offset of syntaxOffsets(content)) {
    const char = content[offset];
    if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char)) depth--;
    else if (char === ';' && depth === 0) return offset;
  }
  return -1;
}

function constantOutOfBounds(array: string, operand: string | undefined): boolean {
  if (!operand?.startsWith('<ordinal>.') || !array.endsWith(']')) return false;
  const content = array.slice(1, -1);
  const at = arrayLengthSeparator(content);
  if (at < 0) return false;
  const bound = unsignedMagnitude(content.slice(at + 1).trim());
  const ordinal = unsignedMagnitude(operand.slice('<ordinal>.'.length));
  return ordinal !== undefined && bound !== undefined && ordinal >= bound;
}

function selectsSequenceElement(via: IndexRoute): boolean {
  const value = via.operand?.value;
  if (value?.startsWith('<ordinal>.')) return true;
  return (
    value === '<integer>' ||
    ((value === 'usize' || value === '<cast>.usize') && !via.hasDeclaration?.('usize'))
  );
}

function rustSequenceProjection(type: string, via: IndexRoute): string | undefined {
  const range = via.operand?.value === '<range>';
  if (!range && !selectsSequenceElement(via)) return;
  const written = rustReferent(type.trim());
  const sequence = boxedArray(written, via) ?? written;
  if (!sequence.startsWith('[') || !sequence.endsWith(']')) return;
  const element = rustArrayElement(sequence);
  return range ? '[' + element + ']' : element;
}

/** A usize index selects one element. A local Index implementation for
 * another operand can instead select an unrelated type. */
export function rustIndexValidationElementType(
  type: string,
  via: ElementAccessRoute,
): string | undefined {
  if (via.kind !== 'index') return undefined;
  via = rustOperandRoute(via);
  checkRangeMember(type, via);
  if (incompatibleRustKey(type, via)) return via.rejectOperand?.();
  const element = rustIndexProjection(type, via);
  if (element !== undefined) return element ?? undefined;
  if (!selectsSequenceElement(via)) return undefined;
  const written = rustReferent(type.trim());
  const match = STANDARD_COLLECTION.exec(written);
  if (!match || !isStandardCollection(match, via)) return undefined;
  if (match[2] !== 'Vec' && match[2] !== 'VecDeque') return undefined;
  return extractTemplateArguments(written)?.[0];
}
