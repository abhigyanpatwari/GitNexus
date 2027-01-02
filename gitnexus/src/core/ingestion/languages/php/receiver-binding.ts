/**
 * Synthesize `@type-binding.self` captures for PHP methods — `self` and
 * `static` on every method inside a type declaration, `$this` on the
 * non-static ones, and optionally `parent` (only on class methods when the
 * enclosing class has an explicit `base_clause`).
 *
 * Mirrors `languages/csharp/receiver-binding.ts` in structure. PHP's
 * grammar doesn't give us a clean `.scm` pattern for "implicit receiver
 * on every instance method inside an enclosing type" because `$this` is
 * not a parameter — it's an implicit receiver. Synthesis in code is the
 * same approach C# uses for `this` / `base`.
 *
 * ## Known limitations
 *
 *   - **Trait `$this`**: for methods defined in a trait, `$this` is
 *     synthesized as a binding to the trait itself. The actual using-class
 *     type is not known at single-file parse time. V1 limitation —
 *     documented in `index.ts`.
 *   - **Anonymous classes**: skipped (no stable enclosing class name).
 */

import type { Capture, CaptureMatch } from 'gitnexus-shared';
import type { MethodResultOrigin } from '../../scope-resolution/passes/inferred-method-results.js';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

const TYPE_DECL_NODE_TYPES = new Set([
  'class_declaration',
  'interface_declaration',
  'trait_declaration',
  'enum_declaration',
  // tree-sitter-php node for `new class {...}` (real node is `anonymous_class`,
  // not `anonymous_class_declaration`). Included so the enclosing-type walk
  // stops AT the anon class and the guard below skips it (otherwise a method in
  // an anon class nested in a named class would mis-bind $this to the outer class).
  'anonymous_class',
]);

/** The names a class has for itself in a static call. */
export const PHP_OWN_CLASS_NAMES: readonly string[] = ['self', 'static'];

const FUNCTION_NODE_TYPES = new Set([
  'method_declaration',
  'function_definition',
  'anonymous_function',
  'arrow_function',
]);

/** Walk up to find the enclosing type declaration. */
function findEnclosingTypeDeclaration(node: SyntaxNode): SyntaxNode | null {
  let cur: SyntaxNode | null = node.parent;
  while (cur !== null) {
    if (TYPE_DECL_NODE_TYPES.has(cur.type)) return cur;
    cur = cur.parent;
  }
  return null;
}

function typeName(typeNode: SyntaxNode): string | null {
  return typeNode.childForFieldName('name')?.text ?? null;
}

/** PHP accepts non-ASCII bytes in identifiers; the grammar can omit them as whitespace. */
function isPhpKeyword(node: SyntaxNode, source: string): boolean {
  const isNonAscii = (index: number): boolean => (source.codePointAt(index) ?? 0) >= 0x80;
  return !(isNonAscii(node.startIndex - 1) || isNonAscii(node.endIndex));
}

function straightLineReturnValue(method: SyntaxNode): SyntaxNode | null {
  const body = method.childForFieldName('body');
  const statements = body?.namedChildren.filter((child) => child.type !== 'comment');
  return statements?.length === 1 && statements[0].type === 'return_statement'
    ? statements[0].firstNamedChild
    : null;
}

/** A self/static annotation is a bound. Only a known return expression identifies the result. */
export function phpSelfReturnType(
  method: SyntaxNode,
  source: string,
): MethodResultOrigin | undefined {
  if (method.type !== 'method_declaration') return undefined;
  const annotation = method.childForFieldName('return_type');
  const type = annotation?.type === 'optional_type' ? annotation.firstNamedChild : annotation;
  const keyword = type?.text.toLowerCase();
  if (!type || (keyword !== 'self' && keyword !== 'static') || !isPhpKeyword(type, source)) {
    return undefined;
  }
  const owner = findEnclosingTypeDeclaration(method);
  if (!owner || owner.type === 'anonymous_class') return undefined;
  const value = straightLineReturnValue(method);
  if (!value) return undefined;
  const instance = value.type === 'clone_expression' ? value.firstNamedChild : value;
  if (
    instance?.type === 'variable_name' &&
    instance.text === '$this' &&
    isPhpKeyword(instance, source)
  ) {
    return isStaticMethod(method) ? undefined : 'receiver';
  }
  return phpConstructionOrigin(value, keyword, source);
}

function phpConstructionOrigin(
  value: SyntaxNode,
  keyword: string,
  source: string,
): MethodResultOrigin | undefined {
  if (value.type !== 'object_creation_expression') return undefined;
  const name = value.firstNamedChild;
  if (name?.type !== 'name' || !isPhpKeyword(name, source)) return undefined;
  if (name.text.toLowerCase() === 'static') return 'receiver';
  // The class `new self` constructs is the one that declares the method; in a
  // trait, the class that uses it, which the call's receiver decides
  // (`phpDeclaringSelf`).
  return keyword === 'self' && name.text.toLowerCase() === 'self' ? 'declaring-type' : undefined;
}

/**
 * Return the base class name from a `base_clause` child of the class node.
 * `base_clause` contains a `qualified_name` or `name` child.
 */
function baseClauseText(typeNode: SyntaxNode): string | null {
  for (let i = 0; i < typeNode.namedChildCount; i++) {
    const child = typeNode.namedChild(i);
    if (child === null || child.type !== 'base_clause') continue;
    const nameNode = child.firstNamedChild;
    if (nameNode === null) return null;
    // Take last segment of qualified name (e.g. \App\Models\BaseModel → BaseModel)
    const text = nameNode.text.trim();
    const segments = text.split('\\').filter(Boolean);
    return segments[segments.length - 1] ?? text;
  }
  return null;
}

/** Check whether this method has a `static_modifier` child. */
function isStaticMethod(fnNode: SyntaxNode): boolean {
  for (let i = 0; i < fnNode.namedChildCount; i++) {
    const child = fnNode.namedChild(i);
    if (child !== null && child.type === 'static_modifier') return true;
  }
  return false;
}

/**
 * Build the `@type-binding.self` matches for `fnNode`:
 *
 *  - none for a free function, an anonymous class, or a type with no name;
 *  - `$this` for a non-static method inside a class / trait / interface /
 *    enum body;
 *  - `parent` for a non-static class method when the class has an explicit
 *    `base_clause`;
 *  - `self` and `static` for any method, static or not, whose body has the word.
 *    In a trait they name the using class, which the call resolver reads off
 *    the trait's users. `static` may be a subclass at run time; like `$this`, it
 *    is typed as the class the call is written in.
 *
 * The caller is responsible for guaranteeing
 * `FUNCTION_NODE_TYPES.has(fnNode.type)`.
 */
export function synthesizePhpReceiverBinding(fnNode: SyntaxNode): CaptureMatch[] {
  if (!FUNCTION_NODE_TYPES.has(fnNode.type)) return [];
  const isStatic = isStaticMethod(fnNode);

  const enclosingType = findEnclosingTypeDeclaration(fnNode);
  if (enclosingType === null) return [];

  // Anonymous class — skip (no stable enclosing class name).
  if (enclosingType.type === 'anonymous_class') return [];

  const enclosingName = typeName(enclosingType);
  if (enclosingName === null) return [];

  // Anchor the synthesized captures to the method body (compound_statement)
  // so they land inside the function scope, not at the class scope.
  // For interface/abstract methods that have no body, skip.
  // tree-sitter-php arrow_function also exposes its expression via the `body` field.
  const bodyNode = fnNode.childForFieldName('body');
  if (bodyNode === null) return [];

  const out: CaptureMatch[] = [];
  if (!isStatic) out.push(buildReceiverMatch(bodyNode, '$this', enclosingName));
  const bodyText = bodyNode.text.toLowerCase();
  for (const name of PHP_OWN_CLASS_NAMES) {
    if (bodyText.includes(name)) out.push(buildReceiverMatch(bodyNode, name, enclosingName));
  }

  // `parent` applies only to class methods with an explicit base_clause.
  if (!isStatic && enclosingType.type === 'class_declaration') {
    const baseText = baseClauseText(enclosingType);
    if (baseText !== null) {
      out.push(buildReceiverMatch(bodyNode, 'parent', baseText));
    }
  }

  return out;
}

function buildReceiverMatch(anchorNode: SyntaxNode, name: string, typeText: string): CaptureMatch {
  const m: Record<string, Capture> = {
    '@type-binding.self': nodeToCapture('@type-binding.self', anchorNode),
    '@type-binding.name': syntheticCapture('@type-binding.name', anchorNode, name),
    '@type-binding.type': syntheticCapture('@type-binding.type', anchorNode, typeText),
  };
  return m;
}
