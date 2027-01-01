import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  cppAnonymousNamespaceSegment,
  cppEnclosingTypeSegment,
  cppHasGlobalLookup,
  isCppAnonymousNamespace,
} from '../../class-extractors/configs/c-cpp.js';
import { stripTemplateArguments } from '../../utils/template-arguments.js';
import { cppTemplateParameterName } from './template-parameters.js';
import { syntaxOffsets, withoutTypeComments } from '../../utils/type-parameters.js';

const CPP_OUT_OF_LINE_SCOPE_TYPES = new Set([
  'namespace_definition',
  'class_specifier',
  'struct_specifier',
  'union_specifier',
]);

const CPP_TYPE_SPECIFIERS = new Set(['class_specifier', 'struct_specifier', 'union_specifier']);

/** Declarators a definition's own declarator may be, found by type when it has no field. */
const CPP_TOP_DECLARATOR_TYPES = new Set([
  'function_declarator',
  'pointer_declarator',
  'reference_declarator',
]);
/** Return-type wrappers between a definition and its `function_declarator`. */
const CPP_WRAPPER_DECLARATOR_TYPES = new Set([
  'pointer_declarator',
  'reference_declarator',
  'parenthesized_declarator',
]);
const CPP_NESTED_DECLARATOR_TYPES = new Set([
  'function_declarator',
  ...CPP_WRAPPER_DECLARATOR_TYPES,
]);
const CPP_QUALIFIED_NAME_TYPES = new Set([
  'qualified_identifier',
  'identifier',
  'operator_name',
  'operator_cast',
  'destructor_name',
]);

/** Per tree, per parent node id: type name → segment of the unnamed block defining it. */
const anonTypeOwnerByTree = new WeakMap<object, Map<number, Map<string, string>>>();

/** First direct child whose type is in `types`. */
function firstChildOfType(node: SyntaxNode, types: ReadonlySet<string>): SyntaxNode | null {
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c && types.has(c.type)) return c;
  }
  return null;
}

/** The type a declaration in an unnamed namespace body defines (template arguments stripped). */
function definedTypeName(declaration: SyntaxNode): string | undefined {
  const spec =
    declaration.type === 'template_declaration'
      ? declaration.namedChildren.find((c) => CPP_TYPE_SPECIFIERS.has(c.type))
      : declaration;
  // A forward declaration (`struct Item;`) has no body and owns nothing.
  if (!spec || !CPP_TYPE_SPECIFIERS.has(spec.type) || !spec.childForFieldName?.('body')) {
    return undefined;
  }
  const name = spec.childForFieldName?.('name');
  return name ? stripTemplateArguments(name.text) : undefined;
}

/** Type name → segment of the first unnamed block under `parent` that defines it. */
function anonymousTypeOwners(parent: SyntaxNode): Map<string, string> {
  const owners = new Map<string, string>();
  for (const sibling of parent.namedChildren) {
    if (!isCppAnonymousNamespace(sibling)) continue;
    for (const declaration of sibling.childForFieldName?.('body')?.namedChildren ?? []) {
      const key = definedTypeName(declaration);
      if (key && !owners.has(key)) owners.set(key, cppAnonymousNamespaceSegment(sibling));
    }
  }
  return owners;
}

/**
 * Every unnamed namespace block under one parent is the SAME C++ namespace, so
 * `void Item::go() {}` may sit in a different block than `struct Item`. Answer
 * the segment of the sibling block that defines `typeName`, or the definition's
 * own block when none does. Built once per parent, so a file pays one pass over
 * its top-level declarations however many out-of-line members it has.
 */
function anonymousOwnerSegment(block: SyntaxNode, typeName: string): string {
  const parent = block.parent;
  const treeKey = block.tree as object | undefined;
  if (!parent || !treeKey) return cppAnonymousNamespaceSegment(block);
  let byParent = anonTypeOwnerByTree.get(treeKey);
  if (!byParent) {
    byParent = new Map();
    anonTypeOwnerByTree.set(treeKey, byParent);
  }
  let owners = byParent.get(parent.id);
  if (!owners) {
    owners = anonymousTypeOwners(parent);
    byParent.set(parent.id, owners);
  }
  return owners.get(stripTemplateArguments(typeName)) ?? cppAnonymousNamespaceSegment(block);
}

function splitCppScopeText(raw: string): string[] {
  const segments: string[] = [];
  let angleDepth = 0;
  let parenDepth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (parenDepth === 0 && ch === '<') {
      angleDepth += 1;
    } else if (parenDepth === 0 && ch === '>') {
      angleDepth = Math.max(0, angleDepth - 1);
    } else if (angleDepth === 0 && parenDepth === 0 && ch === ':' && raw[i + 1] === ':') {
      const segment = raw.slice(start, i).trim();
      if (segment) segments.push(segment);
      i += 1;
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) segments.push(tail);
  return segments;
}

/** Find the inner `function_declarator` of a C/C++ function declaration/definition. */
export function findCppFunctionDeclarator(node: SyntaxNode): SyntaxNode | null {
  if (node.type === 'function_declarator') return node;
  let declarator =
    node.childForFieldName?.('declarator') ?? firstChildOfType(node, CPP_TOP_DECLARATOR_TYPES);
  while (declarator && CPP_WRAPPER_DECLARATOR_TYPES.has(declarator.type)) {
    declarator =
      declarator.childForFieldName?.('declarator') ??
      firstChildOfType(declarator, CPP_NESTED_DECLARATOR_TYPES);
  }
  return declarator?.type === 'function_declarator' ? declarator : null;
}

/** The declaration whose specifiers apply to a separately captured declarator. */
export function cppDeclarationOf(node: SyntaxNode): SyntaxNode {
  return node.type.endsWith('_declarator') && node.parent?.type === 'declaration'
    ? node.parent
    : node;
}

/** Locate the `qualified_identifier` on an out-of-line function/operator declarator. */
function directQualifiedDeclarator(node: SyntaxNode): SyntaxNode | null {
  const declarator = node.childForFieldName?.('declarator');
  return declarator?.type === 'qualified_identifier' ? declarator : null;
}

/** Extract the leaf name node from a C++ `qualified_identifier` chain (`N::Box::save` -> `save`). */
export function unwrapCppQualifiedNameNode(qualNode: SyntaxNode): SyntaxNode | null {
  let current: SyntaxNode | null = qualNode;
  while (current?.type === 'qualified_identifier') {
    current =
      current.childForFieldName?.('name') ?? firstChildOfType(current, CPP_QUALIFIED_NAME_TYPES);
  }
  return current;
}

/**
 * The `qualified_identifier` a function declarator names (`N::Box::save`),
 * looking through one `(...)` wrapper, or null for an unqualified name.
 */
export function findCppQualifiedDeclarator(funcDeclarator: SyntaxNode): SyntaxNode | null {
  if (funcDeclarator.type === 'qualified_identifier') return funcDeclarator;
  const inner = funcDeclarator.childForFieldName?.('declarator');
  const named =
    inner?.type === 'parenthesized_declarator'
      ? inner.namedChildren?.find((c) => c.type === 'qualified_identifier')
      : inner;
  return named?.type === 'qualified_identifier' ? named : null;
}

/** The `qualified_identifier` for an out-of-line function, method, or conversion operator. */
export function findCppOutOfLineQualifiedDeclarator(node: SyntaxNode): SyntaxNode | null {
  const funcDeclarator = findCppFunctionDeclarator(node);
  if (funcDeclarator !== null) return findCppQualifiedDeclarator(funcDeclarator);
  return directQualifiedDeclarator(node);
}

/** Accept only conversion operators under a qualified definition declarator. */
export function conversionDeclaratorName(declarator: SyntaxNode): SyntaxNode | null {
  const name = unwrapCppQualifiedNameNode(declarator);
  return name?.type === 'operator_cast' ? name : null;
}

/** The scope segments a qualified name writes (`N::Box<int>::save` → `N`, `Box<int>`). */
function qualifierScopes(qualified: SyntaxNode): string[] {
  const scopes: string[] = [];
  let cursor: SyntaxNode | null = qualified;
  while (cursor?.type === 'qualified_identifier') {
    const scopeText = cursor.childForFieldName?.('scope')?.text;
    if (scopeText) scopes.push(...splitCppScopeText(scopeText));
    cursor = cursor.childForFieldName?.('name') ?? null;
  }
  return scopes;
}

/**
 * The segments one enclosing namespace or type contributes, or undefined when
 * it contributes none (an unnamed class). Only the innermost scope can hold the
 * qualified type directly, so only there does an unnamed namespace look for it
 * in its sibling blocks.
 */
function enclosingScopeSegments(
  scope: SyntaxNode,
  innermost: boolean,
  firstQualifier: string,
): string[] | undefined {
  if (isCppAnonymousNamespace(scope)) {
    return [
      innermost
        ? anonymousOwnerSegment(scope, firstQualifier)
        : cppAnonymousNamespaceSegment(scope),
    ];
  }
  const nameText = scope.childForFieldName?.('name')?.text;
  return nameText ? splitCppScopeText(nameText) : undefined;
}

/** The scope segments of the namespaces and types enclosing `node`, outermost first. */
function enclosingScopes(node: SyntaxNode, firstQualifier: string): string[] {
  const ancestorScopes: string[][] = [];
  for (let anc = node.parent; anc; anc = anc.parent) {
    if (!CPP_OUT_OF_LINE_SCOPE_TYPES.has(anc.type)) continue;
    const segments = enclosingScopeSegments(anc, ancestorScopes.length === 0, firstQualifier);
    if (segments) ancestorScopes.push(segments);
  }
  ancestorScopes.reverse();
  return ancestorScopes.flat();
}

/**
 * How many leading qualifier segments repeat a suffix of the enclosing scopes
 * (`namespace N { void N::Box::save() {} }` repeats `N`), never counting the
 * final owning class segment.
 */
function repeatedScopeCount(enclosing: readonly string[], qualifier: readonly string[]): number {
  for (let k = Math.min(enclosing.length, qualifier.length - 1); k >= 1; k--) {
    const suffix = enclosing.slice(enclosing.length - k);
    if (suffix.every((segment, i) => segment === qualifier[i])) return k;
  }
  return 0;
}

/**
 * Join owner segments the way the in-class path names them: enclosing scopes
 * go through the same `cppEnclosingTypeSegment` (`Outer<int, bool>` ->
 * `Outer<int,bool>`, `Box<N::T>` -> `Box<N.T>`), and the owning class keeps
 * its own spelling (`Pair<int, bool>`). Otherwise `void Outer<int, bool>::Inner::m() {}`
 * and the `m` declared in `Inner` get two owners and become two nodes.
 */
function joinOwnerSegments(segments: readonly string[], globalLookup: boolean): string {
  const last = segments.length - 1;
  return segments
    .map((segment, i) =>
      i < last ? cppEnclosingTypeSegment(segment, undefined, i === 0 && globalLookup) : segment,
    )
    .join('.');
}

/**
 * Derive the normalized qualified owner path (`N.Box`, `N.Box<bool>`, `@anon1.Item`)
 * for an out-of-line C++ method definition (`void N::Box::save() {}`), respecting
 * enclosing namespace blocks while avoiding redundant prefix duplication (`namespace N { void N::Box::save() {} }`)
 * and honoring explicit `::` global-root anchoring (`void ::Box::save() {}`).
 */
export function resolveCppDetachedOwnerName(node: SyntaxNode): string | undefined {
  const segments = detachedSegments(node);
  if (!segments) return;
  const first = segments[0];
  return joinOwnerSegments(segments, first.includes('::') && cppHasGlobalLookup(node, first));
}

function detachedSegments(node: SyntaxNode): string[] | undefined {
  if (node.type !== 'function_definition') return undefined;
  const qualified = findCppOutOfLineQualifiedDeclarator(node);
  if (!qualified) return undefined;
  const qualifier = qualifierScopes(qualified);
  if (qualifier.length === 0) return undefined;
  if (qualified.text.trimStart().startsWith('::')) return qualifier;
  const enclosing = enclosingScopes(node, qualifier[0]);
  return [...enclosing, ...qualifier.slice(repeatedScopeCount(enclosing, qualifier))];
}

// Parameter names can differ between a partial specialization and its
// definition. Use their positions, keeping qualified names and literals intact.
function ownerSegment(text: string, parameters: ReadonlyMap<string, number>) {
  const angle = text.indexOf('<');
  if (angle < 0) return text;
  const word = /\p{XID_Continue}+/uy;
  let key = text.slice(0, angle).trimEnd();
  let next = angle;
  let memberTemplate = false;
  for (const i of syntaxOffsets(text, angle)) {
    if (i < next) continue;
    // Offsets skip quoted literals. Copy those spans byte for byte.
    key += text.slice(next, i);
    next = i + 1;
    if (/\s/.test(text[i])) continue;
    word.lastIndex = i;
    const token = word.exec(text)?.[0];
    if (!token) {
      key += text[i];
      memberTemplate = false;
      continue;
    }
    next = word.lastIndex;
    // In T::template T<int> only the qualifier names a parameter.
    const member = memberTemplate || key.endsWith('::') || key.endsWith('.') || key.endsWith('->');
    memberTemplate = member && token === 'template';
    // The token boundary in unsigned int distinguishes it from unsignedint.
    if (/\p{XID_Continue}$/u.test(key)) key += ' ';
    const position = member ? undefined : parameters.get(token);
    key += position === undefined ? token : '@' + position;
  }
  return key + text.slice(next);
}

const OWNER_CONTAINERS = new Set([
  ...CPP_TYPE_SPECIFIERS,
  'field_declaration_list',
  'field_declaration',
]);

// In a class body, an enclosing template head sits outside the field list.
// Out of line, the heads are consecutive and the member's own head comes last.
function ownerParameters(node: SyntaxNode, levels: number) {
  const heads: SyntaxNode[] = [];
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === 'template_declaration') heads.push(p);
    else if (!OWNER_CONTAINERS.has(p.type)) break;
  }
  const parameters = new Map<string, number>();
  let position = 0;
  for (const head of heads.reverse()) {
    if (levels-- === 0) break;
    for (const param of head.childForFieldName('parameters')?.namedChildren ?? []) {
      if (param.type === 'comment') continue;
      const name = cppTemplateParameterName(param);
      if (name) parameters.set(name, position);
      position++;
    }
  }
  return parameters;
}

// For Box<T>::Inner the declaration is Box.Inner. For Box<T*>::Inner
// prefer the partial specialization and never drop the trailing Inner.
function indexedOwner(parts: readonly string[], owners?: ReadonlyMap<string, SyntaxNode>) {
  const exact = parts.join('.');
  if (!owners || owners.has(exact)) return exact;
  let path = '';
  for (const part of parts) {
    const prefix = path ? path + '.' : '';
    path = prefix + part;
    if (part.includes('<') && !owners.has(path)) path = prefix + stripTemplateArguments(part);
  }
  return path;
}

/** Only template-ids need a key distinct from the ordinary qualified owner. */
export function cppClassOwnerKey(
  node: SyntaxNode,
  qualifiedName: string,
  owners?: ReadonlyMap<string, SyntaxNode>,
): string {
  const angle = qualifiedName.indexOf('<');
  if (angle < 0) return qualifiedName;
  // joinOwnerSegments preserves the final segment. Only recover the original
  // qualification when an enclosing template-id may have been normalized.
  if (node.type === 'function_definition' && !qualifiedName.includes('.', angle)) {
    const key = ownerSegment(withoutTypeComments(qualifiedName), ownerParameters(node, 1));
    return owners && !owners.has(key) ? stripTemplateArguments(key) : key;
  }
  const name = node.childForFieldName('name')?.text;
  const segments = name
    ? [...enclosingScopes(node, name), ...splitCppScopeText(name)]
    : detachedSegments(node);
  if (!segments) return qualifiedName;
  const levels = name ? Infinity : segments.filter((part) => part.includes('<')).length;
  const parameters = ownerParameters(node, levels);
  return indexedOwner(
    segments.map((part) => ownerSegment(withoutTypeComments(part), parameters)),
    owners,
  );
}
