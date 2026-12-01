import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  cppAnonymousNamespaceSegment,
  isCppAnonymousNamespace,
} from '../../class-extractors/configs/c-cpp.js';
import { stripTemplateArguments } from '../../utils/template-arguments.js';

const CPP_OUT_OF_LINE_SCOPE_TYPES = new Set([
  'namespace_definition',
  'class_specifier',
  'struct_specifier',
  'union_specifier',
]);

const CPP_TYPE_SPECIFIERS = new Set(['class_specifier', 'struct_specifier', 'union_specifier']);

/** Per tree, per parent node id: type name → segment of the unnamed block defining it. */
const anonTypeOwnerByTree = new WeakMap<object, Map<number, Map<string, string>>>();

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
    owners = new Map();
    for (const sibling of parent.namedChildren ?? []) {
      if (!isCppAnonymousNamespace(sibling)) continue;
      for (const child of sibling.childForFieldName?.('body')?.namedChildren ?? []) {
        const spec =
          child.type === 'template_declaration'
            ? child.namedChildren.find((c) => CPP_TYPE_SPECIFIERS.has(c.type))
            : child;
        // A forward declaration (`struct Item;`) has no body and owns nothing.
        const name =
          spec && CPP_TYPE_SPECIFIERS.has(spec.type) && spec.childForFieldName?.('body')
            ? spec.childForFieldName?.('name')
            : null;
        const key = name ? stripTemplateArguments(name.text) : undefined;
        if (key && !owners.has(key)) owners.set(key, cppAnonymousNamespaceSegment(sibling));
      }
    }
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
  let declarator = node.childForFieldName?.('declarator');
  if (!declarator) {
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (
        c?.type === 'function_declarator' ||
        c?.type === 'pointer_declarator' ||
        c?.type === 'reference_declarator'
      ) {
        declarator = c;
        break;
      }
    }
  }
  while (
    declarator &&
    (declarator.type === 'pointer_declarator' ||
      declarator.type === 'reference_declarator' ||
      declarator.type === 'parenthesized_declarator')
  ) {
    let nextDeclarator = declarator.childForFieldName?.('declarator');
    if (!nextDeclarator) {
      for (let i = 0; i < declarator.childCount; i++) {
        const c = declarator.child(i);
        if (
          c?.type === 'function_declarator' ||
          c?.type === 'pointer_declarator' ||
          c?.type === 'reference_declarator' ||
          c?.type === 'parenthesized_declarator'
        ) {
          nextDeclarator = c;
          break;
        }
      }
    }
    declarator = nextDeclarator;
  }
  return declarator?.type === 'function_declarator' ? declarator : null;
}

/** Extract the leaf name node from a C++ `qualified_identifier` chain (`N::Box::save` -> `save`). */
export function unwrapCppQualifiedNameNode(qualNode: SyntaxNode): SyntaxNode | null {
  let current: SyntaxNode | null = qualNode;
  while (current?.type === 'qualified_identifier') {
    let nextNode = current.childForFieldName?.('name');
    if (!nextNode) {
      for (let i = 0; i < current.childCount; i++) {
        const c = current.child(i);
        if (
          c?.type === 'qualified_identifier' ||
          c?.type === 'identifier' ||
          c?.type === 'operator_name' ||
          c?.type === 'destructor_name'
        ) {
          nextNode = c;
          break;
        }
      }
    }
    if (!nextNode) return null;
    current = nextNode;
  }
  return current;
}

/**
 * The `qualified_identifier` a function declarator names (`N::Box::save`),
 * looking through one `(...)` wrapper, or null for an unqualified name.
 */
export function findCppQualifiedDeclarator(funcDeclarator: SyntaxNode): SyntaxNode | null {
  const inner = funcDeclarator.childForFieldName?.('declarator');
  const named =
    inner?.type === 'parenthesized_declarator'
      ? inner.namedChildren?.find((c) => c.type === 'qualified_identifier')
      : inner;
  return named?.type === 'qualified_identifier' ? named : null;
}

/**
 * Derive the normalized qualified owner path (`N.Box`, `N.Box<bool>`, `@anon1.Item`)
 * for an out-of-line C++ method definition (`void N::Box::save() {}`), respecting
 * enclosing namespace blocks while avoiding redundant prefix duplication (`namespace N { void N::Box::save() {} }`)
 * and honoring explicit `::` global-root anchoring (`void ::Box::save() {}`).
 */
export function resolveCppDetachedOwnerName(node: SyntaxNode): string | undefined {
  if (node.type !== 'function_definition') return undefined;
  const funcDeclarator = findCppFunctionDeclarator(node);
  if (!funcDeclarator) return undefined;

  const innerDeclarator = findCppQualifiedDeclarator(funcDeclarator);
  if (!innerDeclarator) return undefined;

  const isGlobalRoot = innerDeclarator.text.trimStart().startsWith('::');
  const qualifierScopes: string[] = [];
  let cursor: SyntaxNode | null = innerDeclarator;
  while (cursor?.type === 'qualified_identifier') {
    const scopeNode = cursor.childForFieldName?.('scope');
    if (scopeNode?.text) {
      qualifierScopes.push(...splitCppScopeText(scopeNode.text));
    }
    cursor = cursor.childForFieldName?.('name') ?? null;
  }
  if (qualifierScopes.length === 0) return undefined;
  if (isGlobalRoot) return qualifierScopes.join('.');

  const ancestorScopes: string[][] = [];
  let anc = node.parent;
  while (anc) {
    if (CPP_OUT_OF_LINE_SCOPE_TYPES.has(anc.type)) {
      if (isCppAnonymousNamespace(anc)) {
        // Only the innermost scope can hold the qualified type directly.
        ancestorScopes.push([
          ancestorScopes.length === 0
            ? anonymousOwnerSegment(anc, qualifierScopes[0])
            : cppAnonymousNamespaceSegment(anc),
        ]);
      } else {
        const nameText = anc.childForFieldName?.('name')?.text;
        if (nameText) ancestorScopes.push(splitCppScopeText(nameText));
      }
    }
    anc = anc.parent;
  }
  const enclosingScopes = ancestorScopes.reverse().flat();
  if (enclosingScopes.length === 0) return qualifierScopes.join('.');

  // If the out-of-line qualifier repeats a suffix of the enclosing namespace chain
  // (e.g. `namespace N { void N::Box::save() {} }`), avoid doubling it while keeping
  // the final owning class segment intact.
  let overlap = 0;
  const maxOverlap = Math.min(enclosingScopes.length, qualifierScopes.length - 1);
  for (let k = maxOverlap; k >= 1; k--) {
    let matches = true;
    for (let i = 0; i < k; i++) {
      if (enclosingScopes[enclosingScopes.length - k + i] !== qualifierScopes[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      overlap = k;
      break;
    }
  }

  return [...enclosingScopes, ...qualifierScopes.slice(overlap)].join('.');
}
